/**
 * OTLP/protobuf decoding for the OTLP receiver (POST /api/otel/v1/traces).
 *
 * Decodes a binary OTLP/HTTP export (ExportTraceServiceRequest, content
 * type application/x-protobuf) into the SAME JSON-shaped object the
 * existing JSON path parses, so both wire formats flow through the one
 * pure mapping in otlp-mapping.ts (parseOtlpExport). That is what makes
 * the proto path produce byte-for-byte the same events as the JSON path
 * for the same spans: there is only one mapping, fed two ways.
 *
 * Decoding library: protobufjs 7.4.0, chosen because it is maintained,
 * it parses .proto source at runtime (no code-generation step to keep
 * in sync), and it was already in this repo's dependency tree as a
 * transitive dependency of firebase / genkit / OpenTelemetry — adding
 * it as a direct dependency adds no new package to node_modules.
 * The schema comes from the vendored opentelemetry-proto v1.5.0 files
 * under src/lib/otlp-proto/ (trace, common, resource, plus the
 * collector trace service that defines ExportTraceServiceRequest),
 * embedded as strings by scripts/generate-otlp-proto-embed.mjs into
 * otlp-proto-schema.ts. Re-run that script after replacing any .proto.
 *
 * Wire-to-JSON normalisation (the only differences between the decoded
 * message and the protobuf JSON encoding):
 * - traceId / spanId are bytes on the wire, hex strings in JSON.
 * - AnyValue bytesValue is bytes on the wire, base64 in JSON.
 * - fixed64 timestamps decode to decimal strings (longs: String), which
 *   is exactly the protobuf JSON encoding parseOtlpExport already reads.
 * - Status code decodes to its numeric enum value, as in JSON.
 *
 * Malformed bytes throw (protobufjs raises on truncated varints, bad
 * wire types, and trailing garbage); the route turns that into a 400.
 * Bytes that decode cleanly but carry only unknown fields decode to an
 * (effectively) empty export — unknown fields are ignored, per the
 * receiver contract, never rejected.
 */

import protobuf from "protobufjs";

import { OTLP_PROTO_SOURCES } from "@/lib/otlp-proto-schema";

const EXPORT_TYPE_PATH = "opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest";

let cachedType: protobuf.Type | null = null;

function exportType(): protobuf.Type {
  if (cachedType) return cachedType;
  const root = new protobuf.Root();
  // Dependency order: common first, then resource, then trace, then the
  // collector service. protobuf.parse resolves each file's imports
  // against the types already added to this root.
  for (const { source } of OTLP_PROTO_SOURCES) {
    protobuf.parse(source, root);
  }
  root.resolveAll();
  cachedType = root.lookupType(EXPORT_TYPE_PATH);
  return cachedType;
}

/** Is this value a protobufjs-decoded byte array (a list of byte numbers)? */
function isByteArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) && value.every((n) => typeof n === "number" && n >= 0 && n <= 255)
  );
}

function bytesToHex(bytes: number[]): string {
  return Buffer.from(bytes).toString("hex");
}

function bytesToBase64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

/**
 * Walk a decoded message and convert byte arrays to the JSON encoding:
 * traceId/spanId -> lowercase hex, AnyValue bytesValue -> base64.
 * Everything else passes through untouched.
 */
function normalizeBytes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeBytes(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "traceId" || key === "spanId") && isByteArray(entry)) {
      out[key] = bytesToHex(entry);
    } else if (key === "bytesValue" && isByteArray(entry)) {
      out[key] = bytesToBase64(entry);
    } else {
      out[key] = normalizeBytes(entry);
    }
  }
  return out;
}

/**
 * Decode binary OTLP protobuf bytes into the JSON-shaped
 * ExportTraceServiceRequest object parseOtlpExport accepts.
 * Throws on malformed bytes.
 */
export function decodeOtlpProtoExport(bytes: Uint8Array): unknown {
  const decoded = exportType().decode(bytes);
  const plain = exportType().toObject(decoded, {
    longs: String,
    enums: Number,
    bytes: Array,
    defaults: false,
  });
  return normalizeBytes(plain);
}

/**
 * Encode a JSON-shaped ExportTraceServiceRequest into binary OTLP
 * protobuf bytes, using the same type the endpoint decodes with.
 * Used by the tests to build fixture exports from real OTLP structures
 * (never hand-written hex). Accepts the same shapes the decoder
 * produces: hex strings are NOT accepted for bytes fields — pass
 * Uint8Array/Buffer for traceId/spanId, decimal strings for the
 * fixed64 timestamps.
 */
export function encodeOtlpProtoExport(message: unknown): Uint8Array {
  const type = exportType();
  // fromObject first: it converts decimal timestamp strings to Long and
  // Buffers to bytes, which verify() on the raw input would reject.
  const converted = type.fromObject(message as Record<string, unknown>);
  const err = type.verify(converted);
  if (err) throw new Error(`invalid OTLP export message: ${err}`);
  return type.encode(converted).finish();
}
