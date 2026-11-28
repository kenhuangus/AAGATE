import { getAgents, getAgentById } from "@/lib/data-store";
import { listTelemetry } from "@/lib/telemetry-stream";
import type { Agent } from "@/lib/types";
import { agents as mockAgents } from "@/lib/mock-data";
import {
  deriveAgentFromTelemetry,
  filterTelemetryForAgent,
} from "@/lib/telemetry-scoring";

/** Ids of the four demo agents shipped in mock data. */
export const MOCK_AGENT_IDS = new Set(mockAgents.map((agent) => agent.id));

export function isMockAgentId(agentId: string): boolean {
  return MOCK_AGENT_IDS.has(agentId);
}

type AgentSeed = Omit<Agent, "riskScore" | "riskHistory" | "logs" | "status" | "lastCheckIn"> &
  Partial<Pick<Agent, "riskScore" | "riskHistory" | "logs" | "status" | "lastCheckIn">>;

const buildAgentFromTelemetry = (
  seed: AgentSeed,
  telemetryEvents: ReturnType<typeof filterTelemetryForAgent>
): Agent => {
  const derived = deriveAgentFromTelemetry(seed.riskScore ?? 10, telemetryEvents);
  return {
    ...seed,
    riskScore: derived.riskScore,
    riskHistory: derived.riskHistory.length > 0 ? derived.riskHistory : seed.riskHistory ?? [],
    logs: derived.logs.length > 0 ? derived.logs : seed.logs ?? [],
    status: derived.status ?? seed.status ?? "Online",
    lastCheckIn: derived.lastCheckIn ?? seed.lastCheckIn ?? new Date().toISOString(),
  };
};

const buildAgentSeedFromRegistration = (payload: Record<string, unknown>): AgentSeed | null => {
  const agent = payload.agent;
  if (!agent || typeof agent !== "object") {
    return null;
  }
  const agentRecord = agent as Record<string, unknown>;
  if (
    typeof agentRecord.id !== "string" ||
    typeof agentRecord.name !== "string" ||
    typeof agentRecord.type !== "string" ||
    typeof agentRecord.model !== "string" ||
    typeof agentRecord.version !== "string"
  ) {
    return null;
  }

  return {
    id: agentRecord.id,
    name: agentRecord.name,
    type: agentRecord.type as Agent["type"],
    model: agentRecord.model,
    version: agentRecord.version,
    policies: Array.isArray(agentRecord.policies)
      ? (agentRecord.policies as string[])
      : [],
  };
};

export async function getTelemetryAgents(): Promise<Agent[]> {
  const [baseAgents, telemetryEvents] = await Promise.all([
    getAgents(),
    listTelemetry(),
  ]);

  const agentsById = new Map<string, AgentSeed>();

  baseAgents.forEach((agent) => {
    agentsById.set(agent.id, agent);
  });

  telemetryEvents.forEach((event) => {
    if (event.eventType === "agent.registered") {
      const seed = buildAgentSeedFromRegistration(event.payload);
      if (seed && !agentsById.has(seed.id)) {
        agentsById.set(seed.id, seed);
      }
    }
  });

  return Array.from(agentsById.values()).map((seed) => {
    const agentTelemetry = filterTelemetryForAgent(telemetryEvents, seed.id);
    return buildAgentFromTelemetry(seed, agentTelemetry);
  });
}

export async function getTelemetryAgentById(agentId: string): Promise<Agent | undefined> {
  const [baseAgent, telemetryEvents] = await Promise.all([
    getAgentById(agentId),
    listTelemetry(),
  ]);

  let seed: AgentSeed | undefined = baseAgent;
  if (!seed) {
    const registration = telemetryEvents.find((event) => {
      if (event.eventType !== "agent.registered") {
        return false;
      }
      const payload = event.payload as Record<string, unknown>;
      const registered = buildAgentSeedFromRegistration(payload);
      return registered?.id === agentId;
    });
    if (registration) {
      seed = buildAgentSeedFromRegistration(registration.payload) ?? undefined;
    }
  }

  if (!seed) {
    return undefined;
  }

  const agentTelemetry = filterTelemetryForAgent(telemetryEvents, seed.id);
  return buildAgentFromTelemetry(seed, agentTelemetry);
}

/**
 * Seed for an agent that shows up in telemetry without an ANS registration
 * (for example a heartbeat). The agent id doubles as the display name until
 * the agent registers with a real name.
 */
const buildAgentSeedFromTelemetryEvent = (
  event: { payload: Record<string, unknown> }
): AgentSeed | null => {
  const payload = event.payload;
  const agent = payload.agent;
  if (agent && typeof agent === "object") {
    const seed = buildAgentSeedFromRegistration(payload);
    if (seed) return seed;
    const agentRecord = agent as Record<string, unknown>;
    if (typeof agentRecord.id === "string") {
      return {
        id: agentRecord.id,
        name: typeof agentRecord.name === "string" ? agentRecord.name : agentRecord.id,
        type: "Autonomous Agent",
        model: typeof agentRecord.model === "string" ? agentRecord.model : "unknown",
        version: typeof agentRecord.version === "string" ? agentRecord.version : "unknown",
        policies: [],
      };
    }
    return null;
  }
  if (typeof payload.agentId === "string") {
    return {
      id: payload.agentId,
      name: payload.agentId,
      type: "Autonomous Agent",
      model: "unknown",
      version: "unknown",
      policies: [],
    };
  }
  return null;
};

const buildAgentsFromSeeds = (
  seeds: Map<string, AgentSeed>,
  telemetryEvents: Awaited<ReturnType<typeof listTelemetry>>
): Agent[] =>
  Array.from(seeds.values()).map((seed) => {
    const agentTelemetry = filterTelemetryForAgent(telemetryEvents, seed.id);
    return buildAgentFromTelemetry(seed, agentTelemetry);
  });

/**
 * Live agents only: ANS-registered agents plus agents derived from
 * telemetry. Mock agents (the four demo agents in mock data) never appear
 * here, even though they live in the data store.
 */
export async function getLiveAgents(): Promise<Agent[]> {
  const telemetryEvents = await listTelemetry();
  const seeds = new Map<string, AgentSeed>();

  telemetryEvents.forEach((event) => {
    if (event.eventType === "agent.registered") {
      const seed = buildAgentSeedFromRegistration(event.payload);
      if (seed && !isMockAgentId(seed.id) && !seeds.has(seed.id)) {
        seeds.set(seed.id, seed);
      }
    }
  });

  telemetryEvents.forEach((event) => {
    const seed = buildAgentSeedFromTelemetryEvent(event);
    if (seed && !isMockAgentId(seed.id) && !seeds.has(seed.id)) {
      seeds.set(seed.id, seed);
    }
  });

  return buildAgentsFromSeeds(seeds, telemetryEvents);
}

/** Demo agents only: the four mock agents, enriched with any telemetry. */
export async function getDemoAgents(): Promise<Agent[]> {
  const telemetryEvents = await listTelemetry();
  const seeds = new Map<string, AgentSeed>();
  mockAgents.forEach((agent) => {
    seeds.set(agent.id, agent);
  });
  return buildAgentsFromSeeds(seeds, telemetryEvents);
}
