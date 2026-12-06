"""AAGATE callbacks for Google ADK (Python).

Maps ADK agent callbacks onto AAGATE telemetry:

    before_agent_callback -> register() once per invocation_id, then a
                             "Run started." heartbeat; a heartbeat is
                             re-sent every 60 s while the run is active
    before_tool_callback  -> tool.invocation, keyed by function_call_id
    after_tool_callback   -> tool.decision, joined to the invocation by
                             function_call_id
    on_tool_error_callback -> tool.decision with the failure (after_tool
                             never runs when a tool raises, so this is
                             the only record of a failed call)
    after_agent_callback  -> final "Run finished." heartbeat

Callback signatures are pinned to ``google-adk==2.15.1`` (verified
2026-11-28 against the installed package): in 2.x the tool callbacks
take ``(tool, args, tool_context)`` / ``(tool, args, tool_context,
tool_response)`` / ``(tool, args, tool_context, error)`` and the agent
callbacks take ``(callback_context)``. Older ADK versions used
``(callback_context, tool_name, args)`` for before_tool — that form is
NOT supported here; the pinned version is stated in ``pyproject.toml``
and the README.

``tool_context.function_call_id`` is the join key: ADK sets it from the
model's function-call id when it builds the tool context
(``flows/llm_flows/tools/_caller.py``). When it is missing (e.g. a
hand-built context in a test), a synthetic id is used instead and the
decision still joins, because both callbacks share one pending record.

MCP tools appear as ordinary ADK tools and are reported verbatim as
their tool names. They are NOT routed through AAGATE's tool-gateway:
the gateway is an HTTP proxy, MCP is JSON-RPC with a handshake, and
that is a separate feature.

The ADK package (``google-adk``) is an optional dependency, never a
forced install: it is lazy-imported inside :func:`create_aagate_callbacks`
only for typing, and inside :func:`run_adk_with_aagate`. The pure
mapping functions and :class:`AagateCallbackState` work — and are
tested — without it installed.

Callbacks must never block the agent run: every telemetry send is
fire-and-forget (the POST runs in a thread via ``asyncio.to_thread``
and is never awaited on the callback's critical path), failures are
logged, and a callback never raises. Every callback returns ``None``,
so ADK always proceeds with the tool call and (for
``on_tool_error_callback``) re-raises the tool error as usual.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from aagate_sdk import (
    AagateClient,
    build_heartbeat_event,
    build_tool_call_event,
)

logger = logging.getLogger("aagate.gcp")

# Pinned ADK version. Callback signatures differ across ADK versions;
# this adapter is written and tested against exactly this release.
ADK_VERSION = "2.15.1"

__all__ = [
    "ADK_VERSION",
    "AagateCallbackState",
    "build_tool_decision_event",
    "create_aagate_callbacks",
    "describe_tool_target",
    "run_adk_with_aagate",
]


def build_tool_decision_event(
    agent_id: str,
    *,
    function_call_id: str,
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
        "function_call_id": function_call_id,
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
    "city",
)


def describe_tool_target(tool: str, tool_args: Any) -> str:
    """Pure: a short human-readable target for a tool call, from its args."""
    if isinstance(tool_args, dict):
        for field_name in _TARGET_FIELDS:
            value = tool_args.get(field_name)
            if isinstance(value, str) and value.strip():
                return value[:200] + "…" if len(value) > 200 else value
    if tool_args is None:
        return tool
    try:
        text = json.dumps(tool_args)
    except (TypeError, ValueError):
        return tool
    if text and text != "{}":
        return text[:120] + "…" if len(text) > 120 else text
    return tool


def _summarize_result(tool_response: Any) -> str:
    """Short result string for a tool.decision event."""
    if tool_response is None:
        return "ok"
    if isinstance(tool_response, dict) and not tool_response:
        return "ok"
    try:
        text = json.dumps(tool_response, default=str)
    except (TypeError, ValueError):
        text = str(tool_response)
    if not text:
        return "ok"
    return text[:200] + "…" if len(text) > 200 else text


def _tool_name(tool: Any) -> str:
    """Tool name from a BaseTool (``.name``) or a bare string."""
    if isinstance(tool, str):
        return tool
    return str(getattr(tool, "name", None) or "unknown")


def _function_call_id(tool_context: Any, tool: str, counter: int) -> str:
    """Join key for one tool call.

    ADK sets ``tool_context.function_call_id`` from the model's
    function-call id. When it is missing, synthesize a stable id for
    this call so the decision still joins to the invocation.
    """
    call_id = getattr(tool_context, "function_call_id", None)
    if isinstance(call_id, str) and call_id:
        return call_id
    return f"synthetic-{tool}-{counter}"


@dataclass
class ToolCallRecord:
    tool: str
    target: str
    started_at: float
    call_id: str


class AagateCallbackState:
    """Callback state: pending calls, registration, and fire-and-forget sends.

    ``sink`` is any object with ``register(name, model, version,
    capabilities)`` and ``send_telemetry_event(event)`` — a real
    :class:`aagate_sdk.AagateClient` satisfies it. The sink's methods are
    synchronous (urllib); they always run in a thread so the event loop
    never blocks on a POST.
    """

    def __init__(
        self,
        base_url: str,
        name: str = "ADK Agent",
        model: Optional[str] = None,
        version: str = f"google-adk-{ADK_VERSION}",
        capabilities: Optional[list[str]] = None,
        heartbeat_interval_seconds: float = 60.0,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.name = name
        self.model = model
        self.version = version
        self.capabilities = capabilities or ["google-adk"]
        self.heartbeat_interval_seconds = heartbeat_interval_seconds
        self.on_error = on_error or (lambda message: logger.error(message))
        self.pending: dict[str, ToolCallRecord] = {}
        self.agent_id: Optional[str] = None
        self.invocation_id: Optional[str] = None
        self._registration: Optional[asyncio.Task[Optional[str]]] = None
        self._in_flight: set[asyncio.Task[Any]] = set()
        self._heartbeat_task: Optional[asyncio.Task[None]] = None
        self._call_counter = 0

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
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: telemetry send failed: {exc}")

    def register_invocation(
        self,
        invocation_id: str,
        agent_name: Optional[str] = None,
        model: Optional[str] = None,
    ) -> None:
        """Register the run's agent, once per invocation_id. Fire-and-forget."""
        if invocation_id == self.invocation_id and self._registration is not None:
            return
        self.invocation_id = invocation_id
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self.on_error("AAGATE: dropping registration, no running event loop.")
            return
        self._registration = loop.create_task(
            self._register(agent_name, model)
        )
        self._in_flight.add(self._registration)
        self._registration.add_done_callback(self._in_flight.discard)

    async def _register(
        self, agent_name: Optional[str], model: Optional[str]
    ) -> Optional[str]:
        try:
            result = await asyncio.to_thread(
                self.sink.register,
                agent_name or self.name,
                model or self.model or "unknown",
                self.version,
                self.capabilities,
            )
            self.agent_id = result["agent_id"]
            return self.agent_id
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: registration failed: {exc}")
            return None

    def _agent_id(self) -> Optional[str]:
        return self.agent_id

    def _start_heartbeat(self) -> None:
        """Heartbeat every ``heartbeat_interval_seconds`` while the run is
        active. The task is cancelled by :meth:`on_after_agent`."""
        if self._heartbeat_task is not None and not self._heartbeat_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        # Tracked separately from _in_flight: the loop never finishes on
        # its own, so flush() must not wait on it.
        self._heartbeat_task = loop.create_task(self._heartbeat_loop())

    async def _heartbeat_loop(self) -> None:
        try:
            while True:
                await asyncio.sleep(self.heartbeat_interval_seconds)
                self.send(
                    lambda: (
                        build_heartbeat_event(self._agent_id() or "", "Run active.")
                        if self._agent_id()
                        else None
                    )
                )
        except asyncio.CancelledError:
            raise

    def _stop_heartbeat(self) -> None:
        if self._heartbeat_task is not None:
            self._heartbeat_task.cancel()
            self._heartbeat_task = None

    def _next_call_id(self, tool: str, tool_context: Any) -> str:
        self._call_counter += 1
        return _function_call_id(tool_context, tool, self._call_counter)

    def _lookup_record(
        self, tool: str, tool_context: Any
    ) -> tuple[Optional[ToolCallRecord], str]:
        """Pop the pending record for this call.

        Returns ``(record, call_id)``. With a real ``function_call_id``
        the lookup hits exactly; without one (synthetic ids differ per
        callback) it falls back to the most recent pending record for
        this tool.
        """
        call_id = getattr(tool_context, "function_call_id", None)
        if isinstance(call_id, str) and call_id:
            return self.pending.pop(call_id, None), call_id
        record = _pop_latest_for_tool(self.pending, tool)
        return record, record.call_id if record else f"synthetic-{tool}-unknown"

    def _duration_ms(self, record: Optional[ToolCallRecord]) -> Optional[int]:
        if record is None:
            return None
        return max(0, int((time.monotonic() - record.started_at) * 1000))

    # -- ADK callbacks: each returns None and never raises -------------------

    async def on_before_agent(self, callback_context: Any) -> None:
        try:
            invocation_id = str(getattr(callback_context, "invocation_id", "") or "")
            agent_name = getattr(callback_context, "agent_name", None)
            if invocation_id:
                self.register_invocation(
                    invocation_id,
                    agent_name if isinstance(agent_name, str) else None,
                )
                self._start_heartbeat()
            self.send(
                lambda: (
                    build_heartbeat_event(self._agent_id() or "", "Run started.")
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: before_agent callback failed: {exc}")
        return None

    async def on_after_agent(self, callback_context: Any) -> None:
        try:
            self._stop_heartbeat()
            self.send(
                lambda: (
                    build_heartbeat_event(self._agent_id() or "", "Run finished.")
                    if self._agent_id()
                    else None
                )
            )
            self.pending.clear()
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: after_agent callback failed: {exc}")
        return None

    async def on_before_tool(self, tool: Any, args: Any, tool_context: Any) -> None:
        try:
            name = _tool_name(tool)
            target = describe_tool_target(name, args)
            call_id = self._next_call_id(name, tool_context)
            self.pending[call_id] = ToolCallRecord(
                tool=name, target=target, started_at=time.monotonic(), call_id=call_id
            )
            self.send(
                lambda: (
                    build_tool_call_event(self._agent_id() or "", name, target, "started")
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: before_tool callback failed: {exc}")
        return None

    async def on_after_tool(
        self, tool: Any, args: Any, tool_context: Any, tool_response: Any
    ) -> None:
        try:
            name = _tool_name(tool)
            record, call_id = self._lookup_record(name, tool_context)
            tool_name = record.tool if record else name
            target = record.target if record else describe_tool_target(name, args)
            duration_ms = self._duration_ms(record)
            error = _response_error(tool_response)
            self.send(
                lambda: (
                    build_tool_decision_event(
                        self._agent_id() or "",
                        function_call_id=call_id,
                        tool=tool_name,
                        target=target,
                        result=_summarize_result(tool_response)
                        if error is None
                        else f"error: {error}",
                        success=error is None,
                        error=error,
                        duration_ms=duration_ms,
                    )
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: after_tool callback failed: {exc}")
        return None

    async def on_tool_error(
        self, tool: Any, args: Any, tool_context: Any, error: Any
    ) -> None:
        """after_tool never runs when a tool raises, so this is the only
        record of a failed call's outcome. Returns None so ADK re-raises
        the tool error as usual."""
        try:
            name = _tool_name(tool)
            record, call_id = self._lookup_record(name, tool_context)
            tool_name = record.tool if record else name
            target = record.target if record else describe_tool_target(name, args)
            duration_ms = self._duration_ms(record)
            error_text = str(error)
            self.send(
                lambda: (
                    build_tool_decision_event(
                        self._agent_id() or "",
                        function_call_id=call_id,
                        tool=tool_name,
                        target=target,
                        result=f"error: {error_text}",
                        success=False,
                        error=error_text,
                        duration_ms=duration_ms,
                    )
                    if self._agent_id()
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a callback must never raise
            self.on_error(f"AAGATE: on_tool_error callback failed: {exc}")
        return None


def _pop_latest_for_tool(
    pending: dict[str, ToolCallRecord], tool: str
) -> Optional[ToolCallRecord]:
    """Fallback join: the most recent pending record for this tool.

    Only used when the call id is missing on one side (synthetic ids
    differ per callback invocation). Real runs carry the model's
    function_call_id on both sides, so this path is for hand-built
    contexts and resumed sessions.
    """
    for call_id in reversed(list(pending)):
        record = pending[call_id]
        if record.tool == tool:
            del pending[call_id]
            return record
    return None


def _response_error(tool_response: Any) -> Optional[str]:
    """A tool result that carries an ``error`` is a failed call.

    ADK normalizes a raised tool exception into an ``{"error": ...}``
    response before the after_tool callbacks run in the TypeScript SDK,
    and a Python tool may return an error dict as its result. Either
    way the decision records the failure.
    """
    if isinstance(tool_response, dict):
        error = tool_response.get("error")
        if isinstance(error, str) and error:
            return error
        if error is not None:
            return str(error)
    return None


def create_aagate_callbacks(
    base_url: str,
    name: str = "ADK Agent",
    model: Optional[str] = None,
    version: str = f"google-adk-{ADK_VERSION}",
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    sink: Any = None,
    on_error: Optional[Callable[[str], None]] = None,
) -> tuple[dict[str, Any], AagateCallbackState]:
    """Build the ADK callbacks for AAGATE.

    Returns ``(callbacks, state)``; pass ``callbacks`` as constructor
    args on ``LlmAgent`` (``**callbacks``) and call
    ``await state.flush()`` on shutdown. ``google-adk`` is not imported
    here, so importing this module never requires it to be installed.
    """
    state = AagateCallbackState(
        base_url,
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        heartbeat_interval_seconds=heartbeat_interval_seconds,
        sink=sink,
        on_error=on_error,
    )
    callbacks = {
        "before_agent_callback": state.on_before_agent,
        "after_agent_callback": state.on_after_agent,
        "before_tool_callback": state.on_before_tool,
        "after_tool_callback": state.on_after_tool,
        "on_tool_error_callback": state.on_tool_error,
    }
    return callbacks, state


async def run_adk_with_aagate(agent: Any, prompt: str, base_url: str, **options: Any):
    """Run one ADK agent turn with AAGATE callbacks attached, yielding ADK
    events as they arrive.

    ``agent`` is a pre-built ``LlmAgent`` (or any runnable root node)
    constructed with the callbacks from :func:`create_aagate_callbacks`;
    ``options`` may carry ``state`` (to flush on exit), ``user_id``,
    ``session_id`` and ``name``/``model`` for the runner. ``google-adk``
    is lazy-imported here.
    """
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    state = options.get("state")
    user_id = str(options.get("user_id", "user-1"))
    session_id = str(options.get("session_id", "aagate-session-1"))
    session_service = InMemorySessionService()
    await session_service.create_session(
        app_name="aagate", user_id=user_id, session_id=session_id
    )
    runner = Runner(app_name="aagate", agent=agent, session_service=session_service)
    try:
        async for event in runner.run_async(
            user_id=user_id,
            session_id=session_id,
            new_message=types.Content(
                role="user", parts=[types.Part(text=prompt)]
            ),
        ):
            yield event
    finally:
        if state is not None:
            await state.flush()
