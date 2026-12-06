import * as React from "react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AlertTriageInbox } from "@/components/alert-triage-inbox";
import type { Alert, AlertTriageState } from "@/lib/alert-manager";

// The component uses Next's automatic JSX runtime, but vitest's esbuild
// compiles its JSX with the classic runtime (React.createElement). Point
// the global at React so the compiled component resolves it; the
// component itself stays idiomatic and is not changed for the test.
(globalThis as { React?: typeof React }).React = React;

// Render-level check without a DOM: the repo has no jsdom or
// testing-library setup (vitest environment is node), so the component is
// rendered to an HTML string with react-dom/server and the output is
// checked for the triage controls and state.
const noop = () => {};
const handlers = {
  onOperatorSave: vi.fn(),
  onAcknowledge: vi.fn(),
  onAssign: vi.fn(),
  onSnooze: vi.fn(),
  onUnsnooze: vi.fn(),
};

const activeAlert: Alert = {
  id: "risk-over-70:agent-a:2026-11-28T12:00:00.000Z",
  ruleId: "risk-over-70",
  ruleName: "Risk score over 70",
  agentId: "agent-a",
  agentName: "Agent A",
  severity: "High",
  message: "Agent A risk score is 85, above the 70 threshold.",
  score: 85,
  link: "/agent/agent-a",
  createdAt: "2026-11-28T12:00:00.000Z",
};

const ackedAlert: Alert = {
  ...activeAlert,
  id: "risk-over-70:agent-b:2026-11-28T12:00:00.000Z",
  agentId: "agent-b",
  agentName: "Agent B",
  message: "Agent B risk score is 92, above the 70 threshold.",
};

const snoozedAlert: Alert = {
  ...activeAlert,
  id: "risk-over-70:agent-c:2026-11-28T12:00:00.000Z",
  agentId: "agent-c",
  agentName: "Agent C",
  message: "Agent C risk score is 88, above the 70 threshold.",
};

const triage: AlertTriageState[] = [
  {
    alertId: ackedAlert.id,
    acknowledged: true,
    acknowledgedAt: "2026-11-28T12:30:00.000Z",
    assignedTo: "Dana",
    assignedAt: "2026-11-28T12:31:00.000Z",
  },
  {
    alertId: snoozedAlert.id,
    acknowledged: false,
    snoozedUntil: "2099-01-01T00:00:00.000Z",
  },
];

describe("AlertTriageInbox renders triage controls and state", () => {
  it("shows the inbox, operator field, and ack / assign / snooze controls", () => {
    const html = renderToString(
      createElement(AlertTriageInbox, {
        alerts: [activeAlert],
        triage: [],
        operator: "Dana",
        ...handlers,
      })
    );
    expect(html).toContain("Alert triage inbox");
    expect(html).toContain("Current operator");
    expect(html).toContain('value="Dana"');
    expect(html).toContain("Save operator");
    expect(html).toContain("Agent A risk score is 85");
    expect(html).toContain("Acknowledge");
    expect(html).toContain("Assign to me");
    expect(html).toContain("Snooze 1h");
    expect(html).toContain("Snooze 4h");
    expect(html).toContain("Snooze 24h");
    expect(html).toContain("Active alerts");
  });

  it("shows acknowledged and assigned state on the alert", () => {
    const html = renderToString(
      createElement(AlertTriageInbox, {
        alerts: [ackedAlert],
        triage,
        operator: "Dana",
        ...handlers,
      })
    );
    expect(html).toContain("Acknowledged");
    expect(html).toContain("Unacknowledge");
    expect(html).toContain("Assigned to Dana");
    expect(html).toContain("Agent B risk score is 92");
  });

  it("lists snoozed alerts under Snoozed alerts with Unsnooze, not in the active list", () => {
    const html = renderToString(
      createElement(AlertTriageInbox, {
        alerts: [activeAlert, snoozedAlert],
        triage,
        operator: "Dana",
        ...handlers,
      })
    );
    expect(html).toContain("Snoozed alerts");
    expect(html).toContain("Unsnooze");
    expect(html).toContain("Snoozed until");
    const snoozedHeading = html.indexOf(">Snoozed alerts</h3>");
    const snoozedMessage = html.indexOf("Agent C risk score is 88");
    const activeMessage = html.indexOf("Agent A risk score is 85");
    expect(snoozedMessage).toBeGreaterThan(snoozedHeading);
    expect(activeMessage).toBeLessThan(snoozedHeading);
    // The active alert still has snooze buttons; the snoozed one does not
    // get a second set — exactly one "Snooze 1h" per active alert.
    expect(html.match(/Snooze 1h/g)?.length).toBe(1);
  });

  it("shows empty states when there are no alerts", () => {
    const html = renderToString(
      createElement(AlertTriageInbox, {
        alerts: [],
        triage: [],
        operator: "",
        ...handlers,
      })
    );
    expect(html).toContain("No active alerts.");
    expect(html).toContain("No snoozed alerts.");
    expect(html).toContain("Enter an operator name");
  });
});
