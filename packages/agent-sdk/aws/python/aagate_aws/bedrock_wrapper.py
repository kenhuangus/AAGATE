"""AAGATE wrapper for Amazon Bedrock Agents (Python).

Maps a Bedrock agent run onto AAGATE telemetry by capturing the
``invoke_agent(enableTrace=True)`` response stream live:

    trace.orchestrationTrace.invocationInput -> tool.invocation
    trace.orchestrationTrace.observation     -> tool.decision, joined
                                                 to the invocation by
                                                 traceId
    trace.failureTrace                      -> tool.decision with the
                                                 failure (or an anomaly
                                                 event when no call is
                                                 pending)
    trace.guardrailTrace (INTERVENED) -> policy.violation

The trace exists ONLY in the response stream and is not persisted —
if the caller does not capture it, it is gone. This wrapper is the
capture point: it yields every stream event unchanged (``chunk``,
``trace``, ``files``, ``returnControl``) so existing ``for event in
response["completion"]`` code works untouched, and reports telemetry
as a side effect while the stream is consumed.

Trace shapes are pinned to ``boto3==1.44.13`` (verified 2026-11-28
against the installed service model for ``bedrock-agent-runtime``):
``TracePart`` carries ``agentId`` / ``agentName`` / ``agentAliasId`` /
``agentVersion`` / ``sessionId`` and a ``trace`` union; an
``orchestrationTrace`` is itself a union, so each trace event carries
exactly one of ``invocationInput`` / ``observation`` / ``rationale``
/ ``modelInvocationInput`` / ``modelInvocationOutput``. The
invocation and its observation arrive as separate trace events; both
carry the step's ``traceId``, which is the join key. When the
``traceId`` is missing, the decision falls back to the most recent
pending record.

``boto3`` is an optional dependency, never a forced install: it is
lazy-imported nowhere in this module at all — the wrapper takes a
client object (anything with ``invoke_agent``) and a stream of event
dicts, so the pure parsing functions and :class:`AagateBedrockTracer`
work — and are tested — without it installed. Only the quickstart
needs real AWS credentials and a Bedrock agent.

The wrapper is notify-only: telemetry sends run on a background
thread (see :mod:`aagate_aws._common`), failures are logged, and no
telemetry failure ever raises into the host run. A failure of
``invoke_agent`` itself, or an error event in the stream, still
propagates to the caller — those are the host run's own failures,
not telemetry's.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Iterator, Optional

from aagate_sdk import AagateClient, build_heartbeat_event, build_report_event, build_tool_call_event

from aagate_aws._common import (
    BackgroundSender,
    build_tool_decision_event,
    describe_tool_target,
    summarize_text,
    truncate,
)

logger = logging.getLogger("aagate.aws.bedrock")

# Pinned boto3 version. Trace shapes come from the bedrock-agent-runtime
# service model; this adapter is written and tested against exactly
# this release (verified 2026-11-28).
BOTO3_VERSION = "1.44.13"

__all__ = [
    "BOTO3_VERSION",
    "AagateBedrockTracer",
    "describe_invocation",
    "describe_observation",
    "run_bedrock_with_aagate",
]


@dataclass
class ToolCallRecord:
    tool: str
    target: str
    started_at: float
    call_id: str
    extra: Optional[dict[str, Any]] = None


def _parameters_as_dict(invocation_input: dict[str, Any]) -> dict[str, Any]:
    """Action-group parameters ([{name, type, value}]) as a plain dict."""
    action_group = invocation_input.get("actionGroupInvocationInput") or {}
    args: dict[str, Any] = {}
    parameters = action_group.get("parameters")
    if isinstance(parameters, list):
        for parameter in parameters:
            if isinstance(parameter, dict) and isinstance(parameter.get("name"), str):
                args[parameter["name"]] = parameter.get("value")
    api_path = action_group.get("apiPath")
    if isinstance(api_path, str) and api_path:
        args.setdefault("apiPath", api_path)
    verb = action_group.get("verb")
    if isinstance(verb, str) and verb:
        args.setdefault("verb", verb)
    return args


def describe_invocation(
    invocation_input: dict[str, Any],
) -> tuple[str, str, dict[str, Any]]:
    """Pure: (tool, target, extra payload fields) for an invocationInput.

    Action groups report as ``<actionGroupName>.<function>``; a
    knowledge-base lookup reports as ``knowledge-base-lookup`` with
    the query as target; code-interpreter and collaborator calls
    report under their own names.
    """
    action_group = invocation_input.get("actionGroupInvocationInput")
    if isinstance(action_group, dict):
        group = action_group.get("actionGroupName") or "action-group"
        function = action_group.get("function") or ""
        tool = f"{group}.{function}" if function else str(group)
        args = _parameters_as_dict(invocation_input)
        target = describe_tool_target(tool, args)
        return tool, target, {}

    knowledge_base = invocation_input.get("knowledgeBaseLookupInput")
    if isinstance(knowledge_base, dict):
        query = knowledge_base.get("text") or ""
        target = truncate(str(query)) if query else "knowledge-base-lookup"
        extra: dict[str, Any] = {}
        knowledge_base_id = knowledge_base.get("knowledgeBaseId")
        if isinstance(knowledge_base_id, str) and knowledge_base_id:
            extra["knowledgeBaseId"] = knowledge_base_id
        return "knowledge-base-lookup", target, extra

    code = invocation_input.get("codeInterpreterInvocationInput")
    if isinstance(code, dict):
        source = code.get("code") or ""
        first_line = str(source).splitlines()[0] if str(source).strip() else ""
        return (
            "code-interpreter",
            truncate(first_line) if first_line else "code-interpreter",
            {},
        )

    collaborator = invocation_input.get("agentCollaboratorInvocationInput")
    if isinstance(collaborator, dict):
        name = collaborator.get("agentCollaboratorName") or "collaborator"
        payload = collaborator.get("input") or {}
        text = payload.get("text") if isinstance(payload, dict) else None
        target = truncate(str(text)) if text else f"collaborator/{name}"
        return f"collaborator/{name}", target, {}

    return "unknown", "unknown", {}


def _reference_summary(references: Any) -> str:
    """Short summary of retrieved knowledge-base references."""
    if not isinstance(references, list):
        return "no references"
    if not references:
        return "no references"
    first = references[0] if isinstance(references[0], dict) else {}
    content = first.get("content") or {}
    text = content.get("text") if isinstance(content, dict) else None
    summary = f"retrieved {len(references)} reference{'s' if len(references) != 1 else ''}"
    if isinstance(text, str) and text.strip():
        summary += f": {truncate(text.strip(), 120)}"
    return summary


def describe_observation(
    observation: dict[str, Any],
) -> tuple[str, str, bool, Optional[str], Optional[str]]:
    """Pure: (tool, result, success, error, fallback-target) for an observation.

    ``tool`` is only a fallback name, used when the invocation was
    missed (e.g. the stream was joined mid-run) and no pending record
    exists to join on. The normal path joins on ``traceId`` and keeps
    the invocation's tool and target.
    """
    action_group = observation.get("actionGroupInvocationOutput")
    if isinstance(action_group, dict):
        return (
            "action-group",
            summarize_text(action_group.get("text")),
            True,
            None,
            None,
        )

    knowledge_base = observation.get("knowledgeBaseLookupOutput")
    if isinstance(knowledge_base, dict):
        return (
            "knowledge-base-lookup",
            _reference_summary(knowledge_base.get("retrievedReferences")),
            True,
            None,
            None,
        )

    code = observation.get("codeInterpreterInvocationOutput")
    if isinstance(code, dict):
        error = code.get("executionError")
        if isinstance(error, str) and error:
            return "code-interpreter", f"error: {error}", False, error, None
        if code.get("executionTimeout"):
            return (
                "code-interpreter",
                "error: execution timed out",
                False,
                "execution timed out",
                None,
            )
        return (
            "code-interpreter",
            summarize_text(code.get("executionOutput")),
            True,
            None,
            None,
        )

    collaborator = observation.get("agentCollaboratorInvocationOutput")
    if isinstance(collaborator, dict):
        output = collaborator.get("output") or {}
        text = output.get("text") if isinstance(output, dict) else None
        name = collaborator.get("agentCollaboratorName") or "collaborator"
        return (
            f"collaborator/{name}",
            summarize_text(text),
            True,
            None,
            None,
        )

    return "unknown", "ok", True, None, None


class AagateBedrockTracer:
    """Trace-stream state: pending calls, registration, background sends.

    ``sink`` is any object with ``register(name, model, version,
    capabilities)`` and ``send_telemetry_event(event)`` — a real
    :class:`aagate_sdk.AagateClient` satisfies it. Sends run on a
    background FIFO queue (registration first), so the stream
    consumer never blocks on a POST.
    """

    def __init__(
        self,
        base_url: str,
        agent_id: Optional[str] = None,
        agent_alias_id: Optional[str] = None,
        name: Optional[str] = None,
        model: str = "unknown",
        version: str = "unknown",
        capabilities: Optional[list[str]] = None,
        heartbeat_interval_seconds: float = 60.0,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.config_agent_id = agent_id
        self.config_agent_alias_id = agent_alias_id
        self.name = name
        self.model = model
        self.version = version
        self.capabilities = capabilities or ["bedrock-agents"]
        self.heartbeat_interval_seconds = heartbeat_interval_seconds
        self.on_error = on_error or (lambda message: logger.error(message))
        self.sender = BackgroundSender(on_error=self.on_error)
        self.pending: dict[str, ToolCallRecord] = {}
        self.agent_id: Optional[str] = None
        self.session_id: Optional[str] = None
        self._registered = False
        self._heartbeat_timer: Optional[threading.Timer] = None
        self._heartbeat_lock = threading.Lock()
        self._heartbeat_active = False
        self._call_counter = 0

    # -- lifecycle ------------------------------------------------------

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until all queued telemetry has been sent."""
        return self.sender.flush(timeout)

    def _register(self, trace_part: dict[str, Any]) -> None:
        """Register the agent on the first trace of a session.

        Bedrock agents have a stable server-side identity
        (agentId + alias); the AAGATE name is the configured ``name``,
        else ``bedrock-agent-<agentId>`` (see the agentName note in
        ``_register``'s body). The version comes from the trace when
        present.
        """
        if self._registered:
            return
        self._registered = True
        agent_id = trace_part.get("agentId") or self.config_agent_id or "unknown"
        agent_alias_id = trace_part.get("agentAliasId") or self.config_agent_alias_id
        # The AWS docs show an ``agentName`` field on TracePart, but
        # boto3 1.44.13's service model has no such member, so botocore
        # drops it when parsing the stream — live runs register under
        # ``bedrock-agent-<agentId>`` unless a friendlier ``name`` was
        # passed to the tracer. A hand-fed trace dict that does carry
        # agentName still uses it.
        name = (
            self.name
            or trace_part.get("agentName")
            or f"bedrock-agent-{agent_id}"
        )
        version = trace_part.get("agentVersion") or self.version
        session_id = trace_part.get("sessionId")
        if isinstance(session_id, str) and session_id:
            self.session_id = session_id

        def do_register() -> None:
            try:
                result = self.sink.register(
                    name,
                    self.model,
                    version,
                    self.capabilities,
                )
                self.agent_id = result["agent_id"]
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: registration failed: {exc}")

        self.sender.enqueue(do_register)
        self._start_heartbeat()
        self._send(
            lambda: (
                build_heartbeat_event(self.agent_id or "", "Run started.")
                if self.agent_id
                else None
            )
        )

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

    def _start_heartbeat(self) -> None:
        """Heartbeat every ``heartbeat_interval_seconds`` while the run
        is active. The timer is stopped by :meth:`finish`."""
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

    def finish(self) -> None:
        """End of stream: final heartbeat, stop the timer, flush sends."""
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
        except Exception as exc:  # noqa: BLE001 - telemetry must never raise
            self.on_error(f"AAGATE: finish failed: {exc}")
        finally:
            self.flush()

    # -- trace processing ------------------------------------------------

    def process_event(self, event: dict[str, Any]) -> None:
        """Process one stream event. Only ``trace`` events report
        telemetry; everything else is ignored. Never raises."""
        try:
            trace_part = event.get("trace")
            if not isinstance(trace_part, dict):
                return
            self.process_trace_part(trace_part)
        except Exception as exc:  # noqa: BLE001 - telemetry must never raise
            self.on_error(f"AAGATE: trace processing failed: {exc}")

    def process_trace_part(self, trace_part: dict[str, Any]) -> None:
        """Process one TracePart. Never raises."""
        try:
            self._register(trace_part)
            trace = trace_part.get("trace")
            if not isinstance(trace, dict):
                return
            orchestration = trace.get("orchestrationTrace")
            if isinstance(orchestration, dict):
                self._process_orchestration(orchestration)
                return
            failure = trace.get("failureTrace")
            if isinstance(failure, dict):
                self._process_failure(failure)
                return
            guardrail = trace.get("guardrailTrace")
            if isinstance(guardrail, dict):
                self._process_guardrail(guardrail)
                return
            # preProcessingTrace, postProcessingTrace,
            # routingClassifierTrace, customOrchestrationTrace: no tool
            # calls, nothing to report.
        except Exception as exc:  # noqa: BLE001 - telemetry must never raise
            self.on_error(f"AAGATE: trace processing failed: {exc}")

    def _next_call_id(self, tool: str, trace_id: Optional[str]) -> str:
        if isinstance(trace_id, str) and trace_id:
            return trace_id
        self._call_counter += 1
        return f"synthetic-{tool}-{self._call_counter}"

    def _lookup_record(
        self, tool: str, trace_id: Optional[str]
    ) -> tuple[Optional[ToolCallRecord], str]:
        """Pop the pending record for this observation.

        With a real ``traceId`` the lookup hits exactly. Without one
        there is nothing to match on — the observation carries no tool
        name — so it belongs to the most recently started call that is
        still open.
        """
        if isinstance(trace_id, str) and trace_id:
            return self.pending.pop(trace_id, None), trace_id
        if self.pending:
            call_id = next(reversed(list(self.pending)))
            return self.pending.pop(call_id), call_id
        return None, f"synthetic-{tool}-unknown"

    def _duration_ms(self, record: Optional[ToolCallRecord]) -> Optional[int]:
        if record is None:
            return None
        return max(0, int((time.monotonic() - record.started_at) * 1000))

    def _process_orchestration(self, orchestration: dict[str, Any]) -> None:
        invocation_input = orchestration.get("invocationInput")
        if isinstance(invocation_input, dict):
            self._process_invocation(invocation_input)
            return
        observation = orchestration.get("observation")
        if isinstance(observation, dict):
            self._process_observation(observation)
            return
        # rationale / modelInvocationInput / modelInvocationOutput: no
        # tool call, nothing to report.

    def _process_invocation(self, invocation_input: dict[str, Any]) -> None:
        tool, target, extra = describe_invocation(invocation_input)
        trace_id = invocation_input.get("traceId")
        call_id = self._next_call_id(tool, trace_id if isinstance(trace_id, str) else None)
        self.pending[call_id] = ToolCallRecord(
            tool=tool, target=target, started_at=time.monotonic(), call_id=call_id,
            extra=extra or None,
        )
        self._send(
            lambda: (
                build_tool_call_event(self.agent_id or "", tool, target, "started")
                if self.agent_id
                else None
            )
        )

    def _process_observation(self, observation: dict[str, Any]) -> None:
        # finalResponse / repromptResponse are the agent's answer, not a
        # tool call. An observation with none of the known output keys
        # is not a tool result either — ignore it rather than emitting
        # a decision for a call that never happened.
        if not any(
            key in observation
            for key in (
                "actionGroupInvocationOutput",
                "knowledgeBaseLookupOutput",
                "codeInterpreterInvocationOutput",
                "agentCollaboratorInvocationOutput",
            )
        ):
            return
        tool, result, success, error, _ = describe_observation(observation)
        trace_id = observation.get("traceId")
        record, call_id = self._lookup_record(
            tool, trace_id if isinstance(trace_id, str) else None
        )
        tool_name = record.tool if record else tool
        target = record.target if record else describe_tool_target(tool_name, None)
        extra = record.extra if record else None
        duration_ms = self._duration_ms(record)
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
                    extra=extra,
                )
                if self.agent_id
                else None
            )
        )

    def _process_failure(self, failure: dict[str, Any]) -> None:
        reason = failure.get("failureReason") or "step failed"
        trace_id = failure.get("traceId")
        record, call_id = self._lookup_record(
            "unknown", trace_id if isinstance(trace_id, str) else None
        )
        if record is not None:
            tool_name = record.tool
            target = record.target
            duration_ms = self._duration_ms(record)
            self._send(
                lambda: (
                    build_tool_decision_event(
                        self.agent_id or "",
                        function_call_id=call_id,
                        tool=tool_name,
                        target=target,
                        result=f"error: {reason}",
                        success=False,
                        error=str(reason),
                        duration_ms=duration_ms,
                    )
                    if self.agent_id
                    else None
                )
            )
            return
        self._send(
            lambda: (
                build_report_event(
                    self.agent_id or "", "anomaly", "High",
                    f"Bedrock agent step failed: {reason}.",
                )
                if self.agent_id
                else None
            )
        )

    def _process_guardrail(self, guardrail: dict[str, Any]) -> None:
        # The service model enum is INTERVENED | NONE (the user-guide
        # page writes GUARDRAIL_INTERVENED, but boto3 1.44.13's model
        # says INTERVENED — the model is authoritative).
        if guardrail.get("action") != "INTERVENED":
            return
        self._send(
            lambda: (
                build_report_event(
                    self.agent_id or "", "policy-violation", "High",
                    "Bedrock guardrail intervened on the agent run.",
                )
                if self.agent_id
                else None
            )
        )

    # -- stream wrapping ---------------------------------------------------

    def wrap_completion(
        self, completion: Iterator[dict[str, Any]]
    ) -> Iterator[dict[str, Any]]:
        """Yield every stream event unchanged, reporting trace events
        as a side effect. Telemetry failures never raise; a stream
        error still propagates to the caller. The final heartbeat is
        sent when the stream ends (exhaustion, close, or error)."""
        try:
            for event in completion:
                if isinstance(event, dict):
                    self.process_event(event)
                yield event
        finally:
            self.finish()


def run_bedrock_with_aagate(
    client: Any,
    agent_id: str,
    agent_alias_id: str,
    session_id: str,
    input_text: str,
    base_url: str,
    *,
    session_state: Optional[dict[str, Any]] = None,
    streaming_configurations: Optional[dict[str, Any]] = None,
    tracer: Optional[AagateBedrockTracer] = None,
    sink: Any = None,
    on_error: Optional[Callable[[str], None]] = None,
    **tracer_options: Any,
) -> Iterator[dict[str, Any]]:
    """Invoke a Bedrock agent with AAGATE telemetry, yielding the raw
    response stream events unchanged.

    ``client`` is a ``boto3`` ``bedrock-agent-runtime`` client (or any
    object with ``invoke_agent``). The call always passes
    ``enableTrace=True`` — without it the trace is not in the stream
    at all. Collect the answer from ``chunk`` events exactly as with
    a bare ``invoke_agent`` call; ``trace`` events are consumed by
    the tracer as they arrive. Pass your own ``tracer`` to inspect
    ``tracer.agent_id`` / ``tracer.pending`` after the run, or to
    reuse one tracer across turns of a session.
    """
    tracer = tracer or AagateBedrockTracer(
        base_url,
        agent_id=agent_id,
        agent_alias_id=agent_alias_id,
        sink=sink,
        on_error=on_error,
        **tracer_options,
    )
    kwargs: dict[str, Any] = {
        "agentId": agent_id,
        "agentAliasId": agent_alias_id,
        "sessionId": session_id,
        "inputText": input_text,
        "enableTrace": True,
    }
    if session_state is not None:
        kwargs["sessionState"] = session_state
    if streaming_configurations is not None:
        kwargs["streamingConfigurations"] = streaming_configurations
    # A plain function (not a generator): invoke_agent runs now, so a
    # client error propagates from this call, and the returned iterator
    # only drives the already-open stream.
    response = client.invoke_agent(**kwargs)
    completion = response.get("completion") if isinstance(response, dict) else None
    if completion is None:
        tracer.finish()
        return iter(())
    return tracer.wrap_completion(completion)
