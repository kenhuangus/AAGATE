import { beforeEach, describe, expect, it } from "vitest";
import { POST as otelPost } from "@/app/api/otel/v1/traces/route";
import { DELETE as telemetryDelete } from "@/app/api/telemetry/route";
import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";
import {
  decodeOtlpProtoExport,
  encodeOtlpProtoExport,
} from "@/lib/otlp-proto";

const START_NANO = "1700000000000000000"; // 2023-11-14T22:13:20.000Z
const END_NANO = "1700000001500000000"; // 2023-11-14T22:13:21.500Z
const TRACE_HEX = "5b8efff798038103d269b633813fc60c";
const SPAN_HEX = "eee19b7ec3c1b174";

function attr(key: string, stringValue: string) {
  return { key, value: { stringValue } };
}

function span(overrides: Record<string, unknown> = {}) {
  return {
    traceId: Buffer.from(TRACE_HEX, "hex"),
    spanId: Buffer.from(SPAN_HEX, "hex"),
    name: "search.web",
    kind: 2,
    startTimeUnixNano: START_NANO,
    endTimeUnixNano: END_NANO,
    attributes: [
      attr("gen_ai.tool.name", "web_search"),
      attr("tool.target", "https://example.com"),
      attr("gen_ai.tool.call.arguments", '{"query": "MAESTRO"}'),
    ],
    status: { code: 1 },
    ...overrides,
  };
}

function protoExport(
  serviceName: string,
  spans: unknown[],
  extraResourceAttrs: unknown[] = []
) {
  return encodeOtlpProtoExport({
    resourceSpans: [
      {
        resource: {
          attributes: [
            attr("service.name", serviceName),
            attr("service.version", "1.4.0"),
            attr("service.instance.id", "pod-7"),
            ...extraResourceAttrs,
          ],
        },
        scopeSpans: [
          {
            scope: { name: "test-instrumentation", version: "0.9.0" },
            spans,
          },
        ],
      },
    ],
  });
}

function jsonExport(serviceName: string, spans: unknown[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: serviceName } },
            { key: "service.version", value: { stringValue: "1.4.0" } },
            { key: "service.instance.id", value: { stringValue: "pod-7" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "test-instrumentation", version: "0.9.0" },
            spans,
          },
        ],
      },
    ],
  };
}

function jsonSpan(overrides: Record<string, unknown> = {}) {
  return {
    traceId: TRACE_HEX,
    spanId: SPAN_HEX,
    name: "search.web",
    kind: 2,
    startTimeUnixNano: START_NANO,
    endTimeUnixNano: END_NANO,
    attributes: [
      attr("gen_ai.tool.name", "web_search"),
      attr("tool.target", "https://example.com"),
      attr("gen_ai.tool.call.arguments", '{"query": "MAESTRO"}'),
    ],
    status: { code: 1 },
    ...overrides,
  };
}

function postProto(bytes: Uint8Array) {
  return otelPost(
    new Request("http://localhost/api/otel/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/x-protobuf" },
      body: bytes as unknown as BodyInit,
    })
  );
}

function postJson(body: unknown) {
  return otelPost(
    new Request("http://localhost/api/otel/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

function eventsForAgent(events: TelemetryEvent[], agentId: string) {
  return events.filter(
    (event) => (event.payload as Record<string, unknown>).agentId === agentId
  );
}

/** Same events modulo the agent id (different agent names per format). */
function comparable(events: TelemetryEvent[]) {
  return events
    .map((e) => {
      const { agentId: _agentId, ...payload } = e.payload as Record<string, unknown>;
      return { eventType: e.eventType, timestamp: e.timestamp, payload };
    })
    .sort((a, b) => `${a.eventType}${a.timestamp}`.localeCompare(`${b.eventType}${b.timestamp}`));
}

describe("POST /api/otel/v1/traces with application/x-protobuf", () => {
  beforeEach(async () => {
    await telemetryDelete();
  });

  it("decodes a binary export into the JSON-shaped request (hex ids, nano strings)", () => {
    const bytes = protoExport("decode-check", [span()]);
    const decoded = decodeOtlpProtoExport(bytes) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
        scopeSpans: Array<{
          spans: Array<Record<string, unknown>>;
        }>;
      }>;
    };
    const decodedSpan = decoded.resourceSpans[0].scopeSpans[0].spans[0];
    expect(decodedSpan.traceId).toBe(TRACE_HEX);
    expect(decodedSpan.spanId).toBe(SPAN_HEX);
    expect(decodedSpan.startTimeUnixNano).toBe(START_NANO);
    expect(decodedSpan.endTimeUnixNano).toBe(END_NANO);
    expect(decodedSpan.status).toEqual({ code: 1 });
    expect(decoded.resourceSpans[0].resource.attributes[0]).toEqual({
      key: "service.name",
      value: { stringValue: "decode-check" },
    });
  });

  it("decodes non-string AnyValue kinds (int, bool, double, array, kvlist, bytes)", () => {
    const bytes = encodeOtlpProtoExport({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "anyvalue-check" } },
              {
                key: "n",
                value: { arrayValue: { values: [{ intValue: "42" }, { boolValue: true }] } },
              },
              {
                key: "nested",
                value: {
                  kvlistValue: {
                    values: [
                      { key: "score", value: { doubleValue: 1.5 } },
                      { key: "raw", value: { bytesValue: Buffer.from([0x01, 0x02]) } },
                    ],
                  },
                },
              },
            ],
          },
          scopeSpans: [{ scope: { name: "s" }, spans: [span()] }],
        },
      ],
    });
    const decoded = decodeOtlpProtoExport(bytes) as {
      resourceSpans: Array<{ resource: { attributes: Array<Record<string, unknown>> } }>;
    };
    const attrs = decoded.resourceSpans[0].resource.attributes;
    expect(attrs[1]).toEqual({
      key: "n",
      value: { arrayValue: { values: [{ intValue: "42" }, { boolValue: true }] } },
    });
    // bytesValue decodes to the protobuf JSON base64 encoding.
    const nested = attrs[2].value as {
      kvlistValue: { values: Array<{ key: string; value: Record<string, unknown> }> };
    };
    expect(nested.kvlistValue.values[0].value).toEqual({ doubleValue: 1.5 });
    expect(nested.kvlistValue.values[1].value).toEqual({ bytesValue: "AQI=" });
  });

  it("maps one proto span to invocation + decision + heartbeat and registers the agent", async () => {
    const name = `OTLP Proto Agent ${Date.now()}`;
    const response = await postProto(protoExport(name, [span()]));
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.status).toBe("accepted");
    expect(summary.acceptedSpans).toBe(1);
    expect(summary.rejectedSpans).toBe(0);
    expect(summary.eventsPublished).toBe(3);
    expect(summary.agentsRegistered).toHaveLength(1);

    const agentId = summary.agentsRegistered[0] as string;
    expect(agentId).toMatch(/^otel-otlp-proto-agent-\d+$/);
    const events = eventsForAgent(await listTelemetry(), agentId);
    expect(events.map((e) => e.eventType).sort()).toEqual([
      "agent.heartbeat",
      "tool.decision",
      "tool.invocation",
    ]);

    const invocation = events.find((e) => e.eventType === "tool.invocation");
    expect(invocation?.timestamp).toBe("2023-11-14T22:13:20.000Z");
    expect(invocation?.payload.tool).toBe("web_search");
    expect(invocation?.payload.target).toBe("https://example.com");
    expect(invocation?.payload.result).toBe("started");
    expect(invocation?.payload.level).toBe("INFO");
    expect(invocation?.payload.serviceInstanceId).toBe("pod-7");
    expect(invocation?.payload.traceId).toBe(TRACE_HEX);
    expect(invocation?.payload.spanId).toBe(SPAN_HEX);

    const decision = events.find((e) => e.eventType === "tool.decision");
    expect(decision?.timestamp).toBe("2023-11-14T22:13:21.500Z");
    expect(decision?.payload.result).toBe("completed");

    const heartbeat = events.find((e) => e.eventType === "agent.heartbeat");
    expect(heartbeat?.timestamp).toBe("2023-11-14T22:13:21.500Z");
    expect(heartbeat?.payload.serviceInstanceId).toBe("pod-7");
  });

  it("produces identical events to the JSON path for the same spans", async () => {
    const stamp = Date.now();
    const jsonSummary = await (
      await postJson(jsonExport(`OTLP Parity JSON ${stamp}`, [jsonSpan()]))
    ).json();
    const protoSummary = await (
      await postProto(protoExport(`OTLP Parity Proto ${stamp}`, [span()]))
    ).json();
    expect(protoSummary.acceptedSpans).toBe(jsonSummary.acceptedSpans);
    expect(protoSummary.rejectedSpans).toBe(jsonSummary.rejectedSpans);
    expect(protoSummary.eventsPublished).toBe(jsonSummary.eventsPublished);

    const events = await listTelemetry();
    const jsonEvents = comparable(
      eventsForAgent(events, jsonSummary.agentsRegistered[0] as string)
    );
    const protoEvents = comparable(
      eventsForAgent(events, protoSummary.agentsRegistered[0] as string)
    );
    expect(protoEvents).toEqual(jsonEvents);
  });

  it("produces identical events to the JSON path for an ERROR span", async () => {
    const stamp = Date.now();
    const jsonSummary = await (
      await postJson(
        jsonExport(`OTLP Parity Err JSON ${stamp}`, [
          jsonSpan({ status: { code: 2, message: "tool timed out" } }),
        ])
      )
    ).json();
    const protoSummary = await (
      await postProto(
        protoExport(`OTLP Parity Err Proto ${stamp}`, [
          span({ status: { code: 2, message: "tool timed out" } }),
        ])
      )
    ).json();
    expect(protoSummary.acceptedSpans).toBe(1);
    const events = await listTelemetry();
    expect(
      comparable(eventsForAgent(events, protoSummary.agentsRegistered[0] as string))
    ).toEqual(
      comparable(eventsForAgent(events, jsonSummary.agentsRegistered[0] as string))
    );
    const decision = eventsForAgent(
      events,
      protoSummary.agentsRegistered[0] as string
    ).find((e) => e.eventType === "tool.decision");
    expect(decision?.payload.result).toBe("error: tool timed out");
    expect(decision?.payload.level).toBe("ERROR");
  });

  it("skips a bad span and still ingests the rest of the batch", async () => {
    const name = `OTLP Proto Bad Span ${Date.now()}`;
    const badSpan = { traceId: Buffer.from(TRACE_HEX, "hex"), kind: 1 }; // no name
    const response = await postProto(protoExport(name, [badSpan, span()]));
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.acceptedSpans).toBe(1);
    expect(summary.rejectedSpans).toBe(1);
    expect(summary.eventsPublished).toBe(3);
  });

  it("ignores unknown fields appended to the message instead of 400ing", async () => {
    const name = `OTLP Proto Unknown ${Date.now()}`;
    const bytes = protoExport(name, [span()]);
    // Field 99, wire type 0 (varint), value 1 — a valid unknown field.
    const withUnknown = Buffer.concat([Buffer.from(bytes), Buffer.from([0x98, 0x06, 0x01])]);
    const response = await postProto(withUnknown);
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.acceptedSpans).toBe(1);
    expect(summary.rejectedSpans).toBe(0);
  });

  it("400s on malformed protobuf bytes", async () => {
    // Declared length 5 for field 1, only 1 byte follows: truncated.
    const truncated = await postProto(new Uint8Array([0x0a, 0x05, 0x08]));
    expect(truncated.status).toBe(400);
    // Truncated varint: continuation bit set, then the buffer ends.
    const badVarint = await postProto(new Uint8Array([0xff, 0xff, 0xff]));
    expect(badVarint.status).toBe(400);
  });

  it("accepts an empty export with 202 and zero events", async () => {
    const emptyMessage = await postProto(encodeOtlpProtoExport({}));
    expect(emptyMessage.status).toBe(202);
    expect(await emptyMessage.json()).toMatchObject({
      acceptedSpans: 0,
      eventsPublished: 0,
      agentsRegistered: [],
    });

    const emptyList = await postProto(encodeOtlpProtoExport({ resourceSpans: [] }));
    expect(emptyList.status).toBe(202);
    expect(await emptyList.json()).toMatchObject({
      acceptedSpans: 0,
      eventsPublished: 0,
    });

    const emptyBody = await postProto(new Uint8Array(0));
    expect(emptyBody.status).toBe(202);
    expect(await emptyBody.json()).toMatchObject({ acceptedSpans: 0, eventsPublished: 0 });
  });

  it("400s on a wrong content-type", async () => {
    const response = await otelPost(
      new Request("http://localhost/api/otel/v1/traces", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify(jsonExport("wrong-content-type", [jsonSpan()])),
      })
    );
    expect(response.status).toBe(400);
  });
});
