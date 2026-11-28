/**
 * AAGATE agent SDK (TypeScript).
 *
 * One HTTP request per call to the existing /api/ans and /api/telemetry
 * routes. No dependencies: the SDK uses the global fetch. Nothing starts
 * on import — call `startHeartbeat()` explicitly.
 *
 * Payload builders are pure functions so they can be tested without a
 * network. `AagateClient` wraps them with the HTTP calls.
 */

export const DEMO_PUBLIC_KEY_PLACEHOLDER =
  "demo-public-key-placeholder: no real key supplied; identity proofing is deferred";

export type RegisterInput = {
  name: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  /** Optional public key; a clearly-labelled demo placeholder is used when omitted. */
  publicKey?: string;
};

export type RegistrationPayload = {
  id: string;
  name: string;
  type: string;
  model: string;
  version: string;
  capabilities: string[];
  publicKey: string;
};

export type TelemetryPayload = Record<string, unknown>;

export type TelemetryEventInput = {
  eventType: string;
  timestamp: string;
  payload: TelemetryPayload;
};

export type ReportToolCallInput = {
  tool: string;
  target: string;
  result: string;
};

export type ReportEventInput = {
  /** "anomaly" -> agent.anomaly.detected; "policy-violation" -> policy.violation */
  type: "anomaly" | "policy-violation";
  severity: "Low" | "Medium" | "High" | "Critical";
  message: string;
};

function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agent";
}

function randomSuffix(length = 6): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let suffix = "";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  for (const byte of bytes) suffix += chars[byte % chars.length];
  return suffix;
}

export function buildAgentId(name: string): string {
  return `${slugify(name)}-${randomSuffix()}`;
}

/** Pure: registration payload for POST /api/ans. */
export function buildRegistrationPayload(input: RegisterInput): RegistrationPayload {
  return {
    id: buildAgentId(input.name),
    name: input.name.trim(),
    type: "Autonomous Agent",
    model: input.model?.trim() || "unknown",
    version: input.version?.trim() || "unknown",
    capabilities: input.capabilities ?? [],
    publicKey: input.publicKey?.trim() || DEMO_PUBLIC_KEY_PLACEHOLDER,
  };
}

/** Pure: heartbeat telemetry event. */
export function buildHeartbeatEvent(
  agentId: string,
  message = "Agent heartbeat."
): TelemetryEventInput {
  return {
    eventType: "agent.heartbeat",
    timestamp: new Date().toISOString(),
    payload: { agentId, message, level: "INFO" },
  };
}

/** Pure: tool-invocation telemetry event. */
export function buildToolCallEvent(
  agentId: string,
  input: ReportToolCallInput
): TelemetryEventInput {
  return {
    eventType: "tool.invocation",
    timestamp: new Date().toISOString(),
    payload: {
      agentId,
      tool: input.tool,
      target: input.target,
      result: input.result,
      message: `Tool ${input.tool} called on ${input.target}: ${input.result}.`,
      level: "INFO",
    },
  };
}

/** Pure: anomaly / policy-violation telemetry event. */
export function buildReportEvent(
  agentId: string,
  input: ReportEventInput
): TelemetryEventInput {
  const eventType =
    input.type === "policy-violation" ? "policy.violation" : "agent.anomaly.detected";
  return {
    eventType,
    timestamp: new Date().toISOString(),
    payload: {
      agentId,
      severity: input.severity,
      message: input.message,
      level: input.severity === "Low" ? "INFO" : input.severity === "Medium" ? "WARN" : "ERROR",
    },
  };
}

export type ClientConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". No trailing slash. */
  baseUrl: string;
  /** Agent id from registration. Set after register() or passed in directly. */
  agentId?: string;
};

export type RegistrationResult = {
  agentId: string;
  dashboardUrl: string;
  did: string;
  spiffeId: string;
};

export class AagateClient {
  readonly baseUrl: string;
  agentId?: string;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.agentId = config.agentId;
  }

  private requireAgentId(): string {
    if (!this.agentId) throw new Error("No agent id: call register() first or pass agentId.");
    return this.agentId;
  }

  private async postTelemetry(event: TelemetryEventInput): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
    if (!response.ok) {
      throw new Error(`Telemetry POST failed with ${response.status}.`);
    }
  }

  /** Register the agent and print its id plus the dashboard link. */
  async register(input: RegisterInput): Promise<RegistrationResult> {
    const payload = buildRegistrationPayload(input);
    const response = await fetch(`${this.baseUrl}/api/ans`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(`Registration failed with ${response.status}.`);
    }
    const data = (await response.json()) as {
      record: { id: string; identity: { did: string; spiffeId: string } };
    };
    this.agentId = data.record.id;
    const result: RegistrationResult = {
      agentId: data.record.id,
      dashboardUrl: `${this.baseUrl}/agent/${data.record.id}`,
      did: data.record.identity.did,
      spiffeId: data.record.identity.spiffeId,
    };
    console.log(`Agent registered: ${result.agentId}`);
    console.log(`Dashboard: ${result.dashboardUrl}`);
    return result;
  }

  async heartbeat(message?: string): Promise<void> {
    await this.postTelemetry(buildHeartbeatEvent(this.requireAgentId(), message));
  }

  /**
   * POST a pre-built telemetry event. Used by adapters (e.g. the Anthropic
   * hooks adapter) that build event shapes the core builders do not cover,
   * such as `tool.decision`.
   */
  async sendTelemetryEvent(event: TelemetryEventInput): Promise<void> {
    await this.postTelemetry(event);
  }

  /**
   * Send a heartbeat every `intervalMs` (default 60,000). Returns a stop
   * function. Does not start on import or on construction.
   */
  startHeartbeat(intervalMs = 60_000): () => void {
    const timer = setInterval(() => {
      this.heartbeat().catch((err) => {
        console.error("Heartbeat failed:", err instanceof Error ? err.message : err);
      });
    }, intervalMs);
    if (typeof timer === "object" && "unref" in timer) {
      (timer as { unref(): void }).unref();
    }
    return () => clearInterval(timer);
  }

  async reportToolCall(input: ReportToolCallInput): Promise<void> {
    await this.postTelemetry(buildToolCallEvent(this.requireAgentId(), input));
  }

  async reportEvent(input: ReportEventInput): Promise<void> {
    await this.postTelemetry(buildReportEvent(this.requireAgentId(), input));
  }
}
