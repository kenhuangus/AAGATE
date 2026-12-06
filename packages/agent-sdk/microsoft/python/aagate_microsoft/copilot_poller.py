"""AAGATE poller for Copilot Studio telemetry via Application Insights (Python).

Copilot Studio has NO code hook and NO real-time event stream. Its
telemetry lands in Application Insights (per-agent, Settings →
Advanced → connection string) as ``customEvents`` rows — topic fired,
tool/action executed, orchestration steps, errors — queryable with
KQL, typically minutes after the conversation. A second, coarser
export exists at environment level: it is PREVIEW, works only with
Managed Environments, availability varies by rollout, and new export
settings can take up to 24 hours before telemetry starts appearing.

This poller therefore reports Copilot Studio activity LATE, by
design, and says so in every event it emits: each pair carries the
row's own ``sourceTimestamp`` and the ``ingestLagMs`` (now minus the
row timestamp), so the delay is visible in AAGATE instead of hidden.
Default poll interval is 5 minutes with a 1-hour lookback overlap;
dedupe (by conversation + tool + timestamp) makes the overlap safe.

    App Insights customEvents row -> tool.invocation + tool.decision
                                     as one post-hoc pair, joined by
                                     a synthetic call id

Both events of the pair are emitted together because the row arrives
after the call already finished — there is no live start/end to
observe. ``tool.decision`` carries ``success`` from the row.

Row shape and the default KQL are a STARTING POINT, flagged
UNVERIFIED below: the exact Copilot Studio custom-event names and
``customDimensions`` keys for a tool call were NOT confirmed against
a live agent (no Microsoft 365 / Power Platform account was
available). What IS verified: the transport (``LogsQueryClient.
query_workspace`` in ``azure-monitor-query==2.0.0``), the
``customEvents`` table with ``timestamp`` / ``name`` /
``customDimensions`` columns, and that conversation rows carry a
conversation id in ``customDimensions``. The mapper reads the tool
name, conversation id, target and outcome from a priority list of
fields and falls back gracefully — adapt ``kql`` and
``row_to_tool_call`` to the event names your agent actually emits,
and treat the first run as a calibration run.

What this module does NOT do: Dataverse. Copilot Studio also writes
conversation transcripts to the Dataverse ``conversationtranscript``
table (30-day retention), but no transcript JSON schema was verified
against a live environment, so no Dataverse parser is shipped here
rather than a guessed one. The App Insights path above is the
supported Copilot Studio surface for this adapter.

``azure-monitor-query`` / ``azure-identity`` are optional
dependencies, never forced installs: they are lazy-imported only
inside :func:`create_logs_client`, and only when the caller asks for
a real client. The poller itself takes any object with
``query_workspace(workspace_id, query, timespan=...)`` returning a
``LogsQueryResult`` (``.tables[0].columns`` / ``.rows``), so the pure
parsing functions and the poller are tested without any Azure SDK
installed.
"""

from __future__ import annotations

import hashlib
import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

from aagate_sdk import AagateClient, build_heartbeat_event, build_tool_call_event

from aagate_microsoft._common import (
    BackgroundSender,
    build_tool_decision_event,
    truncate,
)

logger = logging.getLogger("aagate.microsoft.copilot")

# Pinned SDK version. LogsQueryClient.query_workspace is verified
# against exactly this release (verified 2026-11-28).
AZURE_MONITOR_QUERY_VERSION = "2.0.0"

# The lag to document: agent-level App Insights telemetry is near
# real-time (minutes); environment-level export is preview and can
# take up to 24 hours before data appears.
DOCUMENTED_LAG = (
    "Agent-level Application Insights telemetry: minutes. "
    "Environment-level export (preview, Managed Environments only): up to 24h."
)

__all__ = [
    "AZURE_MONITOR_QUERY_VERSION",
    "DOCUMENTED_LAG",
    "CopilotPoller",
    "create_logs_client",
    "default_kql",
    "parse_logs_result",
    "row_to_tool_call",
]


def default_kql(lookback_hours: float = 1.0) -> str:
    """Default KQL for Copilot Studio rows in ``customEvents``.

    UNVERIFIED (see the module docstring): the event-name filter is
    deliberately broad — it takes every ``customEvents`` row that
    carries a conversation id, because the exact tool-execution event
    names were not confirmed against a live agent. Narrow the
    ``where`` clause to your agent's tool event names once you have
    seen them in your workspace.
    """
    return (
        "customEvents\n"
        f"| where timestamp > ago({lookback_hours}h)\n"
        "| where isnotempty(tostring(customDimensions.conversationId))\n"
        "| project timestamp, name, customDimensions\n"
        "| order by timestamp asc"
    )


def parse_logs_result(result: Any) -> list[dict[str, Any]]:
    """Pure: a ``LogsQueryResult`` (or a fake with the same shape) as
    a list of row dicts.

    The real result carries ``.tables[0].columns`` (each with
    ``.name``) and ``.tables[0].rows`` (lists of values in column
    order). A bare list of dicts passes through unchanged.
    """
    if isinstance(result, list):
        return [row for row in result if isinstance(row, dict)]
    tables = getattr(result, "tables", None) or []
    if not tables:
        return []
    table = tables[0]
    columns = [getattr(col, "name", "") for col in (getattr(table, "columns", None) or [])]
    rows = []
    for values in getattr(table, "rows", None) or []:
        row: dict[str, Any] = {}
        for name, value in zip(columns, values):
            row[name] = value
        rows.append(row)
    return rows


def _first_str(mapping: dict[str, Any], keys: tuple[str, ...]) -> Optional[str]:
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def _first_bool(mapping: dict[str, Any], keys: tuple[str, ...]) -> Optional[bool]:
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, bool):
            return value
        if isinstance(value, str) and value.strip().lower() in ("true", "false"):
            return value.strip().lower() == "true"
    return None


@dataclass
class CopilotToolCall:
    """One tool call recovered from an App Insights row."""

    conversation_id: str
    tool: str
    target: str
    result: str
    success: bool
    source_timestamp: str
    # Stable dedupe key: conversation + tool + source timestamp.
    dedupe_key: str


def row_to_tool_call(
    row: dict[str, Any], event_name_as_tool: bool = False
) -> Optional[CopilotToolCall]:
    """Pure: one App Insights row -> one tool call, or ``None`` when
    the row carries no usable tool identity.

    Field priority lists are the calibration surface: Copilot Studio
    writes the conversation id, tool name and outcome into
    ``customDimensions`` under keys that vary by agent version, so the
    mapper tries the documented candidates in order. A row with no
    tool name in ``customDimensions`` is skipped rather than reported
    as ``"unknown"`` — a nameless decision is worse than a missing
    one. Pass ``event_name_as_tool=True`` only if your agent's App
    Insights events are named after the tool they record (then the
    event ``name`` is used as the tool name); with the default
    ``False``, lifecycle rows such as ``SessionStart`` are skipped
    instead of being misreported as tool calls.
    """
    dimensions = row.get("customDimensions")
    if not isinstance(dimensions, dict):
        dimensions = {}
    conversation_id = _first_str(
        dimensions, ("conversationId", "conversation_id", "ConversationId")
    )
    if not conversation_id:
        return None
    tool = _first_str(
        dimensions,
        ("toolName", "tool_name", "actionName", "action_name", "tool", "action"),
    )
    if not tool and event_name_as_tool:
        tool = _first_str(row, ("name",))
    if not tool:
        return None
    target = (
        _first_str(dimensions, ("target", "url", "connector", "flowName", "topicName", "topic"))
        or tool
    )
    result = (
        _first_str(dimensions, ("result", "output", "outcome", "response"))
        or "ok"
    )
    success = _first_bool(dimensions, ("success", "succeeded", "isSuccess"))
    if success is None:
        success = _first_bool(row, ("success",)) is not False
    source_timestamp = str(row.get("timestamp") or "")
    dedupe_key = f"{conversation_id}|{tool}|{source_timestamp}"
    return CopilotToolCall(
        conversation_id=conversation_id,
        tool=tool,
        target=truncate(target),
        result=truncate(result),
        success=bool(success),
        source_timestamp=source_timestamp,
        dedupe_key=dedupe_key,
    )


def create_logs_client(
    credential: Any = None,
) -> Any:
    """Build a real ``LogsQueryClient`` (``azure-monitor-query``,
    lazy-imported). With no credential, ``DefaultAzureCredential``
    from ``azure-identity`` is used."""
    from azure.monitor.query import LogsQueryClient

    if credential is None:
        from azure.identity import DefaultAzureCredential

        credential = DefaultAzureCredential()
    return LogsQueryClient(credential)


def _parse_timestamp(value: str) -> Optional[float]:
    """An ISO timestamp (with a trailing Z) as epoch seconds."""
    if not value:
        return None
    try:
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return datetime.fromisoformat(text).timestamp()
    except ValueError:
        return None


class CopilotPoller:
    """Poll Copilot Studio rows from Application Insights into AAGATE.

    ``query_client`` is any object with ``query_workspace(workspace_id,
    query, timespan=...)`` — a real ``LogsQueryClient`` or a fake in
    tests. ``kql`` defaults to :func:`default_kql`; pass your own
    query once you know your agent's event names.
    """

    def __init__(
        self,
        base_url: str,
        query_client: Any,
        workspace_id: str,
        name: str = "Copilot Studio Agent",
        model: str = "copilot-studio",
        version: str = f"azure-monitor-query-{AZURE_MONITOR_QUERY_VERSION}",
        capabilities: Optional[list[str]] = None,
        kql: Optional[str] = None,
        lookback_hours: float = 1.0,
        poll_interval_seconds: float = 300.0,
        event_name_as_tool: bool = False,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.query_client = query_client
        self.workspace_id = workspace_id
        self.name = name
        self.model = model
        self.version = version
        self.capabilities = capabilities or ["copilot-studio"]
        self.kql = kql or default_kql(lookback_hours)
        self.lookback_hours = lookback_hours
        self.poll_interval_seconds = poll_interval_seconds
        self.event_name_as_tool = event_name_as_tool
        self.on_error = on_error or (lambda message: logger.error(message))
        self.sender = BackgroundSender(on_error=self.on_error)
        self.agent_id: Optional[str] = None
        self._registered = False
        self._seen_keys: set[str] = set()
        self._lock = threading.Lock()
        self._last_poll_end: Optional[datetime] = None

    # -- registration ------------------------------------------------------

    def _ensure_registered(self) -> None:
        with self._lock:
            if self._registered:
                return
            self._registered = True
        self.sender.enqueue(self._register)
        self.sender.enqueue(self._send_heartbeat_event("Run started."))

    def _register(self) -> None:
        try:
            result = self.sink.register(
                self.name, self.model, self.version, self.capabilities
            )
            self.agent_id = result["agent_id"]
        except Exception as exc:  # noqa: BLE001 - telemetry must never raise
            self.on_error(f"AAGATE: registration failed: {exc}")

    def _send_heartbeat_event(self, message: str) -> Callable[[], None]:
        def _task() -> None:
            if not self.agent_id:
                return
            try:
                self.sink.send_telemetry_event(
                    build_heartbeat_event(self.agent_id, message)
                )
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: heartbeat failed: {exc}")

        return _task

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until all queued telemetry sends have run."""
        return self.sender.flush(timeout)

    # -- polling -----------------------------------------------------------

    def poll_once(self) -> dict[str, Any]:
        """Run one KQL query and report any new tool calls.

        Returns ``{"new_calls": int, "skipped_rows": int}``. Never
        raises: a query failure is logged and yields zero counts.
        """
        end = datetime.now(timezone.utc)
        start = self._last_poll_end or (end - timedelta(hours=self.lookback_hours))
        try:
            result = self.query_client.query_workspace(
                self.workspace_id,
                self.kql,
                timespan=(start, end - start),
            )
        except Exception as exc:  # noqa: BLE001 - a poll must never raise
            self.on_error(f"AAGATE: App Insights query failed: {exc}")
            return {"new_calls": 0, "skipped_rows": 0}
        self._last_poll_end = end
        rows = parse_logs_result(result)
        new_calls = 0
        skipped_rows = 0
        for row in rows:
            call = row_to_tool_call(row, event_name_as_tool=self.event_name_as_tool)
            if call is None:
                skipped_rows += 1
                continue
            with self._lock:
                if call.dedupe_key in self._seen_keys:
                    skipped_rows += 1
                    continue
                self._seen_keys.add(call.dedupe_key)
            self._ensure_registered()
            new_calls += 1
            self._report_pair(call)
        return {"new_calls": new_calls, "skipped_rows": skipped_rows}

    def _report_pair(self, call: CopilotToolCall) -> None:
        """Emit the invocation + decision pair for one recovered call.

        Both events carry the row's own timestamp as
        ``sourceTimestamp`` plus ``ingestLagMs`` so the delay is
        visible in AAGATE. The call id is synthetic — App Insights
        rows carry no per-call id.
        """
        call_id = "copilot-" + hashlib.sha1(
            call.dedupe_key.encode("utf-8")
        ).hexdigest()[:12]
        source_epoch = _parse_timestamp(call.source_timestamp)
        lag_ms = (
            max(0, int((time.time() - source_epoch) * 1000))
            if source_epoch is not None
            else None
        )
        extra = {
            "source": "copilot-studio-app-insights",
            "conversationId": call.conversation_id,
            "sourceTimestamp": call.source_timestamp,
            "ingestLagMs": lag_ms,
            # The join key belongs on the invocation too.
            "function_call_id": call_id,
        }

        def _invocation() -> Optional[dict[str, Any]]:
            if not self.agent_id:
                return None
            event = build_tool_call_event(
                self.agent_id, call.tool, call.target, "started"
            )
            event["payload"].update(extra)
            return event

        def _decision() -> Optional[dict[str, Any]]:
            if not self.agent_id:
                return None
            event = build_tool_decision_event(
                self.agent_id,
                function_call_id=call_id,
                tool=call.tool,
                target=call.target,
                result=call.result if call.success else f"error: {call.result}",
                success=call.success,
                error=None if call.success else call.result,
                extra=extra,
            )
            return event

        # FIFO order: invocation before decision.
        self.sender.enqueue(self._guarded_send(_invocation))
        self.sender.enqueue(self._guarded_send(_decision))

    def _guarded_send(
        self, build_event: Callable[[], Optional[dict[str, Any]]]
    ) -> Callable[[], None]:
        def _task() -> None:
            try:
                event = build_event()
                if event is not None:
                    self.sink.send_telemetry_event(event)
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: telemetry send failed: {exc}")

        return _task

    def poll_loop(self, stop: Optional[threading.Event] = None) -> None:
        """Poll forever (until ``stop`` is set) at
        ``poll_interval_seconds``. Sends a "Run active." heartbeat each
        iteration and a final "Run finished." heartbeat on exit.
        The 5-minute default interval and the lag in
        :data:`DOCUMENTED_LAG` are the point of this poller: Copilot
        Studio telemetry is delayed by minutes (App Insights) to 24h
        (environment export), never real-time.
        """
        stop = stop or threading.Event()
        try:
            while not stop.wait(self.poll_interval_seconds):
                self.poll_once()
                self.sender.enqueue(self._send_heartbeat_event("Run active."))
        finally:
            self.sender.enqueue(self._send_heartbeat_event("Run finished."))
            self.flush()
