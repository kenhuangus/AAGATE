import {
  isAlertSnoozed,
  type AlertTriageState,
  type SnoozedAlertRef,
} from "@/lib/alert-triage";

/**
 * Alert rules, evaluation, and in-memory stores (globalThis, never module
 * scope — see telemetry-stream.ts for why). Pure evaluation lives in
 * `evaluateAlerts` and is unit-tested without network or stores.
 *
 * Delivery order is webhook -> Slack -> email (see notifier.ts). Email is
 * never actually sent in this repo: no SMTP is configured, so the email
 * channel records a delivery attempt with status
 * "queued — no SMTP configured" and the UI shows it honestly.
 */

export type AlertRuleId = "risk-over-70" | "kill-switch" | "no-heartbeat-10m";

export type AlertRule = {
  id: AlertRuleId;
  name: string;
  description: string;
  enabled: boolean;
};

export const DEFAULT_ALERT_RULES: AlertRule[] = [
  {
    id: "risk-over-70",
    name: "Risk score over 70",
    description: "Fires when an agent's risk score rises above 70.",
    enabled: true,
  },
  {
    id: "kill-switch",
    name: "Kill switch activated",
    description: "Fires when an agent is quarantined with the kill switch.",
    enabled: true,
  },
  {
    id: "no-heartbeat-10m",
    name: "No heartbeat for 10 minutes",
    description: "Fires when an agent has not sent a heartbeat in 10 minutes.",
    enabled: true,
  },
];

export type AlertMute = {
  agentId: string;
  /** ISO timestamp; mute lasts until then. Omitted = muted indefinitely. */
  until?: string;
};

export type QuietHours = {
  enabled: boolean;
  /** "HH:MM" 24-hour local time. */
  start: string;
  end: string;
};

export const DEFAULT_QUIET_HOURS: QuietHours = {
  enabled: false,
  start: "22:00",
  end: "07:00",
};

export type ChannelConfig = {
  webhookUrl: string;
  slackWebhookUrl: string;
  /** Email is recorded, never sent (no SMTP configured). */
  emailEnabled: boolean;
  emailAddress: string;
};

export const DEFAULT_CHANNEL_CONFIG: ChannelConfig = {
  webhookUrl: "",
  slackWebhookUrl: "",
  emailEnabled: false,
  emailAddress: "",
};

export type Alert = {
  id: string;
  ruleId: AlertRuleId;
  ruleName: string;
  agentId: string;
  agentName: string;
  severity: "Low" | "Medium" | "High" | "Critical";
  message: string;
  /** Agent risk score, when the rule is score-based. */
  score?: number;
  /** SSVC/BOD decision string where one exists, e.g. "14D". */
  ssvcDecision?: string;
  /** Link to the incident or agent page. */
  link: string;
  createdAt: string;
  /** True for a manually triggered test alert. */
  test?: boolean;
};

export type DeliveryStatus =
  | "delivered"
  | "failed"
  | "skipped — no channel configured"
  | "queued — no SMTP configured";

// Triage types and the pure snooze check live in alert-triage.ts (no
// imports, client-safe); the manager re-exports them so existing imports
// from "@/lib/alert-manager" keep working.
export {
  SNOOZE_DURATIONS,
  isAlertSnoozed,
  type AlertTriageState,
  type SnoozeDurationHours,
  type SnoozedAlertRef,
} from "@/lib/alert-triage";

export type DeliveryRecord = {
  id: string;
  alertId: string;
  ruleId: AlertRuleId;
  channel: "webhook" | "slack" | "email" | "none";
  status: DeliveryStatus;
  detail: string;
  attemptedAt: string;
};

export type AlertAgentInput = {
  id: string;
  name: string;
  riskScore: number;
  lastCheckIn?: string;
};

export type KillSwitchInput = {
  agentId: string;
  reason: string;
  activatedAt: string;
};

export type EvaluateAlertsInput = {
  agents: AlertAgentInput[];
  events: { eventType: string; timestamp: string; payload: Record<string, unknown> }[];
  killSwitches: KillSwitchInput[];
  now: Date;
  rules?: AlertRule[];
  mutes?: AlertMute[];
  quietHours?: QuietHours;
  /** SSVC/BOD timeline per agent id, where one has been computed. */
  ssvcDecisions?: Record<string, string>;
  /**
   * Snoozed rule + agent pairs. A pair whose snoozedUntil is still in the
   * future suppresses firing for that rule and agent until it expires;
   * after expiry the alert fires again. Firing rules, thresholds, and
   * quiet hours are unchanged — snooze only skips the listed pairs.
   */
  snoozed?: SnoozedAlertRef[];
};

const NO_HEARTBEAT_MS = 10 * 60 * 1000;

// Quiet-hours times are UTC: using local hours made suppression depend on the
// server's timezone (23:30Z read as 18:30 in EST and did not suppress).
const minutesToTime = (date: Date): string =>
  `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;

function inQuietHours(now: Date, quietHours: QuietHours): boolean {
  if (!quietHours.enabled) return false;
  const current = minutesToTime(now);
  const { start, end } = quietHours;
  if (start <= end) return current >= start && current < end;
  return current >= start || current < end;
}

function isMuted(agentId: string, mutes: AlertMute[], now: Date): boolean {
  return mutes.some((mute) => {
    if (mute.agentId !== agentId) return false;
    if (!mute.until) return true;
    return new Date(mute.until).getTime() > now.getTime();
  });
}

function lastHeartbeatMs(
  events: EvaluateAlertsInput["events"],
  agentId: string
): number | null {
  let latest: number | null = null;
  for (const event of events) {
    if (event.eventType !== "agent.heartbeat") continue;
    const payload = event.payload ?? {};
    const eventAgentId =
      typeof payload.agentId === "string"
        ? payload.agentId
        : (payload.agent as Record<string, unknown> | undefined)?.id;
    if (eventAgentId !== agentId) continue;
    const ms = new Date(event.timestamp).getTime();
    if (!Number.isNaN(ms) && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

export function evaluateAlerts(input: EvaluateAlertsInput): Alert[] {
  const rules = input.rules ?? DEFAULT_ALERT_RULES;
  const enabled = new Map(rules.filter((r) => r.enabled).map((r) => [r.id, r]));
  const mutes = input.mutes ?? [];
  const quietHours = input.quietHours ?? DEFAULT_QUIET_HOURS;
  const now = input.now;
  const nowIso = now.toISOString();

  if (inQuietHours(now, quietHours)) return [];

  // Snoozed rule + agent pairs do not fire while the snooze is live.
  // Expired snoozes are dropped here, so the alert returns automatically.
  const snoozedKeys = new Set(
    (input.snoozed ?? [])
      .filter((s) => new Date(s.snoozedUntil).getTime() > now.getTime())
      .map((s) => `${s.ruleId}:${s.agentId}`)
  );

  const alerts: Alert[] = [];
  const agentById = new Map(input.agents.map((a) => [a.id, a]));

  for (const agent of input.agents) {
    if (isMuted(agent.id, mutes, now)) continue;

    if (
      enabled.has("risk-over-70") &&
      agent.riskScore > 70 &&
      !snoozedKeys.has(`risk-over-70:${agent.id}`)
    ) {
      const decision = input.ssvcDecisions?.[agent.id];
      alerts.push({
        id: `risk-over-70:${agent.id}:${nowIso}`,
        ruleId: "risk-over-70",
        ruleName: "Risk score over 70",
        agentId: agent.id,
        agentName: agent.name,
        severity: agent.riskScore >= 90 ? "Critical" : "High",
        message: `${agent.name} risk score is ${agent.riskScore}, above the 70 threshold.`,
        score: agent.riskScore,
        ...(decision ? { ssvcDecision: decision } : {}),
        link: `/agent/${agent.id}`,
        createdAt: nowIso,
      });
    }

    if (enabled.has("no-heartbeat-10m") && !snoozedKeys.has(`no-heartbeat-10m:${agent.id}`)) {
      const lastBeat =
        lastHeartbeatMs(input.events, agent.id) ??
        (agent.lastCheckIn ? new Date(agent.lastCheckIn).getTime() : null);
      if (lastBeat !== null && now.getTime() - lastBeat > NO_HEARTBEAT_MS) {
        const minutes = Math.floor((now.getTime() - lastBeat) / 60000);
        alerts.push({
          id: `no-heartbeat-10m:${agent.id}:${nowIso}`,
          ruleId: "no-heartbeat-10m",
          ruleName: "No heartbeat for 10 minutes",
          agentId: agent.id,
          agentName: agent.name,
          severity: "Medium",
          message: `${agent.name} has not sent a heartbeat in ${minutes} minutes.`,
          link: `/agent/${agent.id}`,
          createdAt: nowIso,
        });
      }
    }
  }

  if (enabled.has("kill-switch")) {
    for (const killSwitch of input.killSwitches) {
      if (isMuted(killSwitch.agentId, mutes, now)) continue;
      if (snoozedKeys.has(`kill-switch:${killSwitch.agentId}`)) continue;
      const agent = agentById.get(killSwitch.agentId);
      alerts.push({
        id: `kill-switch:${killSwitch.agentId}:${nowIso}`,
        ruleId: "kill-switch",
        ruleName: "Kill switch activated",
        agentId: killSwitch.agentId,
        agentName: agent?.name ?? killSwitch.agentId,
        severity: "High",
        message: `${agent?.name ?? killSwitch.agentId} was quarantined: ${killSwitch.reason}`,
        link: `/agent/${killSwitch.agentId}`,
        createdAt: nowIso,
      });
    }
  }

  return alerts;
}

/* ------------------------------------------------------------------ */
/* In-memory stores (globalThis). Channel URLs are never persisted to  */
/* git or to data-store.json.                                          */
/* ------------------------------------------------------------------ */

const RULES_KEY = "__aagate_alert_rules";
const CHANNELS_KEY = "__aagate_alert_channels";
const MUTES_KEY = "__aagate_alert_mutes";
const QUIET_KEY = "__aagate_alert_quiet_hours";
const DELIVERIES_KEY = "__aagate_alert_deliveries";
const ALERTS_KEY = "__aagate_alerts";
const TRIAGE_KEY = "__aagate_alert_triage";
const OPERATOR_KEY = "__aagate_alert_operator";

type AlertGlobals = {
  [RULES_KEY]?: AlertRule[];
  [CHANNELS_KEY]?: ChannelConfig;
  [MUTES_KEY]?: AlertMute[];
  [QUIET_KEY]?: QuietHours;
  [DELIVERIES_KEY]?: DeliveryRecord[];
  [ALERTS_KEY]?: Alert[];
  [TRIAGE_KEY]?: Record<string, AlertTriageState>;
  [OPERATOR_KEY]?: string;
};

function getRulesStore(): AlertRule[] {
  const store = (globalThis as AlertGlobals)[RULES_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[RULES_KEY] = DEFAULT_ALERT_RULES.map((r) => ({ ...r }));
    return (globalThis as AlertGlobals)[RULES_KEY] as AlertRule[];
  }
  return store;
}

function getChannelsStore(): ChannelConfig {
  const store = (globalThis as AlertGlobals)[CHANNELS_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[CHANNELS_KEY] = { ...DEFAULT_CHANNEL_CONFIG };
    return (globalThis as AlertGlobals)[CHANNELS_KEY] as ChannelConfig;
  }
  return store;
}

function getMutesStore(): AlertMute[] {
  const store = (globalThis as AlertGlobals)[MUTES_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[MUTES_KEY] = [];
    return (globalThis as AlertGlobals)[MUTES_KEY] as AlertMute[];
  }
  return store;
}

function getQuietStore(): QuietHours {
  const store = (globalThis as AlertGlobals)[QUIET_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[QUIET_KEY] = { ...DEFAULT_QUIET_HOURS };
    return (globalThis as AlertGlobals)[QUIET_KEY] as QuietHours;
  }
  return store;
}

function getDeliveriesStore(): DeliveryRecord[] {
  const store = (globalThis as AlertGlobals)[DELIVERIES_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[DELIVERIES_KEY] = [];
    return (globalThis as AlertGlobals)[DELIVERIES_KEY] as DeliveryRecord[];
  }
  return store;
}

function getAlertsStore(): Alert[] {
  const store = (globalThis as AlertGlobals)[ALERTS_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[ALERTS_KEY] = [];
    return (globalThis as AlertGlobals)[ALERTS_KEY] as Alert[];
  }
  return store;
}

function getTriageStore(): Record<string, AlertTriageState> {
  const store = (globalThis as AlertGlobals)[TRIAGE_KEY];
  if (!store) {
    (globalThis as AlertGlobals)[TRIAGE_KEY] = {};
    return (globalThis as AlertGlobals)[TRIAGE_KEY] as Record<string, AlertTriageState>;
  }
  return store;
}

export async function getAlertRules(): Promise<AlertRule[]> {
  return getRulesStore().map((r) => ({ ...r }));
}

export async function getChannelConfig(): Promise<ChannelConfig> {
  return { ...getChannelsStore() };
}

export async function getAlertMutes(): Promise<AlertMute[]> {
  return getMutesStore().map((m) => ({ ...m }));
}

export async function getQuietHours(): Promise<QuietHours> {
  return { ...getQuietStore() };
}

export async function getDeliveries(): Promise<DeliveryRecord[]> {
  return getDeliveriesStore().slice();
}

export async function getStoredAlerts(): Promise<Alert[]> {
  return getAlertsStore().slice();
}

export async function getTriageStates(): Promise<AlertTriageState[]> {
  return Object.values(getTriageStore()).map((t) => ({ ...t }));
}

export async function getTriageState(alertId: string): Promise<AlertTriageState | null> {
  const state = getTriageStore()[alertId];
  return state ? { ...state } : null;
}

/** Write a triage state with no undefined-valued keys left behind. */
function writeTriageState(state: AlertTriageState): AlertTriageState {
  const clean: AlertTriageState = { alertId: state.alertId, acknowledged: state.acknowledged };
  if (state.acknowledgedAt) clean.acknowledgedAt = state.acknowledgedAt;
  if (state.assignedTo) clean.assignedTo = state.assignedTo;
  if (state.assignedAt) clean.assignedAt = state.assignedAt;
  if (state.snoozedUntil) clean.snoozedUntil = state.snoozedUntil;
  getTriageStore()[state.alertId] = clean;
  return { ...clean };
}

export async function setAlertAcknowledged(
  alertId: string,
  acknowledged: boolean,
  now: Date = new Date()
): Promise<AlertTriageState> {
  const current = getTriageStore()[alertId] ?? { alertId, acknowledged: false };
  const next = { ...current, acknowledged };
  if (acknowledged) next.acknowledgedAt = now.toISOString();
  else delete next.acknowledgedAt;
  return writeTriageState(next);
}

/**
 * Assign an alert to an operator (free text). A blank name clears the
 * assignment. Assigning never changes acknowledgement or snooze state.
 */
export async function assignAlert(
  alertId: string,
  operator: string,
  now: Date = new Date()
): Promise<AlertTriageState> {
  const current = getTriageStore()[alertId] ?? { alertId, acknowledged: false };
  const name = operator.trim();
  const next = { ...current };
  if (name) {
    next.assignedTo = name;
    next.assignedAt = now.toISOString();
  } else {
    delete next.assignedTo;
    delete next.assignedAt;
  }
  return writeTriageState(next);
}

/**
 * Snooze an alert for 1, 4, or 24 hours. Returns null for any other
 * duration. The snooze is a timestamp, so expiry needs no cleanup: once
 * `now` passes snoozedUntil the alert is active and fires again.
 */
export async function snoozeAlert(
  alertId: string,
  hours: number,
  now: Date = new Date()
): Promise<AlertTriageState | null> {
  if (hours !== 1 && hours !== 4 && hours !== 24) return null;
  const current = getTriageStore()[alertId] ?? { alertId, acknowledged: false };
  const next = {
    ...current,
    snoozedUntil: new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString(),
  };
  return writeTriageState(next);
}

/** End a snooze early. Returns null when the alert has no triage state. */
export async function clearAlertSnooze(alertId: string): Promise<AlertTriageState | null> {
  const current = getTriageStore()[alertId];
  if (!current) return null;
  const next = { ...current };
  delete next.snoozedUntil;
  return writeTriageState(next);
}

/** Stored alerts that are not currently snoozed — the inbox active list. */
export async function getActiveAlerts(now: Date = new Date()): Promise<Alert[]> {
  const [alerts, triage] = await Promise.all([getStoredAlerts(), getTriageStates()]);
  const byId = new Map(triage.map((t) => [t.alertId, t]));
  return alerts.filter((alert) => !isAlertSnoozed(byId.get(alert.id), now));
}

/** Stored alerts whose snooze is still live. */
export async function getSnoozedAlerts(now: Date = new Date()): Promise<Alert[]> {
  const [alerts, triage] = await Promise.all([getStoredAlerts(), getTriageStates()]);
  const byId = new Map(triage.map((t) => [t.alertId, t]));
  return alerts.filter((alert) => isAlertSnoozed(byId.get(alert.id), now));
}

/** The current operator name for "assign to me", free text, blank by default. */
export async function getCurrentOperator(): Promise<string> {
  return (globalThis as AlertGlobals)[OPERATOR_KEY] ?? "";
}

export async function setCurrentOperator(name: string): Promise<string> {
  const trimmed = name.trim();
  (globalThis as AlertGlobals)[OPERATOR_KEY] = trimmed;
  return trimmed;
}

export async function updateAlertRule(
  ruleId: AlertRuleId,
  patch: Partial<Pick<AlertRule, "enabled">>
): Promise<AlertRule | null> {
  const store = getRulesStore();
  const rule = store.find((r) => r.id === ruleId);
  if (!rule) return null;
  if (typeof patch.enabled === "boolean") rule.enabled = patch.enabled;
  return { ...rule };
}

export async function updateChannelConfig(patch: Partial<ChannelConfig>): Promise<ChannelConfig> {
  const store = getChannelsStore();
  Object.assign(store, patch);
  return { ...store };
}

export async function setAlertMute(mute: AlertMute): Promise<AlertMute[]> {
  const store = getMutesStore();
  const next = [...store.filter((m) => m.agentId !== mute.agentId), mute];
  (globalThis as AlertGlobals)[MUTES_KEY] = next;
  return next.map((m) => ({ ...m }));
}

export async function clearAlertMute(agentId: string): Promise<AlertMute[]> {
  const next = getMutesStore().filter((m) => m.agentId !== agentId);
  (globalThis as AlertGlobals)[MUTES_KEY] = next;
  return next.map((m) => ({ ...m }));
}

export async function updateQuietHours(patch: Partial<QuietHours>): Promise<QuietHours> {
  const store = getQuietStore();
  Object.assign(store, patch);
  return { ...store };
}

export async function recordDelivery(delivery: DeliveryRecord): Promise<DeliveryRecord> {
  getDeliveriesStore().unshift(delivery);
  return delivery;
}

/**
 * Evaluate the current state (live agents, telemetry, kill switches) and
 * return the alerts that fire right now. SSVC/BOD decisions come from
 * incidents where one has been computed.
 *
 * Lives here, not in src/app/api/alerts/route.ts: route files may only
 * export route handlers — an extra export breaks `tsc --noEmit` against
 * the generated .next/types (the same reason buildReportSummary lives in
 * src/lib/reports.ts).
 */
export async function evaluateCurrentAlerts(): Promise<Alert[]> {
  const { getLiveAgents } = await import("@/lib/telemetry-agent-store");
  const { listTelemetry } = await import("@/lib/telemetry-stream");
  const { listKillSwitches } = await import("@/lib/killswitch");
  const { listIncidents } = await import("@/lib/incidents");
  const [agents, events, killSwitches, rules, mutes, quietHours, incidents, storedAlerts, triage] =
    await Promise.all([
      getLiveAgents(),
      listTelemetry(),
      listKillSwitches(),
      getAlertRules(),
      getAlertMutes(),
      getQuietHours(),
      listIncidents(),
      getStoredAlerts(),
      getTriageStates(),
    ]);
  const ssvcDecisions: Record<string, string> = {};
  for (const incident of incidents) {
    if (incident.ssvcDecision) {
      ssvcDecisions[incident.agentId] = incident.ssvcDecision.recommended;
    }
  }
  // A snoozed stored alert suppresses re-firing of the same rule + agent
  // until its snooze expires; expired snoozes are filtered in evaluateAlerts.
  const storedById = new Map(storedAlerts.map((alert) => [alert.id, alert]));
  const snoozed: SnoozedAlertRef[] = [];
  for (const state of triage) {
    if (!state.snoozedUntil) continue;
    const alert = storedById.get(state.alertId);
    if (!alert) continue;
    snoozed.push({ ruleId: alert.ruleId, agentId: alert.agentId, snoozedUntil: state.snoozedUntil });
  }
  return evaluateAlerts({
    agents: agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      riskScore: agent.riskScore,
      lastCheckIn: agent.lastCheckIn,
    })),
    events,
    killSwitches,
    now: new Date(),
    rules,
    mutes,
    quietHours,
    ssvcDecisions,
    snoozed,
  });
}

/** Store alerts, skipping ones already stored for the same rule + agent. */
export async function storeAlerts(alerts: Alert[]): Promise<Alert[]> {
  const store = getAlertsStore();
  const seen = new Set(store.map((a) => `${a.ruleId}:${a.agentId}`));
  const added: Alert[] = [];
  for (const alert of alerts) {
    const key = `${alert.ruleId}:${alert.agentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    store.unshift(alert);
    added.push(alert);
  }
  return added;
}
