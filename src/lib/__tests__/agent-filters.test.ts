import { describe, expect, it } from "vitest";
import {
  filterAgents,
  filterRiskHistoryByRange,
  parseOverviewMode,
  riskBandOf,
  sortAgents,
  type FilterableAgent,
} from "@/lib/agent-filters";

const agents: FilterableAgent[] = [
  { id: "agent-001", name: "Janus", status: "Online", riskScore: 22, lastCheckIn: "2024-07-31T10:00:00Z" },
  { id: "agent-002", name: "Cerebra", status: "Online", riskScore: 8, lastCheckIn: "2024-07-31T10:02:15Z" },
  { id: "agent-003", name: "Sentinel", status: "Warning", riskScore: 78, lastCheckIn: "2024-07-31T09:55:30Z" },
  { id: "agent-004", name: "Oracle", status: "Offline", riskScore: 45, lastCheckIn: "2024-07-30T18:30:00Z" },
];

describe("riskBandOf", () => {
  it("bands scores at <40, 40-69, 70+", () => {
    expect(riskBandOf(0)).toBe("low");
    expect(riskBandOf(39)).toBe("low");
    expect(riskBandOf(40)).toBe("medium");
    expect(riskBandOf(69)).toBe("medium");
    expect(riskBandOf(70)).toBe("high");
    expect(riskBandOf(100)).toBe("high");
  });
});

describe("parseOverviewMode", () => {
  it("defaults to live", () => {
    expect(parseOverviewMode(undefined)).toBe("live");
    expect(parseOverviewMode("live")).toBe("live");
    expect(parseOverviewMode("bogus")).toBe("live");
  });

  it("accepts demo", () => {
    expect(parseOverviewMode("demo")).toBe("demo");
  });
});

describe("filterAgents", () => {
  it("searches by name, case-insensitively", () => {
    expect(filterAgents(agents, { query: "sentinel", status: "All", riskBand: "all" }).map((a) => a.id)).toEqual([
      "agent-003",
    ]);
  });

  it("searches by id", () => {
    expect(filterAgents(agents, { query: "agent-002", status: "All", riskBand: "all" }).map((a) => a.id)).toEqual([
      "agent-002",
    ]);
  });

  it("filters by status", () => {
    expect(filterAgents(agents, { query: "", status: "Warning", riskBand: "all" }).map((a) => a.id)).toEqual([
      "agent-003",
    ]);
    expect(filterAgents(agents, { query: "", status: "Online", riskBand: "all" }).map((a) => a.id)).toEqual([
      "agent-001",
      "agent-002",
    ]);
  });

  it("filters by risk band", () => {
    expect(filterAgents(agents, { query: "", status: "All", riskBand: "low" }).map((a) => a.id)).toEqual([
      "agent-001",
      "agent-002",
    ]);
    expect(filterAgents(agents, { query: "", status: "All", riskBand: "medium" }).map((a) => a.id)).toEqual([
      "agent-004",
    ]);
    expect(filterAgents(agents, { query: "", status: "All", riskBand: "high" }).map((a) => a.id)).toEqual([
      "agent-003",
    ]);
  });

  it("combines search, status, and risk band", () => {
    const result = filterAgents(agents, { query: "a", status: "Online", riskBand: "low" });
    expect(result.map((a) => a.id)).toEqual(["agent-001", "agent-002"]);
  });
});

describe("sortAgents", () => {
  it("sorts by risk score high to low and low to high", () => {
    expect(sortAgents(agents, "risk-desc").map((a) => a.id)).toEqual([
      "agent-003",
      "agent-004",
      "agent-001",
      "agent-002",
    ]);
    expect(sortAgents(agents, "risk-asc").map((a) => a.id)).toEqual([
      "agent-002",
      "agent-001",
      "agent-004",
      "agent-003",
    ]);
  });

  it("sorts by last check-in newest and oldest", () => {
    expect(sortAgents(agents, "checkin-desc").map((a) => a.id)).toEqual([
      "agent-002",
      "agent-001",
      "agent-003",
      "agent-004",
    ]);
    expect(sortAgents(agents, "checkin-asc").map((a) => a.id)).toEqual([
      "agent-004",
      "agent-003",
      "agent-001",
      "agent-002",
    ]);
  });

  it("does not mutate the input array", () => {
    const input = agents.slice();
    sortAgents(input, "risk-desc");
    expect(input.map((a) => a.id)).toEqual(["agent-001", "agent-002", "agent-003", "agent-004"]);
  });
});

describe("filterRiskHistoryByRange", () => {
  const history = [
    { date: "2024-07-25", riskScore: 20 },
    { date: "2024-07-31", riskScore: 22 },
    { date: "2026-11-28", riskScore: 30 },
  ];

  it("keeps points inside the range", () => {
    const result = filterRiskHistoryByRange(history, "7d", new Date("2026-11-28T12:00:00Z"));
    expect(result.data).toEqual([{ date: "2026-11-28", riskScore: 30 }]);
    expect(result.fellBackToAllHistory).toBe(false);
  });

  it("falls back to all history with a flag when the range holds no points", () => {
    // Demo history is July 2024; a 30d range from Nov 2026 holds no points.
    const stale = filterRiskHistoryByRange(
      history.slice(0, 2),
      "30d",
      new Date("2026-11-28T12:00:00Z")
    );
    expect(stale.data).toEqual(history.slice(0, 2));
    expect(stale.fellBackToAllHistory).toBe(true);
  });

  it("returns empty without fallback for empty history", () => {
    const result = filterRiskHistoryByRange([], "7d", new Date("2026-11-28T12:00:00Z"));
    expect(result).toEqual({ data: [], fellBackToAllHistory: false });
  });
});
