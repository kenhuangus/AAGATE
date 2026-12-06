import { NextResponse } from "next/server";

import { diffConfigsFromJson } from "@/lib/config-diff";
import {
  listShadowDecisions,
  recordShadowDecision,
} from "@/lib/shadow-decisions";

export async function GET() {
  const decisions = await listShadowDecisions();
  return NextResponse.json({ decisions });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    productionJson?: string;
    shadowJson?: string;
  };

  if (!body.productionJson || !body.shadowJson) {
    return NextResponse.json(
      { error: "productionJson and shadowJson are required." },
      { status: 400 }
    );
  }

  let differences;
  try {
    differences = diffConfigsFromJson(body.productionJson, body.shadowJson);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid JSON." },
      { status: 400 }
    );
  }

  if (body.action === "diff" || !body.action) {
    return NextResponse.json({ differences });
  }

  if (body.action === "approve" || body.action === "reject") {
    const production = JSON.parse(body.productionJson) as Record<string, unknown>;
    const shadow = JSON.parse(body.shadowJson) as Record<string, unknown>;
    const decision = await recordShadowDecision({
      decision: body.action === "approve" ? "approved" : "rejected",
      agentName: typeof production.name === "string" ? production.name : "unknown",
      productionVersion:
        typeof production.version === "string" ? production.version : "unknown",
      shadowVersion: typeof shadow.version === "string" ? shadow.version : "unknown",
      differences,
    });
    return NextResponse.json({ decision, differences });
  }

  return NextResponse.json(
    { error: "Unknown action. Use diff, approve, or reject." },
    { status: 400 }
  );
}
