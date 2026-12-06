"""AAGATE hooks for the Strands Agents SDK (Python).

Maps Strands agent lifecycle hooks onto AAGATE telemetry:

    BeforeInvocationEvent -> register() on first invocation, then a
                             "Run started." heartbeat; a heartbeat is
                             re-sent every 60 s while the invocation
                             is active
    BeforeToolCallEvent   -> tool.invocation, keyed by toolUseId
    AfterToolCallEvent    -> tool.decision, joined to the invocation
                             by toolUseId
    AfterInvocationEvent  -> final "Run finished." heartbeat

Hook events and field names are pinned to ``strands-agents==1.68.0``
(verified 2026-11-28 against the installed package):
``BeforeToolCallEvent`` / ``AfterToolCallEvent`` carry
``tool_use`` (``{"name", "toolUseId", "input"}``); the after-event
additionally carries ``result`` (``{"content", "status",
"toolUseId"}``), ``exception``, and ``duration`` (seconds, float).
Strands' ``HookRegistry.invoke_callbacks`` propagates hook
exceptions to the caller, so every callback here catches everything
and never raises — the adapter is notify-only and cannot fail, block,
or cancel a tool call. (It also never sets ``cancel`` /
``cancel_tool``.)

``strands-agents`` is an optional dependency, never a forced install:
it is imported only inside :meth:`AagateHookProvider.register_hooks`
(when the provider is attached to a real ``Agent``). The pure mapping
functions and :class:`AagateStrandsState` work — and are tested —
without it installed. A stub model is enough to drive a
real ``Agent`` end to end with no AWS account and no model key (see
``tests/test_real_wiring_aws.py``); Ollama works as a real local model
but is not required.

Strands also ships built-in OpenTelemetry
(``StrandsTelemetry().setup_otlp_exporter()``), which is the other
route to AAGATE: point it at the OTLP receiver
(``POST /api/otel/v1/traces``) instead of these hooks. The hooks
path here is the direct one — no collector, no OTel plumbing — and
is what this module implements.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from aagate_sdk import AagateClient, build_heartbeat_event, build_tool_call_event

from aagate_aws._common import (
    BackgroundSender,
    build_tool_decision_event,
    describe_tool_target,
    summarize_text,
    truncate,
)

logger = logging.getLogger("aagate.aws.strands")

# Pinned Strands version. Hook event names and fields come from the
# installed package; this adapter is written and tested against
# exactly this release (verified 2026-11-28).
STRANDS_VERSION = "1.68.0"

__all__ = [
    "STRANDS_VERSION",
    "AagateHookProvider",
    "AagateStrandsState",
    "create_aagate_hooks",
    "describe_tool_result",
]


@dataclass
class ToolCallRecord:
    tool: str
    target: str
    started_at: float
    call_id: str


def _tool_use_fields(tool_use: Any) -> tuple[str, str, Any]:
    """(name, toolUseId, input) from a Strands ``ToolUse`` dict."""
    if isinstance(tool_use, dict):
        name = tool_use.get("name") or "unknown"
        call_id = tool_use.get("toolUseId") or ""
        return str(name), str(call_id), tool_use.get("input")
    return "unknown", "", None


def describe_tool_result(result: Any, exception: Any) -> tuple[str, bool, Optional[str]]:
    """Pure: (result, success, error) for an ``AfterToolCallEvent``.

    A tool result is a list of content blocks (``{"text": ...}`` /
    ``{"json": ...}``); text blocks are joined. An exception, or a
    ``status == "error"`` result, marks the call failed.
    """
    if exception is not None:
        return f"error: {exception}", False, str(exception)
    if isinstance(result, dict):
        if result.get("status") == "error":
            text = _result_text(result.get("content"))
            detail = text if text and text != "ok" else "tool returned an error status"
            return f"error: {detail}", False, detail
        return summarize_text(_result_text(result.get("content"))), True, None
    return summarize_text(result), True, None


def _result_text(content: Any) -> str:
    """Join the text blocks of a Strands tool-result content list."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return summarize_text(content) if content is not None else ""
    parts: list[str] = []
    for block in content:
        if not isinstance(block, dict):
            parts.append(str(block))
            continue
        if isinstance(block.get("text"), str):
            parts.append(block["text"])
        elif "json" in block:
            parts.append(summarize_text(block["json"], 120))
    return "\n".join(part for part in parts if part)


class AagateStrandsState:
    """Hook state: pending calls, registration, and background sends.

    ``sink`` is any object with ``register(name, model, version,
    capabilities)`` and ``send_telemetry_event(event)`` — a real
    :class:`aagate_sdk.AagateClient` satisfies it. Sends run on a
    background FIFO queue (registration first), so a hook callback
    never blocks on a POST and never raises.
    """

    def __init__(
        self,
        base_url: str,
        name: str = "Strands Agent",
        model: Optional[str] = None,
        version: str = f"strands-agents-{STRANDS_VERSION}",
        capabilities: Optional[list[str]] = None,
        heartbeat_interval_seconds: float = 60.0,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.name = name
        self.model = model
        self.version = version
        self.capabilities = capabilities or ["strands-agents"]
        self.heartbeat_interval_seconds = heartbeat_interval_seconds
        self.on_error = on_error or (lambda message: logger.error(message))
        self.sender = BackgroundSender(on_error=self.on_error)
        self.pending: dict[str, ToolCallRecord] = {}
        self.agent_id: Optional[str] = None
        self._registered_name: Optional[str] = None
        self._heartbeat_timer: Optional[threading.Timer] = None
        self._heartbeat_lock = threading.Lock()
        self._heartbeat_active = False
        self._call_counter = 0

    # -- lifecycle ------------------------------------------------------

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until all queued telemetry has been sent."""
        return self.sender.flush(timeout)

    def _send(self, build_event: Callable[[], Optional[dict[str, Any]]]) -> None:
        """Queue a telemetry event. Gated on registration; never raises."""
        def task() -> None:
            try:
                if not self.agent_id:
                    self.on_error("AAGATE: dropping telemetry event, agent not registered.")
                    return
                event = build_event()
                if not event:
                    return
                self.sink.send_telemetry_event(event)
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: telemetry send failed: {exc}")

        self.sender.enqueue(task)

    def _register(self, agent_name: Optional[str], model: Optional[str]) -> None:
        """Register the agent once per agent name. Fire-and-forget."""
        name = agent_name or self.name
        if name == self._registered_name:
            return
        self._registered_name = name

        def do_register() -> None:
            try:
                result = self.sink.register(
                    name,
                    model or self.model or "unknown",
                    self.version,
                    self.capabilities,
                )
                self.agent_id = result["agent_id"]
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: registration failed: {exc}")

        self.sender.enqueue(do_register)

    def _start_heartbeat(self) -> None:
        """Heartbeat every ``heartbeat_interval_seconds`` while an
        invocation is active. Stopped by :meth:`on_after_invocation`."""
        with self._heartbeat_lock:
            if self._heartbeat_active:
                return
            self._heartbeat_active = True
        self._schedule_heartbeat()

    def _schedule_heartbeat(self) -> None:
        with self._heartbeat_lock:
            if not self._heartbeat_active:
                return
            timer = threading.Timer(
                self.heartbeat_interval_seconds, self._heartbeat_tick
            )
            timer.daemon = True
            self._heartbeat_timer = timer
        timer.start()

    def _heartbeat_tick(self) -> None:
        self._send(
            lambda: (
                build_heartbeat_event(self.agent_id or "", "Run active.")
                if self.agent_id
                else None
            )
        )
        self._schedule_heartbeat()

    def _stop_heartbeat(self) -> None:
        with self._heartbeat_lock:
            self._heartbeat_active = False
            timer = self._heartbeat_timer
            self._heartbeat_timer = None
        if timer is not None:
            timer.cancel()

    # -- Strands hooks: each returns None and never raises ---------------

    def on_before_invocation(self, event: Any) -> None:
        try:
            agent = getattr(event, "agent", None)
            agent_name = getattr(agent, "name", None)
            self._register(
                agent_name if isinstance(agent_name, str) else None,
                self.model,
            )
            self._start_heartbeat()
            self._send(
                lambda: (
                    build_heartbeat_event(self.agent_id or "", "Run started.")
                    if self.agent_id
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: before_invocation hook failed: {exc}")
        return None

    def on_after_invocation(self, event: Any) -> None:
        try:
            self._stop_heartbeat()
            self._send(
                lambda: (
                    build_heartbeat_event(self.agent_id or "", "Run finished.")
                    if self.agent_id
                    else None
                )
            )
            self.pending.clear()
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: after_invocation hook failed: {exc}")
        return None

    def on_before_tool_call(self, event: Any) -> None:
        try:
            tool_use = getattr(event, "tool_use", None)
            name, call_id, tool_input = _tool_use_fields(tool_use)
            if not call_id:
                self._call_counter += 1
                call_id = f"synthetic-{name}-{self._call_counter}"
            target = describe_tool_target(name, tool_input)
            self.pending[call_id] = ToolCallRecord(
                tool=name, target=target, started_at=time.monotonic(), call_id=call_id
            )
            self._send(
                lambda: (
                    build_tool_call_event(self.agent_id or "", name, target, "started")
                    if self.agent_id
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: before_tool_call hook failed: {exc}")
        return None

    def on_after_tool_call(self, event: Any) -> None:
        try:
            tool_use = getattr(event, "tool_use", None)
            name, call_id, _ = _tool_use_fields(tool_use)
            record = self.pending.pop(call_id, None) if call_id else None
            if record is None:
                # No toolUseId on this side: fall back to the most recent
                # pending record for this tool.
                for pending_id in reversed(list(self.pending)):
                    candidate = self.pending[pending_id]
                    if candidate.tool == name:
                        del self.pending[pending_id]
                        record = candidate
                        call_id = candidate.call_id
                        break
            if not call_id:
                call_id = f"synthetic-{name}-unknown"
            tool_name = record.tool if record else name
            target = record.target if record else name
            duration_ms: Optional[int] = None
            event_duration = getattr(event, "duration", None)
            if isinstance(event_duration, (int, float)):
                duration_ms = max(0, int(event_duration * 1000))
            elif record is not None:
                duration_ms = max(
                    0, int((time.monotonic() - record.started_at) * 1000)
                )
            result, success, error = describe_tool_result(
                getattr(event, "result", None), getattr(event, "exception", None)
            )
            self._send(
                lambda: (
                    build_tool_decision_event(
                        self.agent_id or "",
                        function_call_id=call_id,
                        tool=tool_name,
                        target=target,
                        result=result,
                        success=success,
                        error=error,
                        duration_ms=duration_ms,
                    )
                    if self.agent_id
                    else None
                )
            )
        except Exception as exc:  # noqa: BLE001 - a hook must never raise
            self.on_error(f"AAGATE: after_tool_call hook failed: {exc}")
        return None


class AagateHookProvider:
    """A Strands :class:`HookProvider` reporting runs to AAGATE.

    Pass an instance in ``Agent(hooks=[provider])``. ``strands`` is
    only imported for the base class when available; the provider
    works as a plain object otherwise (the registry only calls
    ``register_hooks``).
    """

    def __init__(self, state: AagateStrandsState) -> None:
        self.state = state

    def register_hooks(self, registry: Any) -> None:
        """Subscribe the four lifecycle callbacks.

        Raises ``ImportError`` when ``strands-agents`` is not
        installed — a real ``Agent`` run needs the package. The state
        methods can still be driven directly without it (see the
        offline example).
        """
        from strands.hooks.events import (
            AfterInvocationEvent,
            AfterToolCallEvent,
            BeforeInvocationEvent,
            BeforeToolCallEvent,
        )

        registry.add_callback(
            BeforeInvocationEvent, self.state.on_before_invocation
        )
        registry.add_callback(
            AfterInvocationEvent, self.state.on_after_invocation
        )
        registry.add_callback(
            BeforeToolCallEvent, self.state.on_before_tool_call
        )
        registry.add_callback(
            AfterToolCallEvent, self.state.on_after_tool_call
        )


def create_aagate_hooks(
    base_url: str,
    name: str = "Strands Agent",
    model: Optional[str] = None,
    version: str = f"strands-agents-{STRANDS_VERSION}",
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    sink: Any = None,
    on_error: Optional[Callable[[str], None]] = None,
) -> tuple[AagateHookProvider, AagateStrandsState]:
    """Build the Strands hook provider for AAGATE.

    Returns ``(provider, state)``; pass ``provider`` in
    ``Agent(hooks=[provider])`` and call ``state.flush()`` on
    shutdown. ``strands-agents`` is not imported here, so importing
    this module never requires it to be installed.
    """
    state = AagateStrandsState(
        base_url,
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        heartbeat_interval_seconds=heartbeat_interval_seconds,
        sink=sink,
        on_error=on_error,
    )
    return AagateHookProvider(state), state
