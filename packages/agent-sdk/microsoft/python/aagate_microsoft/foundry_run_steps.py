"""AAGATE poller for Azure AI Agent Service (Foundry) run steps (Python).

Maps a Foundry agent run onto AAGATE telemetry by polling the
run-steps endpoint and reporting each tool call in the steps:

    first sight of a tool call in a step -> tool.invocation, keyed by
                                           the tool call id
    step reaches a terminal status       -> tool.decision, joined to
                                           the invocation by that id
    run reaches a terminal status        -> final "Run finished."
                                           agent.heartbeat

The poller talks to the documented REST endpoint, not the streaming
SSE feed:

    GET {endpoint}/threads/{thread_id}/runs/{run_id}/steps?api-version=v1

where ``endpoint`` is the Foundry project endpoint
(``https://<ai-services>.services.ai.azure.com/api/projects/<project>``).
The response is ``{"object": "list", "data": [step, ...]}``; each step
carries ``id``, ``type`` (``"tool_calls"`` / ``"message_creation"`` /
``"activities"``), ``status`` (``in_progress`` / ``completed`` /
``failed`` / ``cancelled`` / ``expired``) and, for ``tool_calls``
steps, ``step_details.tool_calls`` — a list whose items are one of:

* ``{"id", "type": "function", "function": {"name", "arguments"}}`` —
  note: the function result is NOT in the step payload in this SDK
  version (``RunStepFunctionToolCallDetails`` carries only ``name``
  and ``arguments``), so a function decision's ``result`` is ``"ok"``
  unless the step failed. Azure-function calls DO carry an output
  (``{"id", "type": "azure_function", "azure_function": {"name",
  "arguments", "output"}}``).
* ``{"id", "type": "code_interpreter", "code_interpreter": {"input",
  "outputs": [...]}}``
* ``{"id", "type": "file_search", "file_search": {"results": [...]}}``
* ``{"id", "type": "bing_grounding", "bing_grounding": {...}}``
* ``{"id", "type": "mcp", "name", "arguments", "output",
  "server_label"}``
* Azure function, Azure AI Search, SharePoint, Fabric, OpenAPI,
  Deep Research, browser automation and computer-use calls, all with
  the same ``{"id", "type", ...}`` envelope — an unknown ``type`` is
  reported under its own type name rather than dropped.

Step and tool-call shapes are pinned to ``azure-ai-agents==1.2.0b6``
(verified 2026-11-28: recorded run-step JSON parses through the
installed ``RunStep`` model, and the ``RunStepType`` /
``RunStepStatus`` enums match the values above). The poller itself
does NOT require that package: it works on raw dicts over plain
``urllib``, so the pure parsing functions and the poller are tested
without any Azure SDK installed.

Why REST polling and not the streaming feed: a run created with
``stream=true`` returns SSE run events, but the exact SSE tool-call
event names for the Foundry Agents API were NOT verifiable without a
live account, so this adapter does not guess them. Polling is
post-hoc (a tool call is reported when its step is first seen, which
can be seconds after the call), and the poller says so wherever it
matters. The JS SDK's ``listRunSteps`` is also avoided: it has a
reported bug raising ``Unknown run step type: tool_calls`` on runs
that use Azure functions, and the 1.x ``AgentsClient`` no longer
exposes ``runs`` / ``run_steps`` at all.

``azure-ai-projects`` / ``azure-identity`` are optional dependencies,
never forced installs: they are lazy-imported only inside
:func:`create_rest_fetcher`'s token helper, and only when the caller
asks for a ``DefaultAzureCredential`` token. The caller may instead
supply any ``get_token()`` callable (for example one returning a token
from a managed identity, or a project token from the environment).
NOTE (UNVERIFIED): the Entra token scope for the Foundry Agents data
plane has not been confirmed against a live project — the quickstart
uses ``https://ai.azure.com/.default`` as its starting point; if the
service rejects it, the scope is the first thing to check.

The poller is notify-only: telemetry sends run on a background thread
(see :mod:`aagate_microsoft._common`), failures are logged, and a
poll never raises into the caller's run loop. Polling is idempotent:
a tool call id seen in an earlier poll is never reported twice, and
a step that is still ``in_progress`` yields an invocation now and its
decision on a later poll.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from aagate_sdk import AagateClient, build_heartbeat_event, build_tool_call_event

from aagate_microsoft._common import (
    BackgroundSender,
    build_tool_decision_event,
    describe_tool_target,
    summarize_text,
    truncate,
)

logger = logging.getLogger("aagate.microsoft.foundry")

# Pinned SDK version. Step/tool-call shapes are verified against
# exactly this release (verified 2026-11-28).
AZURE_AI_AGENTS_VERSION = "1.2.0b6"

# Step statuses that end a step (and therefore produce a decision).
TERMINAL_STEP_STATUSES = ("completed", "failed", "cancelled", "expired")

# Run statuses that end a run.
TERMINAL_RUN_STATUSES = ("completed", "failed", "cancelled", "expired")

__all__ = [
    "AZURE_AI_AGENTS_VERSION",
    "TERMINAL_RUN_STATUSES",
    "TERMINAL_STEP_STATUSES",
    "AagateFoundryPoller",
    "create_rest_fetcher",
    "describe_step_tool_call",
    "parse_run_steps_response",
]


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def parse_run_steps_response(payload: Any) -> list[dict[str, Any]]:
    """Pure: the ``data`` list of a list-run-steps response.

    Accepts the full ``{"object": "list", "data": [...]}`` response or
    a bare list of steps. Anything else yields ``[]``.
    """
    if isinstance(payload, list):
        return [step for step in payload if isinstance(step, dict)]
    data = _as_list(_as_dict(payload).get("data"))
    return [step for step in data if isinstance(step, dict)]


def _parse_json_arguments(arguments: Any) -> dict[str, Any]:
    if isinstance(arguments, dict):
        return arguments
    if isinstance(arguments, str) and arguments.strip():
        try:
            parsed = json.loads(arguments)
            return parsed if isinstance(parsed, dict) else {}
        except ValueError:
            return {}
    return {}


def describe_step_tool_call(
    tool_call: dict[str, Any],
) -> tuple[str, str, str, Optional[str]]:
    """Pure: ``(tool, target, result, error)`` for one step tool call.

    ``result`` is the call output when present (empty while the call
    is still running); ``error`` is set only when the step itself
    failed — the caller supplies the step status for that, so this
    function returns ``None`` for error and the poller fills it in.
    Unknown tool types are reported under their own type name.
    """
    call_type = str(tool_call.get("type") or "unknown")
    if call_type == "function":
        function = _as_dict(tool_call.get("function"))
        name = str(function.get("name") or "unknown")
        args = _parse_json_arguments(function.get("arguments"))
        return (
            name,
            describe_tool_target(name, args),
            summarize_text(function.get("output")),
            None,
        )
    if call_type == "mcp":
        name = str(tool_call.get("name") or "unknown")
        server = str(tool_call.get("server_label") or "").strip()
        tool = f"mcp.{server}.{name}" if server else f"mcp.{name}"
        args = _parse_json_arguments(tool_call.get("arguments"))
        return (
            tool,
            describe_tool_target(tool, args),
            summarize_text(tool_call.get("output")),
            None,
        )
    if call_type == "azure_function":
        details = _as_dict(tool_call.get("azure_function"))
        name = str(details.get("name") or "unknown")
        args = _parse_json_arguments(details.get("arguments"))
        return (
            f"azure_function.{name}",
            describe_tool_target(name, args),
            summarize_text(details.get("output")),
            None,
        )
    if call_type == "code_interpreter":
        details = _as_dict(tool_call.get("code_interpreter"))
        code = details.get("input")
        target = truncate(str(code), 120) if isinstance(code, str) and code else "code_interpreter"
        outputs = _as_list(details.get("outputs"))
        logs = " ".join(
            str(_as_dict(output).get("logs") or "")
            for output in outputs
            if _as_dict(output).get("type") == "logs"
        )
        return ("code_interpreter", target, summarize_text(logs or outputs), None)
    if call_type == "file_search":
        details = _as_dict(tool_call.get("file_search"))
        results = _as_list(details.get("results"))
        first = _as_dict(results[0]) if results else {}
        file_name = first.get("file_name")
        target = str(file_name) if isinstance(file_name, str) and file_name else "file_search"
        return ("file_search", target, summarize_text(f"{len(results)} result(s)"), None)
    if call_type == "bing_grounding":
        details = _as_dict(tool_call.get("bing_grounding"))
        request_url = details.get("requesturl") or details.get("request_url")
        target = str(request_url) if isinstance(request_url, str) else "bing_grounding"
        return ("bing_grounding", target, summarize_text(details.get("response") or details), None)
    # Azure function, Azure AI Search, SharePoint, Fabric, OpenAPI,
    # Deep Research, browser automation, computer-use, and anything
    # else: report under the type name with whatever identifying
    # fields the envelope carries.
    name = str(tool_call.get("name") or call_type)
    tool = name if name == call_type else f"{call_type}.{name}"
    return (tool, describe_tool_target(tool, tool_call), summarize_text(tool_call.get("output")), None)


@dataclass
class _CallRecord:
    tool: str
    target: str
    step_id: str
    started_at: float
    decided: bool = False
    invocation_sent: bool = False


@dataclass
class RestFetcher:
    """A ``urllib`` fetcher for the Foundry Agents REST endpoints.

    ``get_token`` supplies a fresh bearer token per request. Use
    :func:`create_rest_fetcher` to build one from a project endpoint.
    """

    endpoint: str
    get_token: Callable[[], str]
    api_version: str = "v1"
    timeout_seconds: float = 30.0

    def _get_json(self, path: str) -> dict[str, Any]:
        url = f"{self.endpoint.rstrip('/')}{path}?api-version={self.api_version}"
        request = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {self.get_token()}",
                "Content-Type": "application/json",
            },
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raise RuntimeError(
                f"Foundry request failed with {exc.code}: {exc.read().decode('utf-8', 'replace')[:500]}"
            ) from exc

    def list_steps(self, thread_id: str, run_id: str) -> list[dict[str, Any]]:
        """GET .../threads/{thread_id}/runs/{run_id}/steps."""
        payload = self._get_json(f"/threads/{thread_id}/runs/{run_id}/steps")
        return parse_run_steps_response(payload)

    def get_run(self, thread_id: str, run_id: str) -> dict[str, Any]:
        """GET .../threads/{thread_id}/runs/{run_id}."""
        return _as_dict(self._get_json(f"/threads/{thread_id}/runs/{run_id}"))


def create_rest_fetcher(
    endpoint: str,
    get_token: Optional[Callable[[], str]] = None,
    api_version: str = "v1",
    timeout_seconds: float = 30.0,
) -> RestFetcher:
    """Build a :class:`RestFetcher` for a Foundry project endpoint.

    With no ``get_token``, a ``DefaultAzureCredential`` token is used
    (``azure-identity`` lazy-imported here). NOTE (UNVERIFIED): the
    token scope ``https://ai.azure.com/.default`` has not been
    confirmed against a live project — see the module docstring.
    """
    if get_token is None:
        def _default_token() -> str:
            from azure.identity import DefaultAzureCredential

            credential = DefaultAzureCredential()
            return credential.get_token("https://ai.azure.com/.default").token

        get_token = _default_token
    return RestFetcher(
        endpoint=endpoint,
        get_token=get_token,
        api_version=api_version,
        timeout_seconds=timeout_seconds,
    )


class AagateFoundryPoller:
    """Poll Foundry run steps into AAGATE telemetry.

    ``steps_fetcher`` is any callable ``(thread_id, run_id) ->
    list[step dicts]`` — a :class:`RestFetcher`'s ``list_steps`` bound
    method, or a fake in tests. ``run_fetcher`` is optional and only
    used by :meth:`poll_until_terminal` to read the run status; it is
    a callable ``(thread_id, run_id) -> run dict``.
    """

    def __init__(
        self,
        base_url: str,
        steps_fetcher: Callable[[str, str], list[dict[str, Any]]],
        run_fetcher: Optional[Callable[[str, str], dict[str, Any]]] = None,
        name: str = "Foundry Agent",
        model: Optional[str] = None,
        version: str = f"azure-ai-agents-{AZURE_AI_AGENTS_VERSION}",
        capabilities: Optional[list[str]] = None,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.steps_fetcher = steps_fetcher
        self.run_fetcher = run_fetcher
        self.name = name
        self.model = model
        self.version = version
        self.capabilities = capabilities or ["azure-ai-agent-service"]
        self.on_error = on_error or (lambda message: logger.error(message))
        self.sender = BackgroundSender(on_error=self.on_error)
        self.agent_id: Optional[str] = None
        self._registered = False
        self._seen: dict[str, _CallRecord] = {}
        self._lock = threading.Lock()

    # -- registration ------------------------------------------------------

    def _ensure_registered(self, agent_name: Optional[str], agent_id: Optional[str]) -> None:
        with self._lock:
            if self._registered:
                return
            self._registered = True
            # The agent's server-side id is the stable identity when
            # the steps carry it; the registration name falls back to
            # the configured name.
            self._register_name = agent_name or agent_id or self.name
        # FIFO order: the register task runs before the heartbeat task.
        self.sender.enqueue(self._register)
        self.sender.enqueue(self._send_heartbeat_event("Run started."))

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

    def _register(self) -> None:
        try:
            result = self.sink.register(
                self._register_name,
                self.model or "unknown",
                self.version,
                self.capabilities,
            )
            self.agent_id = result["agent_id"]
        except Exception as exc:  # noqa: BLE001 - telemetry must never raise
            self.on_error(f"AAGATE: registration failed: {exc}")

    def _send(self, build_event: Callable[[], Optional[dict[str, Any]]]) -> None:
        def _task() -> None:
            if not self.agent_id:
                return
            try:
                event = build_event()
                if event is not None:
                    self.sink.send_telemetry_event(event)
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: telemetry send failed: {exc}")

        self.sender.enqueue(_task)

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until all queued telemetry sends have run."""
        return self.sender.flush(timeout)

    # -- polling -----------------------------------------------------------

    def poll_run(self, thread_id: str, run_id: str) -> dict[str, Any]:
        """Fetch one run's steps and report any new tool activity.

        Returns ``{"new_invocations": int, "new_decisions": int,
        "in_progress_steps": int}``. Never raises: a fetch failure is
        logged and yields zero counts.
        """
        try:
            steps = self.steps_fetcher(thread_id, run_id)
        except Exception as exc:  # noqa: BLE001 - a poll must never raise
            self.on_error(f"AAGATE: run-steps fetch failed: {exc}")
            return {"new_invocations": 0, "new_decisions": 0, "in_progress_steps": 0}
        new_invocations = 0
        new_decisions = 0
        in_progress_steps = 0
        for step in steps:
            if not isinstance(step, dict):
                continue
            step_id = str(step.get("id") or "")
            step_type = str(step.get("type") or "")
            status = str(step.get("status") or "")
            if status == "in_progress":
                in_progress_steps += 1
            if step_type != "tool_calls":
                continue
            agent_id = step.get("agent_id") or step.get("assistant_id")
            self._ensure_registered(
                str(agent_id) if isinstance(agent_id, str) else None, None
            )
            details = _as_dict(step.get("step_details"))
            for tool_call in _as_list(details.get("tool_calls")):
                if not isinstance(tool_call, dict):
                    continue
                call_id = str(tool_call.get("id") or "")
                if not call_id:
                    continue
                tool, target, result, _ = describe_step_tool_call(tool_call)
                with self._lock:
                    record = self._seen.get(call_id)
                    if record is None:
                        record = _CallRecord(
                            tool=tool,
                            target=target,
                            step_id=step_id,
                            started_at=time.monotonic(),
                        )
                        self._seen[call_id] = record
                if not record.invocation_sent:
                    record.invocation_sent = True
                    new_invocations += 1
                    self._send(
                        lambda tool=tool, target=target, call_id=call_id: (
                            _invocation_event(self.agent_id or "", tool, target, call_id)
                            if self.agent_id
                            else None
                        )
                    )
                if status in TERMINAL_STEP_STATUSES and not record.decided:
                    record.decided = True
                    new_decisions += 1
                    success = status == "completed"
                    last_error = _as_dict(step.get("last_error"))
                    error_text = (
                        str(last_error.get("message") or "")
                        if not success and last_error
                        else None
                    )
                    if not success and not error_text:
                        error_text = f"step {status}"
                    duration_ms = _step_duration_ms(step)
                    self._send(
                        lambda tool=tool, target=target, result=result, success=success, error_text=error_text, call_id=call_id, duration_ms=duration_ms, step_id=step_id, status=status: (
                            build_tool_decision_event(
                                self.agent_id or "",
                                function_call_id=call_id,
                                tool=tool,
                                target=target,
                                result=(
                                    result
                                    if success
                                    else f"error: {error_text or result}"
                                ),
                                success=success,
                                error=error_text,
                                duration_ms=duration_ms,
                                extra={"run_step_id": step_id, "run_step_status": status},
                            )
                            if self.agent_id
                            else None
                        )
                    )
        return {
            "new_invocations": new_invocations,
            "new_decisions": new_decisions,
            "in_progress_steps": in_progress_steps,
        }

    def poll_until_terminal(
        self,
        thread_id: str,
        run_id: str,
        interval_seconds: float = 5.0,
        timeout_seconds: float = 600.0,
        heartbeat_interval_seconds: float = 60.0,
    ) -> str:
        """Poll until the run reaches a terminal status.

        Returns the terminal run status (``"completed"`` / ``"failed"``
        / ``"cancelled"`` / ``"expired"``), or ``"timeout"``. Sends a
        "Run active." heartbeat every ``heartbeat_interval_seconds``
        while polling, then a final "Run finished." heartbeat. Requires
        ``run_fetcher``; without one, polls once and returns
        ``"unknown"``.
        """
        deadline = time.monotonic() + timeout_seconds
        last_heartbeat = 0.0
        status = "unknown"
        if self.run_fetcher is None:
            self.poll_run(thread_id, run_id)
            self.flush()
            return status
        while True:
            self.poll_run(thread_id, run_id)
            now = time.monotonic()
            if self.agent_id and now - last_heartbeat >= heartbeat_interval_seconds:
                last_heartbeat = now
                self._send(
                    lambda: build_heartbeat_event(self.agent_id or "", "Run active.")
                )
            try:
                run = self.run_fetcher(thread_id, run_id)
            except Exception as exc:  # noqa: BLE001 - a poll must never raise
                self.on_error(f"AAGATE: run fetch failed: {exc}")
                run = {}
            status = str(_as_dict(run).get("status") or "")
            if status in TERMINAL_RUN_STATUSES:
                break
            if time.monotonic() >= deadline:
                status = "timeout"
                break
            time.sleep(min(interval_seconds, max(0.0, deadline - time.monotonic())))
        self._send(lambda: build_heartbeat_event(self.agent_id or "", "Run finished."))
        self.flush()
        return status


def _invocation_event(agent_id: str, tool: str, target: str, call_id: str) -> dict[str, Any]:
    """A ``tool.invocation`` event carrying the join key, so the
    decision can be matched to it."""
    event = build_tool_call_event(agent_id, tool, target, "started")
    event["payload"]["function_call_id"] = call_id
    return event


def _step_duration_ms(step: dict[str, Any]) -> Optional[int]:
    created = step.get("created_at")
    finished = step.get("completed_at") or step.get("failed_at") or step.get("cancelled_at")
    if isinstance(created, (int, float)) and isinstance(finished, (int, float)):
        return max(0, int((finished - created) * 1000))
    return None
