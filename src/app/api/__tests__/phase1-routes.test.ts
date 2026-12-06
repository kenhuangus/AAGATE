import { describe, expect, it } from "vitest";
import { GET as ansGet, POST as ansPost } from "@/app/api/ans/route";
import { POST as gatewayPost } from "@/app/api/tool-gateway/route";
import { activateKillSwitch, clearKillSwitch } from "@/lib/killswitch";
import { getDemoAgents, getLiveAgents, isMockAgentId } from "@/lib/telemetry-agent-store";

function postJson(route: (request: Request) => Promise<Response>, body: unknown) {
  return route(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("POST /api/ans", () => {
  it("registers an agent and returns its DID and SPIFFE id", async () => {
    const id = `wizard-test-${Date.now()}`;
    const response = await postJson(ansPost, {
      id,
      name: "Wizard Test Agent",
      type: "Autonomous Agent",
      model: "Test-Model",
      version: "1.0.0",
      capabilities: ["summarize"],
      publicKey: "demo-public-key-placeholder: test",
    });
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.record.id).toBe(id);
    expect(payload.record.identity.did).toBe(`did:aagate:${id}`);
    expect(payload.record.identity.spiffeId).toBe(`spiffe://aagate/${id}`);
  });

  it("rejects a registration without id, name, or publicKey", async () => {
    const response = await postJson(ansPost, { name: "No Id" });
    expect(response.status).toBe(400);
  });

  it("lists the registered agent via GET", async () => {
    const id = `wizard-list-${Date.now()}`;
    await postJson(ansPost, {
      id,
      name: "List Check Agent",
      capabilities: [],
      publicKey: "demo-public-key-placeholder: test",
    });
    const response = await ansGet();
    const payload = await response.json();
    expect(payload.agents.map((a: { id: string }) => a.id)).toContain(id);
  });
});

describe("live vs demo agent sources", () => {
  it("demo returns the four mock agents; live excludes them", async () => {
    const demo = await getDemoAgents();
    expect(demo.map((a) => a.id).sort()).toEqual([
      "agent-001",
      "agent-002",
      "agent-003",
      "agent-004",
    ]);
    expect(demo.every((a) => isMockAgentId(a.id))).toBe(true);

    const live = await getLiveAgents();
    expect(live.every((a) => !isMockAgentId(a.id))).toBe(true);
  });

  it("a newly registered agent appears in live, not in demo", async () => {
    const id = `live-check-${Date.now()}`;
    await postJson(ansPost, {
      id,
      name: "Live Check Agent",
      type: "Language Model",
      model: "Check-Model",
      version: "0.1.0",
      capabilities: ["query"],
      publicKey: "demo-public-key-placeholder: test",
    });
    const live = await getLiveAgents();
    const found = live.find((a) => a.id === id);
    expect(found).toBeDefined();
    expect(found?.name).toBe("Live Check Agent");
    expect(found?.model).toBe("Check-Model");
    expect(found?.status).toBe("Online");
    const demo = await getDemoAgents();
    expect(demo.find((a) => a.id === id)).toBeUndefined();
  });
});

describe("POST /api/tool-gateway", () => {
  it("denies a quarantined agent with 403", async () => {
    const agentId = `gw-quarantined-${Date.now()}`;
    await activateKillSwitch(agentId, "route test quarantine");
    const response = await postJson(gatewayPost, {
      agentId,
      subjectRole: "admin",
      action: "query",
      targetUrl: "https://example.com/api",
    });
    expect(response.status).toBe(403);
    const payload = await response.json();
    expect(payload.decision).toBe("deny");
    expect(payload.reason).toMatch(/quarantined/i);
    await clearKillSwitch(agentId);
  });
});
