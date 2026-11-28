/**
 * Shadow Monitor Approve/Reject decisions. In-memory on globalThis (same
 * reason as the other stores: Next.js bundles split module scope).
 * A rejection keeps production as the expected config — the page says so.
 */

import { addGovernanceEvent } from "@/lib/governance-store";
import type { ConfigDifference } from "@/lib/config-diff";

export type ShadowDecision = {
  id: string;
  decision: "approved" | "rejected";
  agentName: string;
  productionVersion: string;
  shadowVersion: string;
  differenceCount: number;
  decidedAt: string;
};

const GLOBAL_KEY = "__aagate_shadow_decisions";

type ShadowGlobal = {
  [GLOBAL_KEY]?: ShadowDecision[];
};

function getStore(): ShadowDecision[] {
  const store = (globalThis as ShadowGlobal)[GLOBAL_KEY];
  if (!store) {
    (globalThis as ShadowGlobal)[GLOBAL_KEY] = [];
    return (globalThis as ShadowGlobal)[GLOBAL_KEY] as ShadowDecision[];
  }
  return store;
}

export async function listShadowDecisions(): Promise<ShadowDecision[]> {
  return getStore().slice();
}

export async function recordShadowDecision(input: {
  decision: "approved" | "rejected";
  agentName: string;
  productionVersion: string;
  shadowVersion: string;
  differences: ConfigDifference[];
}): Promise<ShadowDecision> {
  const record: ShadowDecision = {
    id: `${input.decision}-${Date.now()}`,
    decision: input.decision,
    agentName: input.agentName,
    productionVersion: input.productionVersion,
    shadowVersion: input.shadowVersion,
    differenceCount: input.differences.length,
    decidedAt: new Date().toISOString(),
  };
  getStore().unshift(record);

  await addGovernanceEvent({
    eventType:
      input.decision === "approved"
        ? "shadow-monitor.approved"
        : "shadow-monitor.rejected",
    eventId: record.id,
    timestamp: record.decidedAt,
    summary:
      input.decision === "approved"
        ? `Shadow config ${input.shadowVersion} approved for ${input.agentName} (${input.differences.length} difference${input.differences.length === 1 ? "" : "s"} over production ${input.productionVersion}).`
        : `Shadow config ${input.shadowVersion} rejected for ${input.agentName}; production ${input.productionVersion} stays the expected config.`,
    severity: input.decision === "approved" ? "Medium" : "Low",
  });

  return record;
}
