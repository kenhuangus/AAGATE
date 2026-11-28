import { NextResponse } from "next/server";

import { isValidAivssInput, scoreAivss } from "@/lib/aivss";

const OLD_SHAPE_ERROR =
  "AIVSS v1.0 replaced the numeric exploitation/impact/detectability input. " +
  "Send { cvssBte, lc, cp, ap, rh, es } instead, e.g. " +
  '{ "cvssBte": 7.8, "lc": "D", "cp": "C", "ap": "L", "rh": "N", "es": "W" }.';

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
    ("exploitation" in payload ||
      "impact" in payload ||
      "detectability" in payload)
  ) {
    return NextResponse.json({ error: OLD_SHAPE_ERROR }, { status: 400 });
  }

  if (!isValidAivssInput(payload)) {
    return NextResponse.json(
      {
        error:
          "Invalid AIVSS v1.0 input: expected cvssBte (0-10) and LC/CP/AP/RH/ES categories.",
        hint: OLD_SHAPE_ERROR,
      },
      { status: 400 }
    );
  }

  const result = scoreAivss(payload);
  return NextResponse.json({ result });
}
