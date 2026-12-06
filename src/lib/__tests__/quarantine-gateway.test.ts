import { describe, expect, it } from "vitest";
import {
  activateKillSwitch,
  clearKillSwitch,
  getKillSwitch,
  isQuarantined,
} from "@/lib/killswitch";
import { handleToolRequest } from "@/lib/tool-gateway";

const AGENT_ID = `test-quarantine-agent-${Date.now()}`;

describe("killswitch", () => {
  it("activates, reports, and clears quarantine with the reason kept", async () => {
    expect(await isQuarantined(AGENT_ID)).toBe(false);
    const state = await activateKillSwitch(AGENT_ID, "suspected exfiltration");
    expect(state.agentId).toBe(AGENT_ID);
    expect(state.reason).toBe("suspected exfiltration");
    expect(await isQuarantined(AGENT_ID)).toBe(true);
    expect((await getKillSwitch(AGENT_ID))?.reason).toBe("suspected exfiltration");
    await clearKillSwitch(AGENT_ID);
    expect(await isQuarantined(AGENT_ID)).toBe(false);
    expect(await getKillSwitch(AGENT_ID)).toBeUndefined();
  });
});

describe("tool gateway denies a quarantined agent", () => {
  it("denies with the kill-switch reason while quarantined", async () => {
    const agentId = `${AGENT_ID}-gw`;
    await activateKillSwitch(agentId, "test quarantine");
    const result = await handleToolRequest({
      agentId,
      subjectRole: "admin",
      action: "query",
      targetUrl: "https://example.com/api",
    });
    expect(result.decision).toBe("deny");
    expect(result.reason).toMatch(/quarantined/i);
    await clearKillSwitch(agentId);
    expect(await isQuarantined(agentId)).toBe(false);
  });
});
