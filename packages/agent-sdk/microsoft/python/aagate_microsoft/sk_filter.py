"""AAGATE filter for Microsoft Semantic Kernel and Agent Framework (Python).

One filter covers both code-agent surfaces, because both wrap a
function call as ``filter(context, next)``:

    SK filter call start -> tool.invocation, keyed by a synthetic
                           call id (Semantic Kernel has no per-call id)
    SK filter call end   -> tool.decision, joined to the invocation
                           by that call id; a raised tool error is a
                           failed decision, and the exception still
                           propagates to the caller
    Agent Framework ``@function_middleware`` -> the same two events,
                           via the same state object

Filter signatures are pinned to ``semantic-kernel==1.47.0`` and
``agent-framework-core==1.26.0`` (verified 2026-11-28 against the installed
packages):

* SK: ``kernel.add_filter(FilterTypes.FUNCTION_INVOCATION, filter_fn)``
  where ``filter_fn(context, next)`` is async; the context carries
  ``function`` (``.plugin_name`` / ``.name``), ``arguments``
  (``KernelArguments``, dict-like), ``result`` (``FunctionResult`` or
  ``None``) and ``is_streaming``. There is no exception field — a
  raised tool error propagates out of ``await next(context)``, so the
  filter catches it to record the failed decision and re-raises it.
* Agent Framework: ``@function_middleware`` decorates
  ``middleware(context, next)``; the context carries ``function`` (a
  ``FunctionTool`` with ``.name``), ``arguments`` (a ``Mapping`` or a
  pydantic ``BaseModel``) and ``result``. The middleware is passed as
  ``middleware=[...]`` to ``Agent``. (``ChatAgent`` from the 1.0 docs
  no longer exists in 1.26.0 — the agent class is ``Agent``.) One
  difference from SK: the framework invokes ``next`` with NO
  arguments (``await next()``), and the result lands on
  ``context.result``.

Neither package is a forced install: both are lazy-imported only
inside the factory helpers, and the pure mapping functions plus
:class:`AagateFilterState` work — and are tested — without either
installed.

The filter is notify-only: telemetry sends run on a background thread
(see :mod:`aagate_microsoft._common`), failures are logged, and a
filter never raises except to re-raise the tool's own exception. A
failed telemetry POST cannot fail a tool call, and the filter never
short-circuits or rewrites a call — it always awaits ``next``.

Registration happens once, on the first invocation: the agent is
registered by name+model (code agents have no stable server-side id).
A heartbeat is sent every ``heartbeat_interval_seconds`` while a run
is active (first invocation starts it; call :meth:`finish_run` when
the turn ends, or let it stop itself after ``heartbeat_idle_seconds``
without an invocation). ``finish_run`` sends a final "Run finished."
heartbeat.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Callable, Optional

from aagate_sdk import AagateClient, build_heartbeat_event, build_tool_call_event

from aagate_microsoft._common import (
    BackgroundSender,
    build_tool_decision_event,
    describe_tool_target,
    summarize_text,
)

logger = logging.getLogger("aagate.microsoft.sk")

# Pinned versions. Filter/middleware signatures differ across releases;
# this adapter is written and tested against exactly these releases
# (verified 2026-11-28).
SK_VERSION = "1.47.0"
AGENT_FRAMEWORK_VERSION = "1.26.0"

__all__ = [
    "AGENT_FRAMEWORK_VERSION",
    "SK_VERSION",
    "AagateFilterState",
    "create_aagate_function_middleware",
    "create_aagate_sk_filter",
]


def _tool_name(plugin_name: Any, function_name: Any) -> str:
    """``plugin.function`` when a plugin name is present, else the bare name."""
    name = str(function_name or "unknown")
    plugin = str(plugin_name or "").strip()
    return f"{plugin}.{name}" if plugin else name


def _arguments_as_dict(arguments: Any) -> dict[str, Any]:
    """Tool arguments as a plain dict, from a Mapping, a pydantic model,
    a KernelArguments, or anything dict-like."""
    if arguments is None:
        return {}
    if isinstance(arguments, dict):
        return dict(arguments)
    dump = getattr(arguments, "model_dump", None)
    if callable(dump):
        try:
            dumped = dump()
            if isinstance(dumped, dict):
                return dumped
        except Exception:  # noqa: BLE001 - fall through to the mapping path
            pass
    try:
        return dict(arguments)
    except (TypeError, ValueError):
        return {}


def _result_text(result: Any) -> str:
    """Short result string for a ``tool.decision`` event."""
    if result is None:
        return "ok"
    value = getattr(result, "value", result)
    return summarize_text(value)


class AagateFilterState:
    """Filter state: pending calls, registration, and background sends.

    ``sink`` is any object with ``register(name, model, version,
    capabilities)`` and ``send_telemetry_event(event)`` — a real
    :class:`aagate_sdk.AagateClient` satisfies it. Sends run on a
    background thread so the agent run never blocks on a POST.
    """

    def __init__(
        self,
        base_url: str,
        name: str = "SK Agent",
        model: Optional[str] = None,
        version: Optional[str] = None,
        capabilities: Optional[list[str]] = None,
        heartbeat_interval_seconds: float = 60.0,
        heartbeat_idle_seconds: float = 300.0,
        sink: Any = None,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.sink = sink if sink is not None else AagateClient(base_url)
        self.name = name
        self.model = model
        self.version = version or f"semantic-kernel-{SK_VERSION}"
        self.capabilities = capabilities or ["semantic-kernel"]
        self.heartbeat_interval_seconds = heartbeat_interval_seconds
        self.heartbeat_idle_seconds = heartbeat_idle_seconds
        self.on_error = on_error or (lambda message: logger.error(message))
        self.sender = BackgroundSender(on_error=self.on_error)
        self.agent_id: Optional[str] = None
        self._registered = False
        self._lock = threading.Lock()
        self._call_counter = 0
        self._heartbeat_thread: Optional[threading.Thread] = None
        self._heartbeat_stop: Optional[threading.Event] = None
        self._last_invocation_at = 0.0

    # -- registration / heartbeat ----------------------------------------

    def _ensure_registered(self) -> None:
        """Enqueue registration once, on the first invocation."""
        with self._lock:
            if self._registered:
                return
            self._registered = True
            self._last_invocation_at = time.monotonic()
            self._start_heartbeat_locked()
        self.sender.enqueue(self._register)
        self.sender.enqueue(self._send_heartbeat_event("Run started."))

    def _register(self) -> None:
        try:
            result = self.sink.register(
                self.name,
                self.model or "unknown",
                self.version,
                self.capabilities,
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

    def _start_heartbeat_locked(self) -> None:
        if self._heartbeat_thread is not None and self._heartbeat_thread.is_alive():
            return
        stop = threading.Event()
        self._heartbeat_stop = stop
        interval = self.heartbeat_interval_seconds
        idle = self.heartbeat_idle_seconds

        def _loop() -> None:
            while not stop.wait(interval):
                if idle > 0 and time.monotonic() - self._last_invocation_at > idle:
                    return
                self.sender.enqueue(self._send_heartbeat_event("Run active."))

        thread = threading.Thread(target=_loop, daemon=True)
        self._heartbeat_thread = thread
        thread.start()

    def finish_run(self) -> None:
        """Stop the heartbeat and send a final "Run finished." heartbeat."""
        if self._heartbeat_stop is not None:
            self._heartbeat_stop.set()
            self._heartbeat_stop = None
        self.sender.enqueue(self._send_heartbeat_event("Run finished."))

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until all queued telemetry sends have run."""
        return self.sender.flush(timeout)

    # -- one tool call ----------------------------------------------------

    def _next_call_id(self) -> str:
        with self._lock:
            self._call_counter += 1
            return f"sk-call-{self._call_counter}"

    def begin_call(self, tool: str, args: dict[str, Any]) -> tuple[str, str, float]:
        """Record a call start and emit ``tool.invocation``.

        Returns ``(call_id, target, started_at)`` for :meth:`end_call`.
        """
        self._ensure_registered()
        with self._lock:
            self._last_invocation_at = time.monotonic()
        call_id = self._next_call_id()
        target = describe_tool_target(tool, args)
        started_at = time.monotonic()

        def _task() -> None:
            if not self.agent_id:
                return
            try:
                event = build_tool_call_event(self.agent_id, tool, target, "started")
                # The join key belongs on the invocation too, so the
                # decision can be matched to it.
                event["payload"]["function_call_id"] = call_id
                self.sink.send_telemetry_event(event)
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: tool invocation send failed: {exc}")

        self.sender.enqueue(_task)
        return call_id, target, started_at

    def end_call(
        self,
        call_id: str,
        tool: str,
        target: str,
        started_at: float,
        result: Any,
        error: Optional[BaseException] = None,
    ) -> None:
        """Emit ``tool.decision`` for a finished (or failed) call."""
        duration_ms = max(0, int((time.monotonic() - started_at) * 1000))
        error_text = str(error) if error is not None else None
        result_text = f"error: {error_text}" if error_text else _result_text(result)

        def _task() -> None:
            if not self.agent_id:
                return
            try:
                self.sink.send_telemetry_event(
                    build_tool_decision_event(
                        self.agent_id,
                        function_call_id=call_id,
                        tool=tool,
                        target=target,
                        result=result_text,
                        success=error is None,
                        error=error_text,
                        duration_ms=duration_ms,
                    )
                )
            except Exception as exc:  # noqa: BLE001 - telemetry must never raise
                self.on_error(f"AAGATE: tool decision send failed: {exc}")

        self.sender.enqueue(_task)

    # -- Semantic Kernel filter -------------------------------------------

    async def sk_filter(self, context: Any, next: Any) -> None:
        """A Semantic Kernel function-invocation filter.

        Register with ``kernel.add_filter(FilterTypes.FUNCTION_INVOCATION,
        filter_fn)``. Always awaits ``next``; a tool error is recorded
        as a failed decision and then re-raised.
        """
        function = getattr(context, "function", None)
        tool = _tool_name(
            getattr(function, "plugin_name", None), getattr(function, "name", None)
        )
        args = _arguments_as_dict(getattr(context, "arguments", None))
        call_id, target, started_at = self.begin_call(tool, args)
        error: Optional[BaseException] = None
        try:
            await next(context)
        except BaseException as exc:  # noqa: BLE001 - record, then re-raise
            error = exc
            raise
        finally:
            self.end_call(
                call_id,
                tool,
                target,
                started_at,
                getattr(context, "result", None),
                error,
            )

    # -- Agent Framework function middleware -------------------------------

    async def agent_framework_middleware(self, context: Any, next: Any) -> None:
        """An Agent Framework function middleware.

        Same shape as :meth:`sk_filter`, for ``Agent(..., middleware=
        [middleware_fn])``. ``context.arguments`` may be a Mapping or a
        pydantic model; both are normalized by
        :func:`_arguments_as_dict`. One difference from Semantic
        Kernel: the framework calls ``next`` with NO arguments
        (``await next()``), and the result lands on ``context.result``
        — verified against ``agent-framework-core==1.26.0``.
        """
        function = getattr(context, "function", None)
        tool = str(getattr(function, "name", None) or "unknown")
        args = _arguments_as_dict(getattr(context, "arguments", None))
        call_id, target, started_at = self.begin_call(tool, args)
        error: Optional[BaseException] = None
        try:
            await next()
        except BaseException as exc:  # noqa: BLE001 - record, then re-raise
            error = exc
            raise
        finally:
            self.end_call(
                call_id,
                tool,
                target,
                started_at,
                getattr(context, "result", None),
                error,
            )


def _make_state(
    base_url: str,
    name: str,
    model: Optional[str],
    version: Optional[str],
    capabilities: Optional[list[str]],
    heartbeat_interval_seconds: float,
    heartbeat_idle_seconds: float,
    sink: Any,
    on_error: Optional[Callable[[str], None]],
) -> AagateFilterState:
    return AagateFilterState(
        base_url,
        name=name,
        model=model,
        version=version,
        capabilities=capabilities,
        heartbeat_interval_seconds=heartbeat_interval_seconds,
        heartbeat_idle_seconds=heartbeat_idle_seconds,
        sink=sink,
        on_error=on_error,
    )


def create_aagate_sk_filter(
    base_url: str,
    name: str = "SK Agent",
    model: Optional[str] = None,
    version: Optional[str] = None,
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    heartbeat_idle_seconds: float = 300.0,
    sink: Any = None,
    on_error: Optional[Callable[[str], None]] = None,
) -> tuple[Callable[..., Any], AagateFilterState]:
    """Build the Semantic Kernel filter for AAGATE.

    Returns ``(filter_fn, state)``; register the filter with::

        kernel.add_filter(FilterTypes.FUNCTION_INVOCATION, filter_fn)

    (``FilterTypes`` is imported from ``semantic_kernel.filters`` by
    the caller — importing this module never requires
    ``semantic-kernel`` to be installed.) Call ``state.finish_run()``
    when the turn ends, and ``state.flush()`` on shutdown.
    """
    state = _make_state(
        base_url,
        name,
        model,
        version,
        capabilities,
        heartbeat_interval_seconds,
        heartbeat_idle_seconds,
        sink,
        on_error,
    )
    return state.sk_filter, state


def create_aagate_function_middleware(
    base_url: str,
    name: str = "Agent Framework Agent",
    model: Optional[str] = None,
    version: Optional[str] = None,
    capabilities: Optional[list[str]] = None,
    heartbeat_interval_seconds: float = 60.0,
    heartbeat_idle_seconds: float = 300.0,
    sink: Any = None,
    on_error: Optional[Callable[[str], None]] = None,
) -> tuple[Callable[..., Any], AagateFilterState]:
    """Build the Agent Framework function middleware for AAGATE.

    Returns ``(middleware_fn, state)``; pass the middleware as::

        Agent(client=client, tools=[...], middleware=[middleware_fn])

    ``agent-framework`` is lazy-imported here so importing this module
    never requires it to be installed. The returned function is
    decorated with ``@function_middleware`` (pinned to
    ``agent-framework-core==1.26.0``).
    """
    try:
        from agent_framework import function_middleware
    except ImportError as exc:  # pragma: no cover - import-time guard
        raise ImportError(
            "agent-framework is not installed: pip install agent-framework-core==1.26.0"
        ) from exc
    state = _make_state(
        base_url,
        name,
        model,
        version or f"agent-framework-{AGENT_FRAMEWORK_VERSION}",
        capabilities or ["agent-framework"],
        heartbeat_interval_seconds,
        heartbeat_idle_seconds,
        sink,
        on_error,
    )
    # The decorator sets attributes on the function, so it cannot
    # decorate the bound method directly — wrap it in a closure.
    async def _middleware(context: Any, next: Any) -> None:
        await state.agent_framework_middleware(context, next)

    return function_middleware(_middleware), state
