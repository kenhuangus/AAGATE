/**
 * SSVC / CISA BOD 26-04 remediation timelines (AIVSS v1.0 Section 7.3,
 * Conformance Level 2), with the AIVSS A2 overlay.
 *
 * The old Track / Attend / Act / Quarantine decision was deleted: it was
 * not the SSVC/BOD model. Outcomes are the published BOD timelines:
 * FSU (Fix on System Upgrade), 60D, 14D, 3D, 3DF (3 days with forensic
 * triage). The A2 overlay advances the recommended timeline one tier
 * (FSU→60D→14D→3D); it never creates 3DF and never shortens an existing
 * 3DF. The unmodified BOD baseline is always reported beside the
 * recommendation.
 *
 * BOD inputs here are a simplified deployer-table approximation of the
 * CERT/CC SSVC table for CISA BOD 26-04 (cisa:DT_BOD2604:1.0.0):
 * exploitation evidence, automatable, technical impact, and public
 * exposure. Missing metadata follows CISA implementation guidance:
 * Automatable no, Technical Impact total until published values exist,
 * which gives 14 days for a publicly exposed asset and Fix on System
 * Upgrade otherwise. For non-CVE agentic findings the same table is an
 * informative analogy (complianceApplicable=false).
 */

import type { EffectClass } from "@/lib/aivss";

export type BodTimeline = "FSU" | "60D" | "14D" | "3D" | "3DF";

export const BOD_TIMELINE_LABELS: Record<BodTimeline, string> = {
  FSU: "Fix on System Upgrade",
  "60D": "60 days",
  "14D": "14 days",
  "3D": "3 days",
  "3DF": "3 days with forensic triage",
};

export type BodInputs = {
  /** Exploitation evidence: active exploitation, public PoC, or none known. */
  exploitation?: "active" | "poc" | "none";
  /** Whether exploitation can be automated (SSVC Automatable). */
  automatable?: boolean;
  /** Technical impact on the system (SSVC Technical Impact). */
  technicalImpact?: "total" | "partial";
  /** Whether the affected asset is publicly exposed. Unknown exposure is treated as internal. */
  exposed?: boolean;
  /** Whether the finding is a CVE in scope of CISA BOD 26-04. False for non-CVE agentic findings. */
  complianceApplicable?: boolean;
};

export type BodDecision = {
  baseline: BodTimeline;
  recommended: BodTimeline;
  a2OverlayApplied: boolean;
  /** Human-readable baseline, e.g. "14 days". */
  baselineLabel: string;
  recommendedLabel: string;
};

const TIMELINE_ORDER: BodTimeline[] = ["FSU", "60D", "14D", "3D"];

/** Advance one tier toward faster remediation. 3DF is never produced or shortened by the overlay. */
export function advanceTimelineOneTier(timeline: BodTimeline): BodTimeline {
  if (timeline === "3DF") return "3DF";
  const index = TIMELINE_ORDER.indexOf(timeline);
  if (index === -1 || index === TIMELINE_ORDER.length - 1) return timeline;
  return TIMELINE_ORDER[index + 1];
}

/**
 * Unmodified BOD baseline from the deployer inputs. Defaults follow the
 * CISA missing-metadata rule: no KEV/exploitation evidence, Automatable no,
 * Technical Impact total — 14 days when publicly exposed, FSU otherwise.
 */
export function bodBaselineFor(inputs: BodInputs = {}): BodTimeline {
  const exploitation = inputs.exploitation ?? "none";
  const automatable = inputs.automatable ?? false;
  const technicalImpact = inputs.technicalImpact ?? "total";
  const exposed = inputs.exposed ?? false;

  if (exploitation === "active" && exposed) {
    // Active exploitation of an exposed asset: fastest track. Forensic
    // triage applies when the attack is automatable with total impact.
    if (automatable && technicalImpact === "total") return "3DF";
    return "3D";
  }
  if (exploitation === "active") return "14D";
  if (exploitation === "poc" && exposed) return "14D";
  if (exploitation === "poc") return "60D";
  // No exploitation evidence: CISA missing-metadata rule.
  if (exposed) return "14D";
  return "FSU";
}

/**
 * BOD baseline plus the AIVSS A2 overlay. When Effect Class is A2, advance
 * the recommended timeline one tier. Never creates 3DF, never shortens 3DF.
 */
export function decideBodTimeline(
  inputs: BodInputs = {},
  effectClass: EffectClass
): BodDecision {
  const baseline = bodBaselineFor(inputs);
  const overlay = effectClass === "A2";
  const recommended = overlay ? advanceTimelineOneTier(baseline) : baseline;
  return {
    baseline,
    recommended,
    a2OverlayApplied: overlay && recommended !== baseline,
    baselineLabel: BOD_TIMELINE_LABELS[baseline],
    recommendedLabel: BOD_TIMELINE_LABELS[recommended],
  };
}

/** Backwards-compatible name for the BOD decision. */
export const decideSsvcBod = decideBodTimeline;

export type SsvcBodInput = BodInputs & { effectClass: EffectClass };
