import { listTelemetry } from "@/lib/telemetry-stream";
import {
  buildDependencyGraph,
  type AgentEnrichment,
  type DependencyGraph,
} from "@/lib/dependency-graph";

/**
 * Live graph (SERVER ONLY — never import this from a client component).
 * The same pure builder over the current telemetry stream, with node
 * status enriched from the live stores. It lives in its own module
 * because the client graph component imports computeBlastRadius from
 * the pure lib, and any server-only import (telemetry-agent-store,
 * data-store, fs) in that module would break the client bundle.
 */
export async function getDependencyGraph(): Promise<DependencyGraph> {
  const events = await listTelemetry();
  const enrichment = new Map<string, AgentEnrichment>();

  // Each enrichment source is a scan of the same stream; a failure in
  // one must not lose the graph, so each is guarded separately.
  try {
    const { getLiveAgents } = await import("@/lib/telemetry-agent-store");
    for (const agent of await getLiveAgents()) {
      enrichment.set(agent.id, {
        ...enrichment.get(agent.id),
        name: agent.name,
        riskScore: agent.riskScore,
        status: agent.status,
      });
    }
  } catch {
    // Graph still builds from raw telemetry; status fields stay null.
  }

  try {
    const { listKillSwitches } = await import("@/lib/killswitch");
    for (const entry of await listKillSwitches()) {
      enrichment.set(entry.agentId, {
        ...enrichment.get(entry.agentId),
        quarantined: true,
      });
    }
  } catch {
    // Quarantine flags stay false.
  }

  try {
    const { getBaselines } = await import("@/lib/baselines");
    const { baselines, flags } = await getBaselines();
    for (const baseline of baselines) {
      enrichment.set(baseline.agentId, {
        ...enrichment.get(baseline.agentId),
        baselineState: baseline.state,
      });
    }
    for (const flag of flags) {
      if (flag.acknowledged) continue;
      const current = enrichment.get(flag.agentId) ?? {};
      enrichment.set(flag.agentId, {
        ...current,
        driftFlagCount: (current.driftFlagCount ?? 0) + 1,
      });
    }
  } catch {
    // Baseline fields stay null / zero.
  }

  try {
    const { getPromptInjectionFlags } = await import("@/lib/prompt-injection");
    const { flags } = await getPromptInjectionFlags();
    for (const flag of flags) {
      if (flag.dismissed) continue;
      const current = enrichment.get(flag.agentId) ?? {};
      enrichment.set(flag.agentId, {
        ...current,
        injectionFlagCount: (current.injectionFlagCount ?? 0) + 1,
      });
    }
  } catch {
    // Injection counts stay zero.
  }

  return buildDependencyGraph(events, enrichment);
}
