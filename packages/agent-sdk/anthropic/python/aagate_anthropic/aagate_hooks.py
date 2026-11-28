"""AAGATE hooks for the Claude Agent SDK (Python).

Maps Claude Code hook events onto AAGATE telemetry:

    PreToolUse          -> tool.invocation (records the call, keyed by tool_use_id)
    PostToolUse         -> tool.decision, joined to the PreToolUse call by tool_use_id
    PostToolUseFailure  -> tool.decision with the failure (PostToolUse never
                           fires on failures, so this is the only record of a
                           failed call)
    SessionStart        -> register() once per session_id
    Stop / SessionEnd   -> final agent.heartbeat

MCP tools arrive as ordinary tool names (``mcp__server__tool``) and are
reported verbatim. They are NOT routed through AAGATE's tool-gateway: the
gateway is an HTTP proxy, MCP is JSON-RPC with a handshake, and that is a
separate feature.

The Claude Agent SDK (``claude-agent-sdk``) is an optional dependency,
never a forced install: it is lazy-imported inside
:func:`create_aagate_hooks` and :func:`run_claude_with_aagate`. The pure
mapping functions and :class:`AagateHookState` work — and are tested —
without the SDK installed.

Hook callbacks must never block the agent: every telemetry send is
fire-and-forget (the POST runs in a thread via ``asyncio.to_thread`` and
is never awaited on the hook's critical path), failures are logged, and a
callback never raises.
"""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from typing import Any, Callable, Optional

from aagate_sdk import (
    AagateClient,
    build_heartbeat_event,
    build_tool_call_event,
)

logger = logging.getLogger("aagate.anthropic")

__all__ = [
    "AagateHookState",
    "build_tool_decision_event",
    "create_aagate_hooks",
    "describe_tool_target",
    "run_claude_with_aagate",
]


def build_tool_decision_event(
    agent_id: str,
    *,
    tool_use_id: str,
    tool: str,
    target: str,
    result: str,
    success: bool,
    error: Optional[str] = None,
    duration_ms: Optional[int] = None,
) -> dict[str, Any]:
    """Pure: a ``tool.decision`` telemetry event, same shape as ``tool.invocation``."""
    message = (
        f"Tool {tool} finished: {result}."
        if success
        else f"Tool {tool} failed: {error or result}."
    )
    payload: dict[str, Any] = {
        "agentId": agent_id,
        "tool": tool,
        # ``action`` mirrors ``tool`` so the scorer's getToolName finds it.
        "action": tool,
        "target": target,
        "result": result,
        "success": success,
        "tool_use_id": tool_use_id,
        # The call ran (it was not denied by policy); a failure is a tool
        # error, not a policy denial.
        "decision": "allow",
        "message": message,
        "level": "INFO" if success else "ERROR",
    }
    if error is not None:
        payload["error"] = error
    if duration_ms is not None:
        payload["durationMs"] = duration_ms
    return {
        "eventType": "tool.decision",
        "timestamp": _now_iso(),
        "payload": payload,
    }


def _now_iso() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


_TARGET_FIELDS = (
    "file_path",
    "path",
    "filePath",
    "command",
    "url",
    "target",
    "pattern",
    "query",
)


def describe_tool_target(tool: str, tool_input: Any) -> str:
    """Pure: a short human-readable target for a tool call, from its input."""
    if isinstance(tool_input, dict):
        for field_name in _TARGET_FIELDS:
            value = tool_input.get(field_name)
            if isinstance(value, str) and value.strip():
                return value[:200] + "…" if len(value) > 200 else value
    if tool_input is None:
        return tool
    try:
        text = json.dumps(tool_input)
    except (TypeError, ValueError):
        return tool
    if text and text != "{}":
        return text[:120] + "…" if len(text) > 120 else text
    return tool


@dataclass
class ToolCallRecord:
    tool: str
    target: str
    started_at: str


class AagateHookState:
    """Hook state: pending calls, registration, and fire-and-forget sends.

    ``sink`` is any object with ``register(name, model, version,
    capabilities)`` and ``send_telemetry_event(event)`` — a real
    :class:`aagate_sdk.AagateClient` satisfies it. The sink's methods are
    synchronous (urllib); they always run in a thread so the event loop
    never blocks on a POST.
    """

    def __init__(
        self,
        base_url: str,
        name: str = "Claude Code",
        model: Optional[str] = None,
        version: str = "claude-agent-sdk",
        capabilities: Optional[list[str]] = None,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.name = name
        self.model = model
        self.version = version
        self.capabilities = capabilities or ["claude-code"]
        self.on_error = on_error or (lambda message: logger.error(message))
        self.pending: dict[str, ToolCallRecord] = {}
        self.agent_id: Optional[str] = None
        self.session_id: Optional[str] = None
        self._registration: Optional[asyncio.Task[Optional[str]]] = None
        self._in_flight: set[asyncio.Task[None]] = set()

    async def flush(self) -> None:
        """Await all in-flight telemetry sends. Used by tests and shutdown."""
        if self._in_flight:
            await asyncio.gather(*list(self._in_flight), return_exceptions=True)

    def send(self, build_event: Callable[[], Optional[dict[str, Any]]]) -> None:
        """Queue a telemetry event. Gated on registration; never raises."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self.on_error("AAGATE: dropping telemetry event, no running event loop.")
            return
        task = loop.create_task(self._send(build_event))
        self._in_flight.add(task)
        task.add_done_callback(self._in_flight.discard)

    async def _send(self, build_event: Callable[[], Optional[dict[str, Any]]]) -> None:
        try:
            agent_id = await self._registration if self._registration else None
            if not agent_id:
                self.on_error("AAGATE: dropping telemetry event, agent not registered.")
                return
            event = build_event()
            if not event:
                return
            await asyncio.to_thread(self.sink.send_telemetry_event, event)
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: telemetry send failed: {exc}")

    def register_session(self, session_id: str, model: Optional[str] = None) -> None:
        """Register the session's agent, once per session_id. Fire-and-forget."""
        if session_id == self.session_id and self._registration is not None:
            return
        self.session_id = session_id
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self.on_error("AAGATE: dropping registration, no running event loop.")
            return
        self._registration = loop.create_task(self._register(model))
        self._in_flight.add(self._registration)
        self._registration.add_done_callback(self._in_flight.discard)

    async def _register(self, model: Optional[str]) -> Optional[str]:
        try:
            result = await asyncio.to_thread(
                self.sink.register,
                self.name,
                model or self.model or "unknown",
                self.version,
                self.capabilities,
            )
            self.agent_id = result["agent_id"]
            return self.agent_id
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: registration failed: {exc}")
            return None

    def _agent_id(self) -> Optional[str]:
        return self.agent_id

    # -- hook callbacks: each returns {} and never raises -------------------

    async def on_pre_tool_use(self, input: dict[str, Any], tool_use_id: Optional[str], _context: Any) -> dict[str, Any]:
        try:
            use_id = tool_use_id or str(input.get("tool_use_id") or "")
            tool = str(input.get("tool_name") or "unknown")
            target = describe_tool_target(tool, input.get("tool_input"))
            if use_id:
                self.pending[use_id] = ToolCallRecord(
                    tool=tool, target=target, started_at=_now_iso()
                )
            self.send(
                lambda: (
                    build_tool_call_event(self._agent_id() or "", tool, target, "started")
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: PreToolUse hook failed: {exc}")
        return {}

    async def on_post_tool_use(self, input: dict[str, Any], tool_use_id: Optional[str], _context: Any) -> dict[str, Any]:
        try:
            use_id = tool_use_id or str(input.get("tool_use_id") or "")
            record = self.pending.pop(use_id, None)
            tool = record.tool if record else str(input.get("tool_name") or "unknown")
            target = (
                record.target
                if record
                else describe_tool_target(tool, input.get("tool_input"))
            )
            duration_ms = input.get("duration_ms")
            self.send(
                lambda: (
                    build_tool_decision_event(
                        self._agent_id() or "",
                        tool_use_id=use_id,
                        tool=tool,
                        target=target,
                        result="ok",
                        success=True,
                        duration_ms=duration_ms if isinstance(duration_ms, int) else None,
                    )
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: PostToolUse hook failed: {exc}")
        return {}

    async def on_post_tool_use_failure(self, input: dict[str, Any], tool_use_id: Optional[str], _context: Any) -> dict[str, Any]:
        """PostToolUse never fires on failures, so this is the only record
        of a failed call's outcome."""
        try:
            use_id = tool_use_id or str(input.get("tool_use_id") or "")
            record = self.pending.pop(use_id, None)
            tool = record.tool if record else str(input.get("tool_name") or "unknown")
            target = (
                record.target
                if record
                else describe_tool_target(tool, input.get("tool_input"))
            )
            error = str(input.get("error") or "unknown error")
            duration_ms = input.get("duration_ms")
            self.send(
                lambda: (
                    build_tool_decision_event(
                        self._agent_id() or "",
                        tool_use_id=use_id,
                        tool=tool,
                        target=target,
                        result=f"error: {error}",
                        success=False,
                        error=error,
                        duration_ms=duration_ms if isinstance(duration_ms, int) else None,
                    )
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: PostToolUseFailure hook failed: {exc}")
        return {}

    async def on_session_start(self, input: dict[str, Any], _tool_use_id: Optional[str], _context: Any) -> dict[str, Any]:
        try:
            self.register_session(
                str(input.get("session_id") or ""),
                input.get("model") if isinstance(input.get("model"), str) else None,
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: SessionStart hook failed: {exc}")
        return {}

    async def on_stop(self, _input: dict[str, Any], _tool_use_id: Optional[str], _context: Any) -> dict[str, Any]:
        try:
            self.send(
                lambda: (
                    build_heartbeat_event(self._agent_id() or "", "Turn complete.")
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: Stop hook failed: {exc}")
        return {}

    async def on_session_end(self, input: dict[str, Any], _tool_use_id: Optional[str], _context: Any) -> dict[str, Any]:
        try:
            reason = str(input.get("reason") or "exit")
            self.send(
                lambda: (
                    build_heartbeat_event(
                        self._agent_id() or "", f"Session ended: {reason}."
                    )
                    if self._agent_id()
                    else None
                )
            )
            self.pending.clear()
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: SessionEnd hook failed: {exc}")
        return {}


def create_aagate_hooks(
    base_url: str,
    name: str = "Claude Code",
    model: Optional[str] = None,
    version: str = "claude-agent-sdk",
    capabilities: Optional[list[str]] = None,
    sink: Any = None,
    on_error: Optional[Callable[[str], None]] = None,
) -> tuple[dict[str, Any], AagateHookState]:
    """Build the Claude Agent SDK hooks record for AAGATE.

    One ``HookMatcher("*")`` per event. The SDK is lazy-imported here, so
    importing this module never requires it to be installed.

    Note: ``SessionStart``/``SessionEnd`` are not in this SDK version's
    ``HookEvent`` literal, but the SDK forwards hook entries to the CLI
    generically by event name, so they are registered the same way.
    Returns ``(hooks, state)``; call ``await state.flush()`` on shutdown.
    """
    from claude_agent_sdk import HookMatcher

    state = AagateHookState(
        base_url,
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        sink=sink,
        on_error=on_error,
    )
    hooks = {
        "PreToolUse": [HookMatcher(matcher="*", hooks=[state.on_pre_tool_use])],
        "PostToolUse": [HookMatcher(matcher="*", hooks=[state.on_post_tool_use])],
        "PostToolUseFailure": [
            HookMatcher(matcher="*", hooks=[state.on_post_tool_use_failure])
        ],
        "SessionStart": [HookMatcher(matcher="*", hooks=[state.on_session_start])],
        "SessionEnd": [HookMatcher(matcher="*", hooks=[state.on_session_end])],
        "Stop": [HookMatcher(matcher="*", hooks=[state.on_stop])],
    }
    return hooks, state


async def run_claude_with_aagate(prompt: str, base_url: str, **options: Any):
    """Run one Claude Code session with AAGATE hooks attached, yielding SDK
    messages as they arrive. The Claude Agent SDK is lazy-imported here.

    ``options`` are passed through to ``ClaudeAgentOptions`` (``env`` is
    merged over the parent environment by the SDK itself — unlike the
    TypeScript SDK, where ``env`` replaces it, so pass only extras here).
    """
    from claude_agent_sdk import ClaudeAgentOptions, query

    hooks, state = create_aagate_hooks(base_url, **_hook_options(options))
    agent_options = ClaudeAgentOptions(hooks=hooks, **_agent_options(options))
    try:
        async for message in query(prompt=prompt, options=agent_options):
            yield message
    finally:
        await state.flush()


def _hook_options(options: dict[str, Any]) -> dict[str, Any]:
    return {
        key: options[key]
        for key in ("name", "model", "version", "capabilities", "sink", "on_error")
        if key in options
    }


def _agent_options(options: dict[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in options.items()
        if key not in ("name", "model", "version", "capabilities", "sink", "on_error")
    }
