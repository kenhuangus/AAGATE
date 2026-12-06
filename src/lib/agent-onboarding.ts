/**
 * Helpers for the onboarding wizard (Phase 1.1).
 *
 * Identity proofing is deferred security work, so a user who leaves the
 * public-key field blank gets a clearly-labelled demo placeholder instead
 * of a real key. Nothing here pretends to verify an agent's identity.
 */

export const DEMO_PUBLIC_KEY_PLACEHOLDER =
  "demo-public-key-placeholder: no real key supplied; identity proofing is deferred";

export function slugifyName(name: string): string {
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
  for (const byte of bytes) {
    suffix += chars[byte % chars.length];
  }
  return suffix;
}

/** Agent id from a name slug plus a short random suffix, e.g. `my-agent-x7k2q9`. */
export function buildAgentId(name: string): string {
  return `${slugifyName(name)}-${randomSuffix()}`;
}

/** Split a comma-separated capabilities field into a clean string array. */
export function parseCapabilities(input: string): string[] {
  return input
    .split(",")
    .map((capability) => capability.trim())
    .filter((capability) => capability.length > 0);
}

/** Use the supplied public key, or the labelled demo placeholder when blank. */
export function resolvePublicKey(input: string): { publicKey: string; isDemoPlaceholder: boolean } {
  const trimmed = input.trim();
  if (trimmed.length > 0) {
    return { publicKey: trimmed, isDemoPlaceholder: false };
  }
  return { publicKey: DEMO_PUBLIC_KEY_PLACEHOLDER, isDemoPlaceholder: true };
}
