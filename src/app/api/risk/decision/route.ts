import { NextResponse } from "next/server";

import { advanceTimelineOneTier, BOD_TIMELINE_LABELS, decideBodTimeline, type BodInputs, type BodTimeline } from "@/lib/ssvc";
import type { EffectClass } from "@/lib/aivss";

const EFFECT_CLASSES: ReadonlySet<string> = new Set(["A0", "A1", "A2", "AX"]);
const TIMELINES: ReadonlySet<string> = new Set(["FSU", "60D", "14D", "3D", "3DF"]);

type DecisionPayload = {
  effectClass: EffectClass;
  bod?: BodInputs;
  /** Optional explicit baseline override (e.g. a published BOD baseline). */
  baseline?: BodTimeline;
};

function isValidPayload(value: unknown): value is DecisionPayload {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.effectClass !== "string" || !EFFECT_CLASSES.has(v.effectClass)) return false;
  if (v.baseline !== undefined && (typeof v.baseline !== "string" || !TIMELINES.has(v.baseline))) {
    return false;
  }
  if (v.bod !== undefined && (typeof v.bod !== "object" || v.bod === null)) return false;
  return true;
}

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
    ("exploitation" in payload || "impact" in payload)
  ) {
    return NextResponse.json(
      {
        error:
          "The Track/Attend/Act/Quarantine SSVC decision was replaced by the SSVC/BOD 26-04 timeline model. " +
          "Send { effectClass, bod } instead, e.g. " +
          '{ "effectClass": "A2", "bod": { "exploitation": "poc", "exposed": true } }.',
      },
      { status: 400 }
    );
  }

  if (!isValidPayload(payload)) {
    return NextResponse.json(
      {
        error:
          "Invalid SSVC/BOD input: expected effectClass (A0/A1/A2/AX) and optional bod inputs.",
        hint: 'Example: { "effectClass": "A2", "bod": { "exploitation": "poc", "exposed": true } }',
      },
      { status: 400 }
    );
  }

  // An explicit baseline (e.g. a published BOD baseline) is reported
  // unmodified beside the A2-overlaid recommendation.
  if (payload.baseline) {
    const baseline = payload.baseline;
    const recommended =
      payload.effectClass === "A2" ? advanceTimelineOneTier(baseline) : baseline;
    return NextResponse.json({
      decision: {
        baseline,
        recommended,
        a2OverlayApplied: recommended !== baseline,
        baselineLabel: BOD_TIMELINE_LABELS[baseline],
        recommendedLabel: BOD_TIMELINE_LABELS[recommended],
      },
    });
  }

  const decision = decideBodTimeline(payload.bod ?? {}, payload.effectClass);
  return NextResponse.json({ decision });
}
