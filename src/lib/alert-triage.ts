/**
 * Pure, client-safe alert triage types and helpers.
 *
 * Lives apart from alert-manager.ts on purpose: the manager imports
 * server-only stores (telemetry-agent-store -> data-store -> "fs"), so a
 * client component must never import it for values. This module has no
 * imports at all, so the inbox component and the manager can share it.
 */

import type { AlertRuleId } from "@/lib/alert-manager";

/**
 * Per-alert triage state for the alert inbox. Stored server-side in the
 * same in-memory globalThis store as the alert rules, mutes, and quiet
 * hours (never localStorage, never git, never data-store.json), so it
 * survives page reloads exactly as long as the other alert settings do —
 * the lifetime of the server process.
 */
export type SnoozeDurationHours = 1 | 4 | 24;

export const SNOOZE_DURATIONS: SnoozeDurationHours[] = [1, 4, 24];

export type AlertTriageState = {
  alertId: string;
  acknowledged: boolean;
  acknowledgedAt?: string;
  assignedTo?: string;
  assignedAt?: string;
  /** ISO timestamp; the alert is snoozed until then. */
  snoozedUntil?: string;
};

/** One snoozed rule + agent pair, for suppressing re-firing. */
export type SnoozedAlertRef = {
  ruleId: AlertRuleId;
  agentId: string;
  snoozedUntil: string;
};

/** True while the snooze is live; false once it expires or was never set. */
export function isAlertSnoozed(state: AlertTriageState | undefined, now: Date): boolean {
  if (!state?.snoozedUntil) return false;
  return new Date(state.snoozedUntil).getTime() > now.getTime();
}
