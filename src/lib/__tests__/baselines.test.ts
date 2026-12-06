import { beforeEach, describe, expect, it } from "vitest";
import {
  acceptFlagSignature,
  acknowledgeFlag,
  BASELINE_MIN_EVENTS,
  driftFlagIdFor,
  findBaselineFlag,
  getAgentBaseline,
  getBaselines,
  isSignatureAccepted,
  resetBaselineState,
  targetPatternOf,
} from "@/lib/baselines";
import {
  listTelemetry,
  publishTelemetry,
  resetTelemetry,
  type TelemetryEvent,
} from "@/lib/telemetry-stream";
import { GET as baselinesGet, POST as baselinesPost } from "@/app/api/baselines/route";
import { POST as telemetryPost } from "@/app/api/telemetry/route";
import { getIncident, resetIncidents } from "@/lib/incidents";

function toolEvent(
  agentId: string,
  tool: string,
  target: string,
  timestamp: string,
  eventType = "tool.invocation"
): TelemetryEvent {
  return { eventType, timestamp, payload: { agentId, tool, target } };
}

/** 20 baseline events for agent-1: web_search, 5 per UTC hour 9–12. */
function baselineEvents(agentId = "agent-1"): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  let n = 0;
  for (const hour of [9, 10, 11, 12]) {
    for (const minute of [0, 12, 24, 36, 48]) {
      n += 1;
      events.push(
        toolEvent(
          agentId,
          "web_search",
          `https://api.example.com/v1/items/${n}`,
          `2026-11-28T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`
        )
      );
    }
  }
  return events;
}

async function seed(events: TelemetryEvent[]) {
  for (const event of events) await publishTelemetry(event);
}

beforeEach(async () => {
  await resetTelemetry();
  resetBaselineState();
  await resetIncidents();
});

describe("targetPatternOf", () => {
  it("reduces a URL target to scheme + host", () => {
    expect(targetPatternOf("https://api.example.com/v1/users/123")).toBe("https://api.example.com");
    expect(targetPatternOf("https://api.example.com/v2/orders/9")).toBe("https://api.example.com");
    expect(targetPatternOf("http://EXAMPLE.com:8080/a?b=1")).toBe("http://example.com");
  });

  it("strips numbers, UUIDs, and long hex runs from path targets", () => {
    expect(targetPatternOf("/data/users/123/profile")).toBe("/data/users/*/profile");
    expect(targetPatternOf("/data/users/456/profile")).toBe("/data/users/*/profile");
    expect(targetPatternOf("/files/550e8400-e29b-41d4-a716-446655440000/read")).toBe("/files/*/read");
    expect(targetPatternOf("/tmp/report-deadbeefcafe01.txt")).toBe("/tmp/report-*.txt");
  });

  it("reads the url field out of a JSON-object target", () => {
    expect(
      targetPatternOf('{"url": "https://api.example.com/v1/items/7", "method": "GET"}')
    ).toBe("https://api.example.com");
  });

  it("returns empty for an empty target", () => {
    expect(targetPatternOf("")).toBe("");
    expect(targetPatternOf("   ")).toBe("");
  });
});

describe("baseline learning", () => {
  it("learns the tool set, counts, per-hour rate, and usual hours from the first 20 events", async () => {
    await seed(baselineEvents());
    const baseline = await getAgentBaseline("agent-1");
    expect(baseline?.state).toBe("active");
    expect(baseline?.eventCount).toBe(20);
    expect(baseline?.baselineEventCount).toBe(20);
    expect(baseline?.postBaselineEventCount).toBe(0);
    expect(baseline?.tools).toHaveLength(1);
    expect(baseline?.tools[0].tool).toBe("web_search");
    expect(baseline?.tools[0].count).toBe(20);
    // Span 09:00–12:48 = 3.8h, so the rate is 20 / 3.8 ≈ 5.26/hour.
    expect(baseline?.tools[0].perHourRate).toBeCloseTo(20 / 3.8, 5);
    expect(baseline?.tools[0].targetPatterns).toEqual(["https://api.example.com"]);
    expect(baseline?.usualHours).toEqual([9, 10, 11, 12]);
    expect(baseline?.baselineWindowStart).toBe("2026-11-28T09:00:00.000Z");
    expect(baseline?.baselineWindowEnd).toBe("2026-11-28T12:48:00.000Z");
  });

  it("reads the tool from payload.tool as an object and from payload.action", async () => {
    await seed([
      ...Array.from({ length: 19 }, (_, i) => ({
        eventType: "tool.invocation",
        timestamp: `2026-11-28T09:${String(i).padStart(2, "0")}:00.000Z`,
        payload: { agentId: "agent-2", tool: { name: "web_search" }, target: "https://api.example.com/x" },
      })),
      {
        eventType: "tool.decision",
        timestamp: "2026-11-28T09:30:00.000Z",
        payload: { agentId: "agent-2", action: "shell", target: "ls" },
      },
    ] as TelemetryEvent[]);
    const baseline = await getAgentBaseline("agent-2");
    expect(baseline?.tools.map((t) => t.tool).sort()).toEqual(["shell", "web_search"]);
  });

  it("counts tool.decision events as tool calls too", async () => {
    await seed(
      baselineEvents().map((e) => ({ ...e, eventType: "tool.decision" as const }))
    );
    const baseline = await getAgentBaseline("agent-1");
    expect(baseline?.state).toBe("active");
    expect(baseline?.eventCount).toBe(20);
  });

  it("ignores non-tool events when learning", async () => {
    await seed([
      ...baselineEvents(),
      ...Array.from({ length: 50 }, (_, i) => ({
        eventType: "agent.heartbeat",
        timestamp: `2026-11-28T13:${String(i).padStart(2, "0")}:00.000Z`,
        payload: { agentId: "agent-1" },
      })),
    ]);
    const baseline = await getAgentBaseline("agent-1");
    expect(baseline?.eventCount).toBe(20);
    expect(baseline?.postBaselineEventCount).toBe(0);
  });

  it("returns undefined for an agent with no tool calls", async () => {
    expect(await getAgentBaseline("nobody")).toBeUndefined();
  });
});

describe("cold start", () => {
  it("reports learning with N events and no flags below 20 events", async () => {
    await seed(baselineEvents().slice(0, 19));
    const scan = await getBaselines();
    expect(scan.baselines).toHaveLength(1);
    expect(scan.baselines[0].state).toBe("learning");
    expect(scan.baselines[0].eventCount).toBe(19);
    expect(scan.flags).toEqual([]);
    expect(scan.counts.total).toBe(0);
  });

  it("reports learning with zero flags for a single event", async () => {
    await seed([toolEvent("agent-1", "shell", "rm -rf /", "2026-11-28T03:00:00.000Z")]);
    const scan = await getBaselines();
    expect(scan.baselines[0].state).toBe("learning");
    expect(scan.flags).toEqual([]);
  });

  it("produces no flags at exactly 20 events (nothing after the baseline)", async () => {
    await seed(baselineEvents());
    const scan = await getBaselines();
    expect(scan.baselines[0].state).toBe("active");
    expect(scan.flags).toEqual([]);
  });
});

describe("new-tool drift", () => {
  it("flags a tool not in the baseline set as high severity", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls -la", "2026-11-29T10:00:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags).toHaveLength(1);
    const flag = scan.flags[0];
    expect(flag.kind).toBe("new-tool");
    expect(flag.severity).toBe("high");
    expect(flag.tool).toBe("shell");
    expect(flag.agentId).toBe("agent-1");
    expect(scan.counts.bySeverity.high).toBe(1);
    expect(scan.counts.byKind["new-tool"]).toBe(1);
  });

  it("flags a new tool only once, on its first post-baseline call", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
      toolEvent("agent-1", "shell", "pwd", "2026-11-29T10:05:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags.filter((f) => f.kind === "new-tool")).toHaveLength(1);
  });
});

describe("frequency-spike drift", () => {
  it("flags more than 3x the baseline rate with at least 5 calls in the recent hour", async () => {
    // Baseline rate ≈ 5.26/hour; 16 calls in one hour is > 3x.
    const spike = Array.from({ length: 16 }, (_, i) =>
      toolEvent(
        "agent-1",
        "web_search",
        "https://api.example.com/v1/items/1",
        `2026-11-29T10:${String(i * 3).padStart(2, "0")}:00.000Z`
      )
    );
    await seed([...baselineEvents(), ...spike]);
    const scan = await getBaselines();
    const spikes = scan.flags.filter((f) => f.kind === "frequency-spike");
    expect(spikes).toHaveLength(1);
    expect(spikes[0].severity).toBe("medium");
    expect(spikes[0].tool).toBe("web_search");
    expect(spikes[0].detail).toContain("16 times");
  });

  it("does NOT flag a slightly busier hour (6 calls vs a ~5/hour baseline)", async () => {
    const busier = Array.from({ length: 6 }, (_, i) =>
      toolEvent(
        "agent-1",
        "web_search",
        "https://api.example.com/v1/items/1",
        `2026-11-29T10:${String(i * 8).padStart(2, "0")}:00.000Z`
      )
    );
    await seed([...baselineEvents(), ...busier]);
    const scan = await getBaselines();
    expect(scan.flags.filter((f) => f.kind === "frequency-spike")).toEqual([]);
    expect(scan.flags).toEqual([]);
  });

  it("does NOT flag 4 calls even when the rate is high (the 5-call floor)", async () => {
    // Baseline built from a sparse tool: 20 events over 4 hours of a
    // rarely used tool would give a low rate; here 4 calls in an hour
    // stay below the 5-call floor regardless of the multiplier.
    const few = Array.from({ length: 4 }, (_, i) =>
      toolEvent(
        "agent-1",
        "web_search",
        "https://api.example.com/v1/items/1",
        `2026-11-29T10:0${i}:00.000Z`
      )
    );
    await seed([...baselineEvents(), ...few]);
    const scan = await getBaselines();
    expect(scan.flags.filter((f) => f.kind === "frequency-spike")).toEqual([]);
  });
});

describe("new-target drift", () => {
  it("flags a target whose pattern matches no baseline pattern for that tool", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "web_search", "https://other.example.com/search?q=x", "2026-11-29T10:00:00.000Z"),
    ]);
    const scan = await getBaselines();
    const flags = scan.flags.filter((f) => f.kind === "new-target");
    expect(flags).toHaveLength(1);
    expect(flags[0].severity).toBe("medium");
    expect(flags[0].detail).toContain("other.example.com");
  });

  it("does NOT flag a known tool with a new but similar target (same host)", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "web_search", "https://api.example.com/v2/orders/9", "2026-11-29T10:00:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags).toEqual([]);
  });

  it("does NOT flag a known tool with a new but similar path target (id stripped)", async () => {
    const fileBaseline = Array.from({ length: 20 }, (_, i) => ({
      eventType: "tool.invocation",
      timestamp: `2026-11-28T09:${String(i * 2).padStart(2, "0")}:00.000Z`,
      payload: { agentId: "agent-9", tool: "read_file", target: "/data/users/123/profile" },
    })) as TelemetryEvent[];
    // Rebuild with 4 distinct hours so nothing else interferes.
    const spread = fileBaseline.map((e, i) => ({
      ...e,
      timestamp: `2026-11-28T${String(9 + Math.floor(i / 5)).padStart(2, "0")}:${String((i % 5) * 10).padStart(2, "0")}:00.000Z`,
    }));
    await seed([
      ...spread,
      toolEvent("agent-9", "read_file", "/data/users/456/profile", "2026-11-29T10:00:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags).toEqual([]);
  });

  it("does NOT flag a new-target event for a brand-new tool (that is new-tool only)", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "https://other.example.com/x", "2026-11-29T10:00:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags).toHaveLength(1);
    expect(scan.flags[0].kind).toBe("new-tool");
  });
});

describe("out-of-hours drift", () => {
  it("flags activity in a UTC hour with zero baseline events as low severity", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "web_search", "https://api.example.com/v1/items/1", "2026-11-29T03:15:00.000Z"),
    ]);
    const scan = await getBaselines();
    const flags = scan.flags.filter((f) => f.kind === "out-of-hours");
    expect(flags).toHaveLength(1);
    expect(flags[0].severity).toBe("low");
    expect(flags[0].detail).toContain("UTC hour 3");
  });

  it("does NOT flag activity inside usual hours", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "web_search", "https://api.example.com/v1/items/1", "2026-11-29T11:30:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags).toEqual([]);
  });

  it("does NOT flag out-of-hours activity when the baseline covers fewer than 4 distinct hours", async () => {
    // 20 baseline events in hours 9 and 10 only.
    const narrow = Array.from({ length: 20 }, (_, i) => ({
      eventType: "tool.invocation",
      timestamp: `2026-11-28T${i < 10 ? "09" : "10"}:${String((i % 10) * 5).padStart(2, "0")}:00.000Z`,
      payload: { agentId: "agent-3", tool: "web_search", target: "https://api.example.com/x" },
    })) as TelemetryEvent[];
    await seed([
      ...narrow,
      toolEvent("agent-3", "web_search", "https://api.example.com/x", "2026-11-29T03:15:00.000Z"),
    ]);
    const scan = await getBaselines();
    expect(scan.flags.filter((f) => f.kind === "out-of-hours")).toEqual([]);
    expect(scan.flags).toEqual([]);
  });
});

describe("flag lookup", () => {
  it("finds a flag by id and returns undefined for an unknown id", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const { flags } = await getBaselines();
    expect(await findBaselineFlag(flags[0].id)).toMatchObject({ id: flags[0].id });
    expect(await findBaselineFlag("bd-nope")).toBeUndefined();
  });

  it("exposes the 20-event minimum as a constant", () => {
    expect(BASELINE_MIN_EVENTS).toBe(20);
  });
});

describe("flag ids", () => {
  it("is stable for the same drift and differs when the detail differs", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const first = await getBaselines();
    const second = await getBaselines();
    expect(first.flags[0].id).toBe(second.flags[0].id);
    expect(driftFlagIdFor("2026-11-29T10:00:00.000Z", "agent-1", "new-tool", "shell", "other detail")).not.toBe(
      first.flags[0].id
    );
  });
});

describe("acknowledge", () => {
  it("marks a flag reviewed and keeps it listed as acknowledged", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const before = await getBaselines();
    expect(before.flags[0].acknowledged).toBe(false);
    acknowledgeFlag(before.flags[0].id, "checked, expected");
    const after = await getBaselines();
    expect(after.flags).toHaveLength(1);
    expect(after.flags[0].acknowledged).toBe(true);
    expect(after.flags[0].acknowledgeReason).toBe("checked, expected");
    expect(after.counts.acknowledged).toBe(1);
    expect(after.counts.active).toBe(0);
  });
});

describe("accept as new normal", () => {
  it("removes the same drift from later scans after acceptance", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const before = await getBaselines();
    expect(before.flags).toHaveLength(1);
    const signature = before.flags[0].signature;
    expect(isSignatureAccepted(signature)).toBe(false);
    acceptFlagSignature(signature);
    expect(isSignatureAccepted(signature)).toBe(true);
    const after = await getBaselines();
    expect(after.flags).toEqual([]);
    expect(after.counts.total).toBe(0);
  });

  it("accepting one drift does not suppress a different drift", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
      toolEvent("agent-1", "web_search", "https://other.example.com/x", "2026-11-29T10:05:00.000Z"),
    ]);
    const before = await getBaselines();
    expect(before.flags).toHaveLength(2);
    const newTool = before.flags.find((f) => f.kind === "new-tool")!;
    acceptFlagSignature(newTool.signature);
    const after = await getBaselines();
    expect(after.flags).toHaveLength(1);
    expect(after.flags[0].kind).toBe("new-target");
  });
});

describe("GET /api/baselines", () => {
  it("returns baselines, flags, and counts", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const response = await baselinesGet(new Request("http://localhost/api/baselines"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.baselines[0].agentId).toBe("agent-1");
    expect(payload.baselines[0].state).toBe("active");
    expect(payload.flags).toHaveLength(1);
    expect(payload.counts.total).toBe(1);
  });

  it("filters by severity, kind, and agent", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
      toolEvent("agent-1", "web_search", "https://api.example.com/v1/items/1", "2026-11-29T03:15:00.000Z"),
    ]);
    const bySeverity = await (
      await baselinesGet(new Request("http://localhost/api/baselines?severity=low"))
    ).json();
    expect(bySeverity.flags).toHaveLength(1);
    expect(bySeverity.flags[0].kind).toBe("out-of-hours");

    const byKind = await (
      await baselinesGet(new Request("http://localhost/api/baselines?kind=new-tool"))
    ).json();
    expect(byKind.flags).toHaveLength(1);
    expect(byKind.flags[0].kind).toBe("new-tool");

    const byAgent = await (
      await baselinesGet(new Request("http://localhost/api/baselines?agentId=nobody"))
    ).json();
    expect(byAgent.flags).toEqual([]);
    expect(byAgent.baselines).toEqual([]);
    // Counts stay unfiltered.
    expect(byAgent.counts.total).toBe(2);
  });

  it("returns 400 for an unknown severity or kind", async () => {
    const badSeverity = await baselinesGet(
      new Request("http://localhost/api/baselines?severity=critical")
    );
    expect(badSeverity.status).toBe(400);
    expect(((await badSeverity.json()) as { error: string }).error).toMatch(/severity/);

    const badKind = await baselinesGet(new Request("http://localhost/api/baselines?kind=weird"));
    expect(badKind.status).toBe(400);
    expect(((await badKind.json()) as { error: string }).error).toMatch(/kind/);
  });
});

describe("POST /api/baselines", () => {
  function postJson(body: unknown) {
    return baselinesPost(
      new Request("http://localhost/api/baselines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    );
  }

  it("acknowledges a flag and keeps it listed", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const { flags } = await getBaselines();
    const response = await postJson({ action: "acknowledge", flagId: flags[0].id, reason: "reviewed" });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.acknowledged).toBe(true);
    const after = await getBaselines();
    expect(after.flags[0].acknowledged).toBe(true);
    expect(after.counts.acknowledged).toBe(1);
  });

  it("accept-as-new-normal clears the flag from later scans", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const { flags } = await getBaselines();
    const response = await postJson({ action: "accept-as-new-normal", flagId: flags[0].id });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.accepted).toBe(true);
    expect((await getBaselines()).flags).toEqual([]);
  });

  it("create-incident creates a baseline-drift incident", async () => {
    await seed([
      ...baselineEvents(),
      toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z"),
    ]);
    const { flags } = await getBaselines();
    const response = await postJson({ action: "create-incident", flagId: flags[0].id });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.incidentId).toBeTruthy();
    const incident = await getIncident(payload.incidentId);
    expect(incident?.type).toBe("baseline-drift");
    expect(incident?.severity).toBe("High");
    expect(incident?.agentId).toBe("agent-1");
  });

  it("returns 400 for an unknown action and for a missing flagId", async () => {
    const unknown = await postJson({ action: "quarantine", flagId: "bd-abc" });
    expect(unknown.status).toBe(400);
    const missing = await postJson({ action: "acknowledge" });
    expect(missing.status).toBe(400);
  });

  it("returns 404 for an unknown flag", async () => {
    const response = await postJson({ action: "acknowledge", flagId: "bd-does-not-exist" });
    expect(response.status).toBe(404);
  });

  it("never returns 500 for a bad action or flag", async () => {
    const response = await postJson({ action: "explode", flagId: "" });
    expect(response.status).not.toBe(500);
    expect(response.status).toBe(400);
  });
});

describe("end-to-end via /api/telemetry", () => {
  it("posts synthetic telemetry, sees a baseline form, then drift flagged", async () => {
    for (const event of baselineEvents()) {
      const response = await telemetryPost(
        new Request("http://localhost/api/telemetry", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(event),
        })
      );
      expect(response.status).toBe(202);
    }
    let scan = await (
      await baselinesGet(new Request("http://localhost/api/baselines"))
    ).json();
    expect(scan.baselines[0].state).toBe("active");
    expect(scan.flags).toEqual([]);
    expect(await listTelemetry()).toHaveLength(20);

    const drift = await telemetryPost(
      new Request("http://localhost/api/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          toolEvent("agent-1", "shell", "ls", "2026-11-29T10:00:00.000Z")
        ),
      })
    );
    expect(drift.status).toBe(202);

    scan = await (await baselinesGet(new Request("http://localhost/api/baselines"))).json();
    expect(scan.flags).toHaveLength(1);
    expect(scan.flags[0].kind).toBe("new-tool");

    // Accept as new normal clears it on the next read.
    const accept = await baselinesPost(
      new Request("http://localhost/api/baselines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept-as-new-normal", flagId: scan.flags[0].id }),
      })
    );
    expect(accept.status).toBe(200);
    scan = await (await baselinesGet(new Request("http://localhost/api/baselines"))).json();
    expect(scan.flags).toEqual([]);
  });

  it("cold start over the API: fewer than 20 events, learning, no flags", async () => {
    for (const event of baselineEvents().slice(0, 12)) {
      await telemetryPost(
        new Request("http://localhost/api/telemetry", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(event),
        })
      );
    }
    const scan = await (
      await baselinesGet(new Request("http://localhost/api/baselines"))
    ).json();
    expect(scan.baselines[0].state).toBe("learning");
    expect(scan.baselines[0].eventCount).toBe(12);
    expect(scan.flags).toEqual([]);
  });
});
