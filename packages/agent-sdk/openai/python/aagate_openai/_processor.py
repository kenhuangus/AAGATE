"""AagateTracingProcessor for the OpenAI Agents SDK (Python).

Wires AAGATE telemetry into an OpenAI Agents run with zero changes to
agent code:

- Agent span start  -> register the agent by name (+ configured
  model/version), deduped by name; start a synthesized heartbeat while
  the run is active. Agent span end -> stop that heartbeat.
- Function span start -> ``tool.invocation``; end -> ``tool.decision``
  (error result when the span carries an error).
- Handoff span end -> a low-severity report event naming both agents.
- Response span end -> hosted-tool calls inside the response
  (``web_search_call``, ``file_search_call``, ``code_interpreter_call``)
  reported as tool events, using the item type as the tool name.

The platform SDK has no stable agent id, so identity is name +
model + version and telemetry is attributed to the agent whose span is
on top of the stack when the event fires.

Notify-only: every send is wrapped so a failed POST (or a failed
registration) can never throw into the run or block a tool call. The
``on_error`` callback (default: print to stderr) is the only visible
trace.

``openai-agents`` is an optional dependency of this package. It is
imported lazily, inside :func:`create_processor` and
:func:`install_aagate_tracing` only, so importing this module never
requires the platform SDK to be installed. The pure span mapping in
:mod:`aagate_openai._mapping` has no platform-SDK import at all.
"""

from __future__ import annotations

import json
import sys
import threading
import urllib.request
from typing import Any, Callable, Optional, Protocol

from aagate_sdk import AagateClient

from ._mapping import _get, events_for_span_end, events_for_span_start, heartbeat_event

__all__ = [
    "create_client_sink",
    "create_processor",
    "create_sink",
    "install_aagate_tracing",
    "install_aagate_tracing_for_client",
]


class TelemetrySink(Protocol):
    """Where registration and telemetry go. The processor never touches HTTP itself."""

    def register(
        self,
        name: str,
        model: str = "unknown",
        version: str = "unknown",
        capabilities: Optional[list[str]] = None,
    ) -> dict[str, str]: ...

    def send_telemetry(self, agent_id: str, event: dict[str, Any]) -> None: ...


class _ClientSink:
    """Sink backed by a real ``AagateClient`` + a direct telemetry POST."""

    def __init__(self, client: AagateClient, timeout_seconds: float = 5.0) -> None:
        self._client = client
        self._timeout_seconds = timeout_seconds

    def register(
        self,
        name: str,
        model: str = "unknown",
        version: str = "unknown",
        capabilities: Optional[list[str]] = None,
    ) -> dict[str, str]:
        return self._client.register(
            name=name, model=model, version=version, capabilities=capabilities
        )

    def send_telemetry(self, agent_id: str, event: dict[str, Any]) -> None:
        # The event payload already carries the agent id.
        request = urllib.request.Request(
            f"{self._client.base_url}/api/telemetry",
            data=json.dumps(event).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self._timeout_seconds) as response:
            response.read()


def create_client_sink(
    client: AagateClient, timeout_seconds: float = 5.0
) -> TelemetrySink:
    return _ClientSink(client, timeout_seconds)


def create_sink(base_url: str, timeout_seconds: float = 5.0) -> TelemetrySink:
    """Sink backed by a base URL (builds its own ``AagateClient``)."""
    return create_client_sink(AagateClient(base_url), timeout_seconds)


def _default_on_error(error: BaseException) -> None:
    print(f"[aagate-openai] {error}", file=sys.stderr)


class _ProcessorCore:
    """The processor logic, independent of the platform SDK's ABC.

    ``agents.tracing.TracingProcessor`` is synchronous (its methods are
    plain ``def`` and the provider calls them inline), so this core is
    synchronous too: registration and telemetry POSTs happen inline on
    the run path, wrapped so they can never raise into the run.
    """

    def __init__(
        self,
        sink: TelemetrySink,
        *,
        name: str = "agent",
        model: str = "unknown",
        version: str = "unknown",
        capabilities: Optional[list[str]] = None,
        heartbeat_interval_seconds: float = 60.0,
        on_error: Optional[Callable[[BaseException], None]] = None,
    ) -> None:
        self._sink = sink
        self._fallback_name = name
        self._model = model
        self._version = version
        self._capabilities = list(capabilities or [])
        self._heartbeat_interval_seconds = heartbeat_interval_seconds
        self._on_error = on_error or _default_on_error
        self._agent_ids: dict[str, str] = {}
        self._heartbeat_stops: dict[str, threading.Event] = {}
        #: Agent names whose spans are currently open, innermost last.
        self._agent_stack: list[str] = []
        self._stopped = False

    # -- introspection (used by tests) -------------------------------------
    def registered_agent_id(self, name: str) -> Optional[str]:
        return self._agent_ids.get(name)

    def registered_names(self) -> list[str]:
        return list(self._agent_ids)

    # -- TracingProcessor interface (sync) ----------------------------------
    def on_trace_start(self, trace: Any) -> None:
        # No-op: registration and heartbeats key off agent spans, not traces.
        pass

    def on_trace_end(self, trace: Any) -> None:
        pass

    def on_span_start(self, span: Any) -> None:
        data = span.span_data
        span_type = _get(data, "type")
        if span_type == "agent":
            name = _get(data, "name") or self._fallback_name
            self._agent_stack.append(name)
            try:
                self._ensure_registered(name, data)
            except Exception as exc:  # noqa: BLE001 - notify-only
                self._on_error(exc)
            self._start_heartbeat(name)
            return
        if span_type == "function":
            self._send_span_events(
                self._current_agent_name(),
                lambda agent_id: events_for_span_start(agent_id, data),
            )

    def on_span_end(self, span: Any) -> None:
        data = span.span_data
        span_type = _get(data, "type")
        error = getattr(span, "error", None)
        if span_type == "agent":
            name = _get(data, "name") or self._fallback_name
            if name in self._agent_stack:
                self._agent_stack.remove(name)
            self._stop_heartbeat(name)
            return
        self._send_span_events(
            self._current_agent_name(),
            lambda agent_id: events_for_span_end(agent_id, data, error),
        )

    def shutdown(self, timeout: Optional[float] = None) -> None:
        self._stopped = True
        for name in list(self._heartbeat_stops):
            self._stop_heartbeat(name)

    def force_flush(self) -> None:
        # Sends are synchronous: nothing is queued.
        pass

    def flush(self) -> None:
        pass

    # -- internals -----------------------------------------------------------
    def _current_agent_name(self) -> str:
        return self._agent_stack[-1] if self._agent_stack else self._fallback_name

    def _ensure_registered(self, name: str, span_data: Any) -> str:
        existing = self._agent_ids.get(name)
        if existing:
            return existing
        tools = _get(span_data, "tools") or []
        result = self._sink.register(
            name=name,
            model=self._model,
            version=self._version,
            capabilities=[*self._capabilities, *tools],
        )
        agent_id = result["agent_id"]
        self._agent_ids[name] = agent_id
        return agent_id

    def _agent_id_for(self, name: str) -> str:
        existing = self._agent_ids.get(name)
        if existing:
            return existing
        # No agent span ever started for this name (e.g. a hand-dispatched
        # span): register with the configured identity.
        return self._ensure_registered(name, {})

    def _start_heartbeat(self, name: str) -> None:
        if self._stopped or name in self._heartbeat_stops:
            return
        stop = threading.Event()

        def _loop() -> None:
            while not stop.wait(self._heartbeat_interval_seconds):
                try:
                    agent_id = self._agent_id_for(name)
                    self._sink.send_telemetry(agent_id, heartbeat_event(agent_id))
                except Exception as exc:  # noqa: BLE001 - notify-only
                    self._on_error(exc)

        thread = threading.Thread(target=_loop, daemon=True)
        thread.start()
        self._heartbeat_stops[name] = stop

    def _stop_heartbeat(self, name: str) -> None:
        stop = self._heartbeat_stops.pop(name, None)
        if stop is not None:
            stop.set()

    def _send_span_events(
        self, name: str, build: Callable[[str], list[dict[str, Any]]]
    ) -> None:
        # Probe first with a throwaway id: spans that produce no events
        # (turn/task/generation spans, response spans with no hosted-tool
        # items) must not trigger a registration for the fallback agent.
        if not build("__probe__"):
            return
        try:
            agent_id = self._agent_id_for(name)
            for event in build(agent_id):
                self._sink.send_telemetry(agent_id, event)
        except Exception as exc:  # noqa: BLE001 - notify-only
            self._on_error(exc)


def create_processor(
    sink: TelemetrySink,
    *,
    name: str = "agent",
    model: str = "unknown",
    version: str = "unknown",
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    on_error: Optional[Callable[[BaseException], None]] = None,
):
    """Build an ``AagateTracingProcessor`` (a ``TracingProcessor``) wired to ``sink``.

    The platform SDK is imported lazily here, so this is the only place
    that requires ``openai-agents`` to be installed.
    """
    from agents.tracing import TracingProcessor

    # Base order matters: the concrete core first, so its methods win over
    # the ABC's abstract ones (both for dispatch and for ABCMeta's
    # abstract-method check).
    class AagateTracingProcessor(_ProcessorCore, TracingProcessor):
        """Reports an OpenAI Agents run to AAGATE as telemetry."""

        def __init__(
            self,
            sink: TelemetrySink,
            *,
            name: str = "agent",
            model: str = "unknown",
            version: str = "unknown",
            capabilities: Optional[list[str]] = None,
            heartbeat_interval_seconds: float = 60.0,
            on_error: Optional[Callable[[BaseException], None]] = None,
        ) -> None:
            _ProcessorCore.__init__(
                self,
                sink,
                name=name,
                model=model,
                version=version,
                capabilities=capabilities,
                heartbeat_interval_seconds=heartbeat_interval_seconds,
                on_error=on_error,
            )

    return AagateTracingProcessor(
        sink,
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        heartbeat_interval_seconds=heartbeat_interval_seconds,
        on_error=on_error,
    )


def install_aagate_tracing(
    sink: TelemetrySink,
    *,
    name: str = "agent",
    model: str = "unknown",
    version: str = "unknown",
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    on_error: Optional[Callable[[BaseException], None]] = None,
):
    """Create the processor and register it with the SDK's global trace provider.

    The SDK is imported lazily, so this is the only function (besides
    :func:`create_processor`) that requires ``openai-agents`` to be installed.
    """
    from agents.tracing import add_trace_processor

    processor = create_processor(
        sink,
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        heartbeat_interval_seconds=heartbeat_interval_seconds,
        on_error=on_error,
    )
    add_trace_processor(processor)
    return processor


def install_aagate_tracing_for_client(
    client: AagateClient,
    *,
    name: str = "agent",
    model: str = "unknown",
    version: str = "unknown",
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    on_error: Optional[Callable[[BaseException], None]] = None,
):
    """``install_aagate_tracing`` backed by a real ``AagateClient``."""
    return install_aagate_tracing(
        create_client_sink(client),
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        heartbeat_interval_seconds=heartbeat_interval_seconds,
        on_error=on_error,
    )
