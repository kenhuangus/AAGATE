import { NextResponse } from "next/server";

import { getMaestroThreatModelForNow } from "@/lib/maestro-server";

/**
 * GET /api/maestro — the MAESTRO threat model as JSON.
 * GET /api/maestro?agentId=<id> — the same model with only that
 * agent's evidence lighting up; policy coverage is system-wide and
 * unfiltered. An agent with no evidence returns all seven layers
 * with nothing observed, not a 404: absence of evidence is the
 * finding.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const agentId = url.searchParams.get("agentId") ?? undefined;
  const model = await getMaestroThreatModelForNow(agentId);
  return NextResponse.json(model);
}
