"""Shared helpers for the AAGATE Microsoft adapter (Python).

The three surfaces (:mod:`aagate_microsoft.sk_filter`,
:mod:`aagate_microsoft.foundry_run_steps`,
:mod:`aagate_microsoft.copilot_poller`) build the same telemetry event
shapes and send through the same background queue:

* :func:`build_tool_decision_event` — pure ``tool.decision`` builder,
  same payload shape as ``tool.invocation`` (``tool`` mirrored in
  ``action`` so the scorer's ``getToolName`` finds it).
* :func:`describe_tool_target` — pure target derivation from tool args.
* :class:`BackgroundSender` — a single daemon thread draining a FIFO
  queue of send tasks. Registration is enqueued first, so by the time
  an event task runs the agent id is set; if registration failed,
  events are dropped with a log instead of raising. Telemetry never
  blocks the agent run and never raises into it.
"""

from __future__ import annotations

import json
import logging
import queue
import threading
import time
from typing import Any, Callable, Optional

logger = logging.getLogger("aagate.microsoft")

__all__ = [
    "BackgroundSender",
    "build_tool_decision_event",
    "describe_tool_target",
    "summarize_text",
    "truncate",
]


def truncate(text: str, limit: int = 200) -> str:
    """Truncate long strings the same way the other adapters do."""
    if len(text) > limit:
        return text[:limit] + "…"
    return text


def _now_iso() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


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
    extra: Optional[dict[str, Any]] = None,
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
    if extra:
        payload.update(extra)
    return {
        "eventType": "tool.decision",
        "timestamp": _now_iso(),
        "payload": payload,
    }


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
    "location",
)


def describe_tool_target(tool: str, tool_args: Any) -> str:
    """Pure: a short human-readable target for a tool call, from its args."""
    if isinstance(tool_args, dict):
        for field_name in _TARGET_FIELDS:
            value = tool_args.get(field_name)
            if isinstance(value, str) and value.strip():
                return truncate(value)
    if tool_args is None:
        return tool
    try:
        text = json.dumps(tool_args, default=str)
    except (TypeError, ValueError):
        return tool
    if text and text != "{}":
        return truncate(text, 120)
    return tool


def summarize_text(value: Any, limit: int = 200) -> str:
    """Short result string for a ``tool.decision`` event."""
    if value is None:
        return "ok"
    if isinstance(value, str):
        return truncate(value, limit) if value else "ok"
    if isinstance(value, dict) and not value:
        return "ok"
    try:
        text = json.dumps(value, default=str)
    except (TypeError, ValueError):
        text = str(value)
    if not text:
        return "ok"
    return truncate(text, limit)


class BackgroundSender:
    """FIFO background sender: one daemon thread, tasks run in order.

    The registration task is enqueued before any event task, so event
    tasks can read the registered agent id when they run. ``enqueue``
    never raises and never blocks the caller; ``flush`` waits until
    the queue drains (or the timeout elapses).
    """

    def __init__(self, on_error: Optional[Callable[[str], None]] = None) -> None:
        self._queue: queue.Queue[Callable[[], None]] = queue.Queue()
        self._on_error = on_error or (lambda message: logger.error(message))
        self._thread = threading.Thread(target=self._drain, daemon=True)
        self._thread.start()

    def _drain(self) -> None:
        while True:
            task = self._queue.get()
            try:
                task()
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self._on_error(f"AAGATE: telemetry send failed: {exc}")
            finally:
                self._queue.task_done()

    def enqueue(self, task: Callable[[], None]) -> None:
        """Queue a send task. Never raises, never blocks."""
        try:
            self._queue.put(task)
        except Exception as exc:  # noqa: BLE001 - telemetry must never raise
            self._on_error(f"AAGATE: dropping telemetry task: {exc}")

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until all queued tasks have run. Returns False on timeout."""
        deadline = time.monotonic() + timeout
        while self._queue.unfinished_tasks > 0:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.005)
        return True
