"use server";

import { revalidatePath } from "next/cache";
import { randomUUID } from "crypto";
import { addGovernanceEvent } from "@/lib/governance-store";
import { activateKillSwitch, clearKillSwitch } from "@/lib/killswitch";

/** Quarantine an agent: activate the kill switch and record a governance event. */
export async function quarantineAgentAction(agentId: string, agentName: string, reason: string) {
  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    throw new Error("A reason is required to quarantine an agent.");
  }
  await activateKillSwitch(agentId, trimmedReason);
  await addGovernanceEvent({
    eventType: "containment.executed",
    eventId: `evt-${randomUUID()}`,
    timestamp: new Date().toISOString(),
    agentId,
    summary: `Agent '${agentName}' quarantined. Reason: ${trimmedReason}`,
    severity: "High",
  });
  revalidatePath("/");
  revalidatePath(`/agent/${agentId}`);
}

/** Restore a quarantined agent and record a governance event. */
export async function restoreAgentAction(agentId: string, agentName: string) {
  await clearKillSwitch(agentId);
  await addGovernanceEvent({
    eventType: "agent.restored",
    eventId: `evt-${randomUUID()}`,
    timestamp: new Date().toISOString(),
    agentId,
    summary: `Agent '${agentName}' restored from quarantine.`,
    severity: "Medium",
  });
  revalidatePath("/");
  revalidatePath(`/agent/${agentId}`);
}
