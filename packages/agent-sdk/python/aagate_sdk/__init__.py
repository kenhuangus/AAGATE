"""AAGATE agent SDK (Python).

Register an agent with AAGATE and send it telemetry, in about 20 lines.
One HTTP request per call to the existing /api/ans and /api/telemetry
routes. Standard library only (urllib): no third-party dependencies.
Nothing starts on import — call ``start_heartbeat()`` explicitly.

Payload builders are pure functions so they can be tested without a
network. ``AagateClient`` wraps them with the HTTP calls.
"""

from __future__ import annotations

import json
import re
import secrets
import string
import threading
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Optional

DEMO_PUBLIC_KEY_PLACEHOLDER = (
    "demo-public-key-placeholder: no real key supplied; identity proofing is deferred"
)


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
    return slug or "agent"


def build_agent_id(name: str) -> str:
    alphabet = string.ascii_lowercase + string.digits
    suffix = "".join(secrets.choice(alphabet) for _ in range(6))
    return f"{_slugify(name)}-{suffix}"


def build_registration_payload(
    name: str,
    model: str = "unknown",
    version: str = "unknown",
    capabilities: Optional[list[str]] = None,
    public_key: Optional[str] = None,
) -> dict[str, Any]:
    """Pure: registration payload for POST /api/ans."""
    return {
        "id": build_agent_id(name),
        "name": name.strip(),
        "type": "Autonomous Agent",
        "model": (model or "unknown").strip() or "unknown",
        "version": (version or "unknown").strip() or "unknown",
        "capabilities": capabilities or [],
        "publicKey": (public_key or "").strip() or DEMO_PUBLIC_KEY_PLACEHOLDER,
    }


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def build_heartbeat_event(agent_id: str, message: str = "Agent heartbeat.") -> dict[str, Any]:
    """Pure: heartbeat telemetry event."""
    return {
        "eventType": "agent.heartbeat",
        "timestamp": _now_iso(),
        "payload": {"agentId": agent_id, "message": message, "level": "INFO"},
    }


def build_tool_call_event(agent_id: str, tool: str, target: str, result: str) -> dict[str, Any]:
    """Pure: tool-invocation telemetry event."""
    return {
        "eventType": "tool.invocation",
        "timestamp": _now_iso(),
        "payload": {
            "agentId": agent_id,
            "tool": tool,
            "target": target,
            "result": result,
            "message": f"Tool {tool} called on {target}: {result}.",
            "level": "INFO",
        },
    }


def build_report_event(
    agent_id: str, event_type: str, severity: str, message: str
) -> dict[str, Any]:
    """Pure: anomaly / policy-violation telemetry event.

    ``event_type`` is "anomaly" (-> agent.anomaly.detected) or
    "policy-violation" (-> policy.violation).
    """
    if event_type not in ("anomaly", "policy-violation"):
        raise ValueError('event_type must be "anomaly" or "policy-violation"')
    event_name = "policy.violation" if event_type == "policy-violation" else "agent.anomaly.detected"
    level = {"Low": "INFO", "Medium": "WARN"}.get(severity, "ERROR")
    return {
        "eventType": event_name,
        "timestamp": _now_iso(),
        "payload": {"agentId": agent_id, "severity": severity, "message": message, "level": level},
    }


class AagateClient:
    """Client for one agent. ``base_url`` is the dashboard, e.g. http://localhost:9002."""

    def __init__(self, base_url: str, agent_id: Optional[str] = None) -> None:
        self.base_url = base_url.rstrip("/")
        self.agent_id = agent_id
        self._heartbeat_thread: Optional[threading.Thread] = None
        self._heartbeat_stop: Optional[threading.Event] = None

    def _require_agent_id(self) -> str:
        if not self.agent_id:
            raise ValueError("No agent id: call register() first or pass agent_id.")
        return self.agent_id

    def _post_json(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request) as response:
            return json.loads(response.read().decode("utf-8"))

    def register(
        self,
        name: str,
        model: str = "unknown",
        version: str = "unknown",
        capabilities: Optional[list[str]] = None,
        public_key: Optional[str] = None,
    ) -> dict[str, str]:
        """Register the agent and print its id plus the dashboard link."""
        payload = build_registration_payload(name, model, version, capabilities, public_key)
        data = self._post_json("/api/ans", payload)
        record = data["record"]
        self.agent_id = record["id"]
        result = {
            "agent_id": record["id"],
            "dashboard_url": f"{self.base_url}/agent/{record['id']}",
            "did": record["identity"]["did"],
            "spiffe_id": record["identity"]["spiffeId"],
        }
        print(f"Agent registered: {result['agent_id']}")
        print(f"Dashboard: {result['dashboard_url']}")
        return result

    def heartbeat(self, message: Optional[str] = None) -> None:
        self._post_json(
            "/api/telemetry",
            build_heartbeat_event(self._require_agent_id(), message or "Agent heartbeat."),
        )

    def send_telemetry_event(self, event: dict[str, Any]) -> None:
        """POST a pre-built telemetry event. Used by adapters (e.g. the
        Anthropic hooks adapter) that build event shapes the core builders
        do not cover, such as ``tool.decision``."""
        self._post_json("/api/telemetry", event)

    def start_heartbeat(self, interval_seconds: float = 60.0) -> Callable[[], None]:
        """Send a heartbeat every ``interval_seconds``. Returns a stop function."""
        stop = threading.Event()

        def _loop() -> None:
            while not stop.wait(interval_seconds):
                try:
                    self.heartbeat()
                except Exception as exc:  # noqa: BLE001 - keep the thread alive
                    print(f"Heartbeat failed: {exc}")

        thread = threading.Thread(target=_loop, daemon=True)
        thread.start()
        self._heartbeat_thread = thread
        self._heartbeat_stop = stop
        return stop.set

    def report_tool_call(self, tool: str, target: str, result: str) -> None:
        self._post_json(
            "/api/telemetry",
            build_tool_call_event(self._require_agent_id(), tool, target, result),
        )

    def report_event(self, event_type: str, severity: str, message: str) -> None:
        self._post_json(
            "/api/telemetry",
            build_report_event(self._require_agent_id(), event_type, severity, message),
        )


__all__ = [
    "AagateClient",
    "DEMO_PUBLIC_KEY_PLACEHOLDER",
    "build_agent_id",
    "build_heartbeat_event",
    "build_registration_payload",
    "build_report_event",
    "build_tool_call_event",
]
