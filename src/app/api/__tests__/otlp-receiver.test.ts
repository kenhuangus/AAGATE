import { beforeEach, describe, expect, it } from "vitest";
import { POST as otelPost } from "@/app/api/otel/v1/traces/route";
import { GET as ansGet } from "@/app/api/ans/route";
import {
  DELETE as telemetryDelete,
  GET as telemetryGet,
} from "@/app/api/telemetry/route";
import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";
import { getLiveAgents } from "@/lib/telemetry-agent-store";

const START_NANO = "1700000000000000000"; // 2023-11-14T22:13:20.000Z
const END_NANO = "1700000001500000000"; // 2023-11-14T22:13:21.500Z

function attr(key: string, stringValue: string) {
  return { key, value: { stringValue } };
}

function span(overrides: Record<string, unknown> = {}) {
  return {
    traceId: "5b8efff798038103d269b633813fc60c",
    spanId: "eee19b7ec3c1b174",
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

function exportPayload(
  serviceName: string | null,
  spans: unknown[],
  extraResourceAttrs: unknown[] = [],
  scopeName = "test-instrumentation"
) {
  const resourceAttrs =
    serviceName === null
      ? [...extraResourceAttrs]
      : [attr("service.name", serviceName), ...extraResourceAttrs];
  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [
          {
            scope: { name: scopeName, version: "0.9.0" },
            spans,
          },
        ],
      },
    ],
  };
}

function postOtlp(body: unknown) {
  return otelPost(
    new Request("http://localhost/api/otel/v1/traces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );
}

function eventsForAgent(events: TelemetryEvent[], agentId: string) {
  return events.filter(
    (event) => (event.payload as Record<string, unknown>).agentId === agentId
  );
}

describe("POST /api/otel/v1/traces", () => {
  beforeEach(async () => {
    await telemetryDelete();
  });

  it("maps one span to invocation + decision + heartbeat and registers the agent", async () => {
    const name = `OTLP Test Agent ${Date.now()}`;
    const response = await postOtlp(
      exportPayload(name, [span()], [
        attr("service.version", "1.4.0"),
        attr("service.instance.id", "pod-7"),
      ])
    );
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.status).toBe("accepted");
    expect(summary.acceptedSpans).toBe(1);
    expect(summary.rejectedSpans).toBe(0);
    expect(summary.eventsPublished).toBe(3);
    expect(summary.agentsRegistered).toHaveLength(1);

    const agentId = summary.agentsRegistered[0] as string;
    expect(agentId).toMatch(/^otel-otlp-test-agent-\d+$/);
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
    expect(invocation?.payload.traceId).toBe("5b8efff798038103d269b633813fc60c");
    expect(invocation?.payload.spanId).toBe("eee19b7ec3c1b174");

    const decision = events.find((e) => e.eventType === "tool.decision");
    expect(decision?.timestamp).toBe("2023-11-14T22:13:21.500Z");
    expect(decision?.payload.tool).toBe("web_search");
    expect(decision?.payload.result).toBe("completed");
    expect(decision?.payload.level).toBe("INFO");

    const heartbeat = events.find((e) => e.eventType === "agent.heartbeat");
    expect(heartbeat?.timestamp).toBe("2023-11-14T22:13:21.500Z");
    expect(heartbeat?.payload.serviceInstanceId).toBe("pod-7");

    // Registration used the service name + version.
    const ans = await ansGet();
    const agents = (await ans.json()).agents as Array<{
      id: string;
      name: string;
      version?: string;
    }>;
    const registered = agents.find((a) => a.id === agentId);
    expect(registered?.name).toBe(name);
    expect(registered?.version).toBe("1.4.0");
  });

  it("shows the mapped events via the existing GET /api/telemetry read path", async () => {
    const name = `OTLP Telemetry Read ${Date.now()}`;
    const summary = await (await postOtlp(exportPayload(name, [span()]))).json();
    const agentId = summary.agentsRegistered[0] as string;

    const response = await telemetryGet();
    const payload = await response.json();
    const events = eventsForAgent(payload.events as TelemetryEvent[], agentId);
    expect(events.map((e) => e.eventType).sort()).toEqual([
      "agent.heartbeat",
      "tool.decision",
      "tool.invocation",
    ]);
  });

  it("shows the registered agent via getLiveAgents", async () => {
    const name = `OTLP Live Agent ${Date.now()}`;
    await postOtlp(
      exportPayload(name, [span()], [attr("gen_ai.request.model", "gpt-test")])
    );
    const live = await getLiveAgents();
    const found = live.find((a) => a.name === name);
    expect(found).toBeDefined();
    expect(found?.model).toBe("gpt-test");
    expect(found?.status).toBe("Online");
  });

  it("dedupes by name: a second export reuses the agent and registers nothing new", async () => {
    const name = `OTLP Dedupe Agent ${Date.now()}`;
    const first = await (await postOtlp(exportPayload(name, [span()]))).json();
    const second = await (await postOtlp(exportPayload(name, [span()]))).json();
    expect(first.agentsRegistered).toHaveLength(1);
    expect(second.agentsRegistered).toHaveLength(0);
    expect(second.acceptedSpans).toBe(1);

    const agentId = first.agentsRegistered[0] as string;
    const events = await listTelemetry();
    const registrations = events.filter(
      (event) =>
        event.eventType === "agent.registered" &&
        (event.payload as { agent?: { name?: string } }).agent?.name === name
    );
    expect(registrations).toHaveLength(1);
    // The second export's events carry the same agent id.
    expect(eventsForAgent(events, agentId)).toHaveLength(6);
  });

  it("maps an ERROR span status to a failed decision", async () => {
    const name = `OTLP Error Agent ${Date.now()}`;
    const summary = await (
      await postOtlp(
        exportPayload(name, [
          span({ status: { code: 2, message: "tool timed out" } }),
        ])
      )
    ).json();
    const agentId = summary.agentsRegistered[0] as string;
    const decision = eventsForAgent(await listTelemetry(), agentId).find(
      (e) => e.eventType === "tool.decision"
    );
    expect(decision?.payload.result).toBe("error: tool timed out");
    expect(decision?.payload.level).toBe("ERROR");
  });

  it("maps an ERROR span status given in string enum form", async () => {
    const name = `OTLP Error String Agent ${Date.now()}`;
    const summary = await (
      await postOtlp(
        exportPayload(name, [
          span({ status: { code: "STATUS_CODE_ERROR", message: "boom" } }),
        ])
      )
    ).json();
    const agentId = summary.agentsRegistered[0] as string;
    const decision = eventsForAgent(await listTelemetry(), agentId).find(
      (e) => e.eventType === "tool.decision"
    );
    expect(decision?.payload.result).toBe("error: boom");
    expect(decision?.payload.level).toBe("ERROR");
  });

  it("ignores unknown fields, span kinds, and attributes instead of 400ing", async () => {
    const name = `OTLP Unknown Fields Agent ${Date.now()}`;
    const response = await postOtlp({
      ...exportPayload(name, [
        span({
          kind: "SPAN_KIND_BOGUS",
          attributes: [
            attr("gen_ai.tool.name", "web_search"),
            attr("some.future.attribute", "ignored"),
            { key: "nested", value: { kvlistValue: { values: [attr("a", "b")] } } },
          ],
          events: [{ name: "ignored-span-event", timeUnixNano: START_NANO }],
          links: [],
          totallyUnknownField: { nested: true },
        }),
      ]),
      schemaUrl: "https://example.com/unknown-schema",
      unknownTopLevel: 42,
    });
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.acceptedSpans).toBe(1);
    expect(summary.rejectedSpans).toBe(0);
    const agentId = summary.agentsRegistered[0] as string;
    const invocation = eventsForAgent(await listTelemetry(), agentId).find(
      (e) => e.eventType === "tool.invocation"
    );
    expect(invocation?.payload.tool).toBe("web_search");
  });

  it("skips a bad span and still ingests the rest of the batch", async () => {
    const name = `OTLP Bad Span Agent ${Date.now()}`;
    const badSpan = { traceId: "abc", spanId: "def", kind: 1 }; // no name
    const response = await postOtlp(exportPayload(name, [badSpan, span()]));
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.acceptedSpans).toBe(1);
    expect(summary.rejectedSpans).toBe(1);
    expect(summary.eventsPublished).toBe(3);
    const agentId = summary.agentsRegistered[0] as string;
    const invocation = eventsForAgent(await listTelemetry(), agentId).find(
      (e) => e.eventType === "tool.invocation"
    );
    expect(invocation?.payload.tool).toBe("web_search");
  });

  it("400s on malformed JSON, a non-object body, and a non-array resourceSpans", async () => {
    const malformed = await postOtlp("{not json");
    expect(malformed.status).toBe(400);

    const arrayBody = await postOtlp("[]");
    expect(arrayBody.status).toBe(400);

    const badShape = await postOtlp({ resourceSpans: "nope" });
    expect(badShape.status).toBe(400);
  });

  it("accepts an empty export with 202 and zero events", async () => {
    const response = await postOtlp({ resourceSpans: [] });
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.acceptedSpans).toBe(0);
    expect(summary.eventsPublished).toBe(0);
    expect(summary.agentsRegistered).toEqual([]);
  });

  it("falls back to the scope name when service.name is missing", async () => {
    const response = await postOtlp(
      exportPayload(null, [span()], [], "fallback-scope-name")
    );
    expect(response.status).toBe(202);
    const summary = await response.json();
    expect(summary.agentsRegistered).toHaveLength(1);
    const ans = await ansGet();
    const agents = (await ans.json()).agents as Array<{ id: string; name: string }>;
    expect(agents.find((a) => a.id === summary.agentsRegistered[0])?.name).toBe(
      "fallback-scope-name"
    );
  });

  it("uses the span name as the tool name when no tool attribute is present", async () => {
    const name = `OTLP Span Name Agent ${Date.now()}`;
    const summary = await (
      await postOtlp(exportPayload(name, [span({ attributes: [] })]))
    ).json();
    const agentId = summary.agentsRegistered[0] as string;
    const invocation = eventsForAgent(await listTelemetry(), agentId).find(
      (e) => e.eventType === "tool.invocation"
    );
    expect(invocation?.payload.tool).toBe("search.web");
    expect(invocation?.payload.target).toBe("search.web");
  });
});
