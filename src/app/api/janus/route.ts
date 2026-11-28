import { NextResponse } from "next/server";

import { evaluateJanus, isValidJanusInput, type JanusInput } from "@/lib/janus-sma";

export async function POST(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (
    payload &&
    typeof payload === "object" &&
    ("exploitation" in payload || "impact" in payload || "detectability" in payload)
  ) {
    return NextResponse.json(
      {
        error:
          "Janus now takes the AIVSS v1.0 input. Send { agentId, plannedAction, cvssBte, lc, cp, ap, rh, es } instead of numeric exploitation/impact/detectability.",
      },
      { status: 400 }
    );
  }

  if (!isValidJanusInput(payload)) {
    return NextResponse.json(
      {
        error:
          "Invalid Janus input: expected agentId, plannedAction, cvssBte (0-10) and LC/CP/AP/RH/ES categories.",
      },
      { status: 400 }
    );
  }

  const result = await evaluateJanus(payload as JanusInput);
  return NextResponse.json({ result });
}
