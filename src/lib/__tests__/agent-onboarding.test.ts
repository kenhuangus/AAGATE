import { describe, expect, it } from "vitest";
import {
  buildAgentId,
  DEMO_PUBLIC_KEY_PLACEHOLDER,
  parseCapabilities,
  resolvePublicKey,
  slugifyName,
} from "@/lib/agent-onboarding";

describe("slugifyName", () => {
  it("lowercases and hyphenates", () => {
    expect(slugifyName("Report Summarizer")).toBe("report-summarizer");
    expect(slugifyName("  My_Agent v2! ")).toBe("my-agent-v2");
  });

  it("falls back to 'agent' for empty or symbol-only names", () => {
    expect(slugifyName("")).toBe("agent");
    expect(slugifyName("!!!")).toBe("agent");
  });
});

describe("buildAgentId", () => {
  it("builds a slug plus a short random suffix", () => {
    const id = buildAgentId("Report Summarizer");
    expect(id).toMatch(/^report-summarizer-[a-z0-9]{6}$/);
  });

  it("produces different ids for the same name", () => {
    expect(buildAgentId("Janus")).not.toBe(buildAgentId("Janus"));
  });
});

describe("parseCapabilities", () => {
  it("splits on commas and drops blanks", () => {
    expect(parseCapabilities("summarize, query,, translate ")).toEqual([
      "summarize",
      "query",
      "translate",
    ]);
    expect(parseCapabilities("")).toEqual([]);
  });
});

describe("resolvePublicKey", () => {
  it("keeps a supplied key and marks it as real", () => {
    const result = resolvePublicKey("  ssh-ed25519 AAAA…  ");
    expect(result).toEqual({ publicKey: "ssh-ed25519 AAAA…", isDemoPlaceholder: false });
  });

  it("returns the labelled demo placeholder for a blank key", () => {
    const result = resolvePublicKey("   ");
    expect(result.isDemoPlaceholder).toBe(true);
    expect(result.publicKey).toBe(DEMO_PUBLIC_KEY_PLACEHOLDER);
    expect(result.publicKey).toContain("demo");
  });
});
