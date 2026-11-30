/**
 * OTLP receiver: POST /api/otel/v1/traces
 *
 * Accepts OTLP trace exports in both wire formats of ExportTraceServiceRequest
 * and converts them into the telemetry events the AAGATE scorer understands:
 *
 * - OTLP/JSON (Content-Type: application/json) — the protobuf JSON encoding,
 *   parsed by hand as before.
 * - OTLP/protobuf (Content-Type: application/x-protobuf) — the binary wire
 *   encoding, decoded with protobufjs against the vendored
 *   opentelemetry-proto v1.5.0 schema (src/lib/otlp-proto.ts) into the
 *   same JSON-shaped object, so both formats flow through the one pure
 *   mapping in otlp-mapping.ts and produce identical events for identical
 *   spans. This is the format Google ADK and Strands exporters speak, so
 *   they can now point straight at this route with no Collector in between.
 *   There is still no OTLP/gRPC endpoint.
 *
 * Mapping (full table in ./README.md):
 * - resource service.name / service.instance.id -> agent identity:
 *   register by name + version, dedupe by name (same rule as the
 *   OpenAI/Anthropic adapters). A new agent also publishes an
 *   agent.registered event, so it shows up in the live-agents and events
 *   views exactly like an ANS-registered agent.
 * - span start -> tool.invocation, span end -> tool.decision. Span status
 *   ERROR makes the decision a failed one (result "error: ...", ERROR).
 * - one agent.heartbeat is synthesized per resource per export while the
 *   trace is active (at least one accepted span).
 * - Unknown fields, span kinds, and attributes are ignored, never rejected.
 *   A span that cannot be mapped is skipped and counted; it never breaks
 *   ingestion of the rest of the batch (notify-only semantics).
 *
 * Responses:
 * - 202 { status: "accepted", acceptedSpans, rejectedSpans,
 *   eventsPublished, agentsRegistered } on any structurally usable body,
 *   including an empty export.
 * - 400 on malformed JSON, malformed protobuf bytes, a non-object body,
 *   a non-array resourceSpans, or an unsupported Content-Type.
 */
import { NextResponse } from "next/server";

import { listAgents, registerAgent } from "@/lib/agent-registry";
import { publishTelemetry } from "@/lib/telemetry-stream";
import {
  buildEventsForResource,
  buildOtlpAgentId,
  parseOtlpExport,
  type AgentIdentity,
} from "@/lib/otlp-mapping";
import { decodeOtlpProtoExport } from "@/lib/otlp-proto";

const DEMO_PUBLIC_KEY_PLACEHOLDER =
  "demo-public-key-placeholder: no real key supplied; identity proofing is deferred";

/**
 * Agent id for an OTLP service: reuse the existing record when an agent
 * with the same name is already registered (dedupe by name), otherwise
 * register a new one with a deterministic id and publish the
 * agent.registered event the live-agents view reads.
 */
async function resolveAgentId(identity: AgentIdentity): Promise<{
  agentId: string;
  newlyRegistered: boolean;
}> {
  const existing = (await listAgents()).find((agent) => agent.name === identity.name);
  if (existing) {
    return { agentId: existing.id, newlyRegistered: false };
  }

  const agentId = buildOtlpAgentId(identity.name);
  const record = await registerAgent({
    id: agentId,
    name: identity.name,
    type: "Autonomous Agent",
    model: identity.model,
    version: identity.version,
    capabilities: [],
    publicKey: DEMO_PUBLIC_KEY_PLACEHOLDER,
  });
  await publishTelemetry({
    eventType: "agent.registered",
    timestamp: new Date().toISOString(),
    payload: {
      agent: {
        id: record.id,
        name: record.name,
        type: "Autonomous Agent",
        model: identity.model,
        version: identity.version,
        capabilities: record.capabilities,
        identity: record.identity,
      },
      metadata: {
        source: "OTLP",
        correlationId: record.id,
      },
    },
  });
  return { agentId, newlyRegistered: true };
}

export async function POST(request: Request) {
  const contentType = request.headers.get("content-type") ?? "";
  const isProto = contentType.includes("application/x-protobuf");
  const isJson = contentType.includes("application/json") || contentType === "";
  if (!isProto && !isJson) {
    return NextResponse.json(
      { error: "Unsupported Content-Type: expected application/json or application/x-protobuf" },
      { status: 400 }
    );
  }

  let body: unknown;
  if (isProto) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await request.arrayBuffer());
    } catch {
      return NextResponse.json(
        { error: "Invalid OTLP protobuf export: unreadable body" },
        { status: 400 }
      );
    }
    try {
      body = decodeOtlpProtoExport(bytes);
    } catch {
      return NextResponse.json(
        { error: "Invalid OTLP protobuf export" },
        { status: 400 }
      );
    }
  } else {
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }
  }

  let parsed;
  try {
    parsed = parseOtlpExport(body);
  } catch {
    return NextResponse.json(
      { error: "Invalid OTLP trace export: resourceSpans must be an array" },
      { status: 400 }
    );
  }
  if (!parsed) {
    return NextResponse.json(
      { error: "Invalid OTLP trace export: expected an object" },
      { status: 400 }
    );
  }

  const agentsRegistered: string[] = [];
  let eventsPublished = 0;

  for (const resource of parsed.resources) {
    // A bad resource (registration failure) must not break the batch.
    try {
      const { agentId, newlyRegistered } = await resolveAgentId(resource.identity);
      if (newlyRegistered) agentsRegistered.push(agentId);
      const events = buildEventsForResource(agentId, resource);
      for (const event of events) {
        await publishTelemetry(event);
        eventsPublished += 1;
      }
    } catch {
      // Count the whole resource's spans as rejected and move on.
      parsed.rejectedSpans += resource.spans.length;
      parsed.acceptedSpans -= resource.spans.length;
      continue;
    }
  }

  return NextResponse.json(
    {
      status: "accepted",
      acceptedSpans: parsed.acceptedSpans,
      rejectedSpans: parsed.rejectedSpans,
      eventsPublished,
      agentsRegistered,
    },
    { status: 202 }
  );
}
