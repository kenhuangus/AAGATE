export type TelemetryEvent = {
  eventType: string;
  timestamp: string;
  payload: Record<string, unknown>;
};

/**
 * The in-memory stream lives on globalThis, not in module scope. Next.js
 * bundles each route/page into its own server chunk, so a module-level
 * array is a separate instance per bundle: telemetry published by the ANS
 * route would not reliably reach the overview or agent page bundles. All
 * bundles run in the same Node process, so globalThis is the one store
 * they all share. State is still in-memory and lost on restart.
 */
const GLOBAL_KEY = "__aagate_telemetry_stream";

type TelemetryGlobal = {
  [GLOBAL_KEY]?: TelemetryEvent[];
};

function getStream(): TelemetryEvent[] {
  const stream = (globalThis as TelemetryGlobal)[GLOBAL_KEY];
  if (!stream) {
    (globalThis as TelemetryGlobal)[GLOBAL_KEY] = [];
    return (globalThis as TelemetryGlobal)[GLOBAL_KEY] as TelemetryEvent[];
  }
  return stream;
}

const kafkaRestUrl = process.env.KAFKA_REST_PROXY_URL;

export async function publishTelemetry(event: TelemetryEvent) {
  if (kafkaRestUrl) {
    await fetch(`${kafkaRestUrl}/topics/aagate.telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/vnd.kafka.json.v2+json" },
      body: JSON.stringify({
        records: [{ value: event }],
      }),
    });
    return;
  }

  getStream().push(event);
}

export async function listTelemetry() {
  return getStream().slice().reverse();
}

export async function resetTelemetry() {
  getStream().length = 0;
}
