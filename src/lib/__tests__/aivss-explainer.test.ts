import { describe, expect, it } from "vitest";
import { explainAivss, explainAivssResult, scoreAivss } from "@/lib/aivss";
import { buildScorecard, scorecardToCsv } from "@/lib/scorecard";
import type { Incident } from "@/lib/incidents";
import type { Agent } from "@/lib/types";

const testAgent = (overrides: Partial<Agent> = {}): Agent => ({
  id: "agent-1",
  name: "Test Agent",
  type: "Autonomous Agent",
  status: "Online",
  riskScore: 10,
  lastCheckIn: "2026-11-23T10:00:00Z",
  model: "Test Model",
  version: "1.0.0",
  riskHistory: [],
  logs: [],
  policies: [],
  ...overrides,
});

const testIncident = (overrides: Partial<Incident> = {}): Incident => ({
  id: "inc-1",
  agentId: "agent-1",
  type: "anomaly",
  severity: "High",
  title: "Test incident",
  summary: "Something odd happened.",
  aivss: null,
  ssvcDecision: null,
  firstSeen: "2026-11-28T12:00:00Z",
  status: "New",
  evidence: { logs: [], signals: [], policyIds: [] },
  notes: [],
  ...overrides,
});

describe("explainAivss — plain-language why this score (AIVSS v1.0 ladder)", () => {
  it("ASI06 (A2 via AP:L): names the first firing rule; no single change lowers the class", () => {
    const e = explainAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" });
    expect(e.effectClass).toBe("A2");
    expect(e.drivers).toEqual(["ap"]);
    expect(e.change).toBeNull();
    expect(e.sentence).toBe(
      "Effect Class is A2 because agentic control propagation is lateral (AP:L), " +
        "and direct language-mediated control (LC:D) with cross-session context persistence (CP:C) " +
        "also meets the A2 rule, so no single metric change lowers the class."
    );
  });

  it("ASI01 low path (A2 via AP:L): the change is AP lateral to contained, reaching A1", () => {
    const e = explainAivss({ cvssBte: 2.1, lc: "D", cp: "S", ap: "L", rh: "N", es: "M" });
    expect(e.effectClass).toBe("A2");
    expect(e.drivers).toEqual(["ap"]);
    expect(e.change).toEqual({
      steps: [{ metric: "ap", from: "L", to: "C" }],
      resultClass: "A1",
      kind: "improve",
    });
    expect(e.sentence).toBe(
      "Effect Class is A2 because agentic control propagation is lateral (AP:L); " +
        "change AP from lateral to contained to reach A1."
    );
  });

  it("EchoLeak (A1 provisional): LC:I drives it; the unknown RH blocks any single change", () => {
    const e = explainAivss({ cvssBte: 7.8, lc: "I", cp: "N", ap: "N", rh: "X", es: "M" });
    expect(e.effectClass).toBe("A1");
    expect(e.drivers).toEqual(["lc"]);
    expect(e.change).toBeNull();
    expect(e.sentence).toBe(
      "Effect Class is A1 because language-mediated control is indirect (LC:I), " +
        "and no single metric change lowers the class: removing the A1 driver leaves " +
        "reward hacking unknown (RH:X), so the class becomes AX."
    );
  });

  it("AX case: names the unknown metric and the class if it is assessed as none", () => {
    const e = explainAivss({ cvssBte: 5.0, lc: "N", cp: "N", ap: "N", rh: "X", es: "N" });
    expect(e.effectClass).toBe("AX");
    expect(e.drivers).toEqual(["rh"]);
    expect(e.change).toEqual({
      steps: [{ metric: "rh", from: "X", to: "N" }],
      resultClass: "A0",
      kind: "assess",
    });
    expect(e.sentence).toBe(
      "Effect Class is AX because reward hacking is unknown (RH:X); " +
        "assess reward hacking, and if it is none, the class becomes A0."
    );
  });

  it("A0 case: lists the assessed values and states A0 is the lowest class", () => {
    const e = explainAivss({ cvssBte: 5.0, lc: "M", cp: "N", ap: "N", rh: "P", es: "N" });
    expect(e.effectClass).toBe("A0");
    expect(e.drivers).toEqual([]);
    expect(e.change).toBeNull();
    expect(e.sentence).toBe(
      "Effect Class is A0 because no metric shows an agentic effect " +
        "(language-mediated control is mediated (LC:M), context persistence is none (CP:N), " +
        "agentic control propagation is none (AP:N), reward hacking is possible (RH:P)); " +
        "A0 is the lowest class, so no change lowers it."
    );
  });

  it("A2 via LC+CP: the smallest change is LC direct to mediated, reaching A1", () => {
    const e = explainAivss({ cvssBte: 5.0, lc: "D", cp: "C", ap: "N", rh: "N", es: "N" });
    expect(e.effectClass).toBe("A2");
    expect(e.drivers).toEqual(["lc", "cp"]);
    expect(e.change).toEqual({
      steps: [{ metric: "lc", from: "D", to: "M" }],
      resultClass: "A1",
      kind: "improve",
    });
    expect(e.sentence).toBe(
      "Effect Class is A2 because direct language-mediated control (LC:D) with " +
        "cross-session context persistence (CP:C); change LC from direct to mediated to reach A1."
    );
  });

  it("A1 via CP session alone: the change is CP session to none, reaching A0", () => {
    const e = explainAivss({ cvssBte: 5.0, lc: "N", cp: "S", ap: "N", rh: "N", es: "N" });
    expect(e.effectClass).toBe("A1");
    expect(e.change).toEqual({
      steps: [{ metric: "cp", from: "S", to: "N" }],
      resultClass: "A0",
      kind: "improve",
    });
    expect(e.sentence).toBe(
      "Effect Class is A1 because context persistence is session (CP:S); " +
        "change CP from session to none to reach A0."
    );
  });

  it("A2 via AP:L alone: AP lateral to none reaches A0, but contained (A1) is the smaller change", () => {
    const e = explainAivss({ cvssBte: 5.0, lc: "N", cp: "N", ap: "L", rh: "N", es: "N" });
    expect(e.change).toEqual({
      steps: [{ metric: "ap", from: "L", to: "C" }],
      resultClass: "A1",
      kind: "improve",
    });
  });

  it("AX with two unknowns names both metrics in the sentence", () => {
    const e = explainAivss({ cvssBte: 5.0, lc: "X", cp: "N", ap: "N", rh: "X", es: "N" });
    expect(e.effectClass).toBe("AX");
    expect(e.drivers).toEqual(["lc", "rh"]);
    expect(e.change?.kind).toBe("assess");
    expect(e.change?.resultClass).toBe("A0");
    expect(e.sentence).toBe(
      "Effect Class is AX because language-mediated control and reward hacking are unknown (LC:X, RH:X); " +
        "assess language-mediated control and reward hacking, and if each is none, the class becomes A0."
    );
  });

  it("ES never changes the explanation: the class and the sentence ignore it", () => {
    const base = { cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" } as const;
    const withWide = explainAivss(base);
    const withUnknownEs = explainAivss({ ...base, es: "X" });
    expect(withUnknownEs.sentence).toBe(withWide.sentence);
    expect(withUnknownEs.effectClass).toBe("A2");
  });

  it("the explanation agrees with the scorer on every fixture", () => {
    const fixtures = [
      { cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" },
      { cvssBte: 2.1, lc: "D", cp: "S", ap: "L", rh: "N", es: "M" },
      { cvssBte: 7.8, lc: "I", cp: "N", ap: "N", rh: "X", es: "M" },
      { cvssBte: 5.0, lc: "N", cp: "N", ap: "N", rh: "X", es: "N" },
      { cvssBte: 5.0, lc: "M", cp: "N", ap: "N", rh: "P", es: "N" },
    ] as const;
    for (const input of fixtures) {
      expect(explainAivss(input).effectClass).toBe(scoreAivss(input).effectClass);
    }
  });

  it("rejects invalid input like the scorer", () => {
    expect(() =>
      explainAivss({ cvssBte: 7.8, lc: "Z" as never, cp: "C", ap: "L", rh: "N", es: "W" })
    ).toThrow(/Invalid AIVSS/);
  });
});

describe("explainAivssResult — explain a scored result from its vector", () => {
  it("round-trips the ASI06 scored result to the same sentence", () => {
    const result = scoreAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" });
    expect(result.vector).toBe("LC:D/CP:C/AP:L/RH:N/ES:W");
    expect(explainAivssResult(result).sentence).toBe(
      explainAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" }).sentence
    );
  });

  it("throws on a vector that is not in scoreAivss format", () => {
    expect(() => explainAivssResult({ cvssBte: 5.0, vector: "not-a-vector" })).toThrow(
      /unparseable vector/
    );
  });
});

describe("scorecard assessed-incident rows carry the explanation inputs", () => {
  it("buildScorecard lists assessed incidents with vector + CVSS-BTE, and the CSV carries the sentence", async () => {
    const a2 = scoreAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" });
    const scorecard = await buildScorecard({
      agents: [testAgent()],
      incidents: [
        testIncident({ id: "s1", title: "ASI06-like", aivss: a2 }),
        testIncident({ id: "s2", title: "Unassessed", aivss: null }),
      ],
      policies: [],
      audit: [],
      killSwitches: [],
      telemetryEvents: [],
      now: new Date("2026-11-28T12:00:00Z"),
    });
    expect(scorecard.assessedIncidents).toHaveLength(1);
    expect(scorecard.assessedIncidents[0]).toMatchObject({
      id: "s1",
      title: "ASI06-like",
      effectClass: "A2",
      aivss: 9.5,
      vector: "LC:D/CP:C/AP:L/RH:N/ES:W",
    });
    expect(explainAivssResult(scorecard.assessedIncidents[0]).sentence).toContain(
      "agentic control propagation is lateral (AP:L)"
    );
    expect(scorecardToCsv(scorecard)).toContain("agentic control propagation is lateral (AP:L)");
  });
});
