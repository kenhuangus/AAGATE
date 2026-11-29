import { describe, expect, it } from "vitest";
import {
  assignAlert,
  clearAlertSnooze,
  evaluateAlerts,
  getActiveAlerts,
  getCurrentOperator,
  getSnoozedAlerts,
  getTriageState,
  isAlertSnoozed,
  setAlertAcknowledged,
  setCurrentOperator,
  snoozeAlert,
  storeAlerts,
  type Alert,
} from "@/lib/alert-manager";

const NOW = new Date("2026-11-28T12:00:00.000Z");

function storedAlert(overrides: Partial<Alert> & { id: string }): Alert {
  return {
    ruleId: "risk-over-70",
    ruleName: "Risk score over 70",
    agentId: "triage-agent",
    agentName: "Triage Agent",
    severity: "High",
    message: "Triage Agent risk score is 85, above the 70 threshold.",
    score: 85,
    link: "/agent/triage-agent",
    createdAt: NOW.toISOString(),
    ...overrides,
  };
}

describe("alert triage state", () => {
  it("acknowledges an alert with a timestamp, and clears it on unacknowledge", async () => {
    const acked = await setAlertAcknowledged("triage-ack-1", true, NOW);
    expect(acked.alertId).toBe("triage-ack-1");
    expect(acked.acknowledged).toBe(true);
    expect(acked.acknowledgedAt).toBe(NOW.toISOString());

    const stored = await getTriageState("triage-ack-1");
    expect(stored?.acknowledged).toBe(true);
    expect(stored?.acknowledgedAt).toBe(NOW.toISOString());

    const cleared = await setAlertAcknowledged("triage-ack-1", false, NOW);
    expect(cleared.acknowledged).toBe(false);
    expect(cleared.acknowledgedAt).toBeUndefined();
    expect((await getTriageState("triage-ack-1"))?.acknowledged).toBe(false);
  });

  it("assigns an alert to a trimmed operator name, and clears on a blank name", async () => {
    const assigned = await assignAlert("triage-assign-1", "  Dana  ", NOW);
    expect(assigned.assignedTo).toBe("Dana");
    expect(assigned.assignedAt).toBe(NOW.toISOString());

    const cleared = await assignAlert("triage-assign-1", "   ", NOW);
    expect(cleared.assignedTo).toBeUndefined();
    expect(cleared.assignedAt).toBeUndefined();
    expect((await getTriageState("triage-assign-1"))?.assignedTo).toBeUndefined();
  });

  it("assigning does not change acknowledgement state", async () => {
    await setAlertAcknowledged("triage-assign-2", true, NOW);
    const assigned = await assignAlert("triage-assign-2", "Dana", NOW);
    expect(assigned.acknowledged).toBe(true);
    expect(assigned.assignedTo).toBe("Dana");
  });

  it("snoozes for 1, 4, and 24 hours and rejects other durations", async () => {
    for (const hours of [1, 4, 24] as const) {
      const snoozed = await snoozeAlert(`triage-snooze-${hours}h`, hours, NOW);
      expect(snoozed?.snoozedUntil).toBe(
        new Date(NOW.getTime() + hours * 60 * 60 * 1000).toISOString()
      );
    }
    expect(await snoozeAlert("triage-snooze-bad", 2, NOW)).toBeNull();
    expect(await snoozeAlert("triage-snooze-bad", 0, NOW)).toBeNull();
    expect(await getTriageState("triage-snooze-bad")).toBeNull();
  });

  it("clearing a snooze ends it early; clearing an unknown alert returns null", async () => {
    await snoozeAlert("triage-unsnooze-1", 24, NOW);
    const cleared = await clearAlertSnooze("triage-unsnooze-1");
    expect(cleared?.snoozedUntil).toBeUndefined();
    expect(await clearAlertSnooze("triage-unsnooze-unknown")).toBeNull();
  });

  it("isAlertSnoozed is true while live and false after expiry", () => {
    expect(
      isAlertSnoozed(
        { alertId: "x", acknowledged: false, snoozedUntil: "2026-11-28T13:00:00.000Z" },
        NOW
      )
    ).toBe(true);
    expect(
      isAlertSnoozed(
        { alertId: "x", acknowledged: false, snoozedUntil: "2026-11-28T11:59:59.000Z" },
        NOW
      )
    ).toBe(false);
    expect(isAlertSnoozed({ alertId: "x", acknowledged: false }, NOW)).toBe(false);
    expect(isAlertSnoozed(undefined, NOW)).toBe(false);
  });

  it("snoozed alerts leave the active list and return automatically after expiry", async () => {
    await storeAlerts([
      storedAlert({ id: "triage-list-active", agentId: "triage-list-active-agent" }),
      storedAlert({ id: "triage-list-snoozed", agentId: "triage-list-snoozed-agent" }),
    ]);
    await snoozeAlert("triage-list-snoozed", 4, NOW);

    const active = await getActiveAlerts(NOW);
    const activeIds = active.map((a) => a.id);
    expect(activeIds).toContain("triage-list-active");
    expect(activeIds).not.toContain("triage-list-snoozed");

    const snoozed = await getSnoozedAlerts(NOW);
    expect(snoozed.map((a) => a.id)).toContain("triage-list-snoozed");

    // Five hours later the snooze has expired: the alert is active again.
    const afterExpiry = await getActiveAlerts(new Date("2026-11-28T17:00:00.000Z"));
    expect(afterExpiry.map((a) => a.id)).toContain("triage-list-snoozed");
    expect((await getSnoozedAlerts(new Date("2026-11-28T17:00:00.000Z"))).map((a) => a.id)).not.toContain(
      "triage-list-snoozed"
    );
  });

  it("the current operator persists and trims", async () => {
    expect(await setCurrentOperator("  Dana  ")).toBe("Dana");
    expect(await getCurrentOperator()).toBe("Dana");
    expect(await setCurrentOperator("")).toBe("");
    expect(await getCurrentOperator()).toBe("");
  });
});

describe("snooze suppression of firing", () => {
  const agents = [{ id: "snooze-agent", name: "Snooze Agent", riskScore: 85 }];
  const base = {
    agents,
    events: [],
    killSwitches: [],
    now: NOW,
  };

  it("suppresses a snoozed risk alert while live and fires again after expiry", () => {
    const snoozed = [{ ruleId: "risk-over-70" as const, agentId: "snooze-agent", snoozedUntil: "2026-11-28T13:00:00.000Z" }];
    expect(evaluateAlerts({ ...base, snoozed })).toHaveLength(0);

    const expired = [{ ruleId: "risk-over-70" as const, agentId: "snooze-agent", snoozedUntil: "2026-11-28T11:00:00.000Z" }];
    const fired = evaluateAlerts({ ...base, snoozed: expired });
    expect(fired).toHaveLength(1);
    expect(fired[0].ruleId).toBe("risk-over-70");
  });

  it("a snooze for one agent or rule does not suppress others", () => {
    const snoozed = [{ ruleId: "risk-over-70" as const, agentId: "other-agent", snoozedUntil: "2026-11-28T13:00:00.000Z" }];
    expect(evaluateAlerts({ ...base, snoozed })).toHaveLength(1);

    const heartbeatSnoozed = [
      { ruleId: "no-heartbeat-10m" as const, agentId: "snooze-agent", snoozedUntil: "2026-11-28T13:00:00.000Z" },
    ];
    expect(evaluateAlerts({ ...base, snoozed: heartbeatSnoozed })).toHaveLength(1);
  });

  it("suppresses snoozed heartbeat and kill-switch alerts", () => {
    const stale = [{ id: "snooze-agent", name: "Snooze Agent", riskScore: 10, lastCheckIn: "2026-11-28T11:00:00.000Z" }];
    const heartbeatSnoozed = [
      { ruleId: "no-heartbeat-10m" as const, agentId: "snooze-agent", snoozedUntil: "2026-11-28T13:00:00.000Z" },
    ];
    expect(evaluateAlerts({ agents: stale, events: [], killSwitches: [], now: NOW, snoozed: heartbeatSnoozed })).toHaveLength(0);

    // Fresh heartbeat, so only the kill-switch rule can fire here.
    const fresh = [{ id: "snooze-agent", name: "Snooze Agent", riskScore: 10, lastCheckIn: "2026-11-28T11:55:00.000Z" }];
    const killSnoozed = [
      { ruleId: "kill-switch" as const, agentId: "snooze-agent", snoozedUntil: "2026-11-28T13:00:00.000Z" },
    ];
    expect(
      evaluateAlerts({
        agents: fresh,
        events: [],
        killSwitches: [{ agentId: "snooze-agent", reason: "test", activatedAt: NOW.toISOString() }],
        now: NOW,
        snoozed: killSnoozed,
      })
    ).toHaveLength(0);
  });
});
