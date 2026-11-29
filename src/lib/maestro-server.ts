/**
 * MAESTRO threat model — live wiring (server only). Reads the same
 * stores the prompt-injection, baseline, incident, and policy pages
 * read, and hands them to the pure builder in src/lib/maestro.ts.
 * The page at /maestro and the API route at /api/maestro both read
 * through here, so they agree by construction.
 */

import { buildMaestroThreatModel, type MaestroThreatModel } from "@/lib/maestro";
import { getPromptInjectionFlags } from "@/lib/prompt-injection";
import { getBaselines } from "@/lib/baselines";
import { listIncidents } from "@/lib/incidents";
import { listGovernancePolicies } from "@/lib/governance-policies";

/**
 * Build the MAESTRO threat model from the live stores. When `agentId`
 * is given, only that agent's evidence lights up; policy coverage is
 * system-wide and unfiltered.
 */
export async function getMaestroThreatModelForNow(
  agentId?: string,
  now?: Date
): Promise<MaestroThreatModel> {
  const [injection, baselines, incidents, policies] = await Promise.all([
    getPromptInjectionFlags(),
    getBaselines(),
    listIncidents(),
    listGovernancePolicies(),
  ]);
  return buildMaestroThreatModel({
    injectionFlags: injection.flags,
    driftFlags: baselines.flags,
    incidents,
    policies: policies.map((p) => ({
      id: p.id,
      name: p.name,
      control: p.control,
      enabled: p.enabled,
    })),
    ...(agentId ? { agentId } : {}),
    ...(now ? { now } : {}),
  });
}
