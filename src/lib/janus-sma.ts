import { scoreAivss, type AivssInput, type AivssResult } from "@/lib/aivss";
import { decideBodTimeline, type BodDecision, type BodInputs } from "@/lib/ssvc";
import { activateKillSwitch } from "@/lib/killswitch";

export type JanusInput = {
  agentId: string;
  plannedAction: string;
  /** CVSS-BTE (FIRST CVSS v4.0 score, 0.0–10.0) for the assessed path. */
  cvssBte: number;
  lc: AivssInput["lc"];
  cp: AivssInput["cp"];
  ap: AivssInput["ap"];
  rh: AivssInput["rh"];
  es: AivssInput["es"];
  /** Optional SSVC/BOD deployer inputs; defaults follow the CISA missing-metadata rule. */
  bod?: BodInputs;
};

export type JanusResult = {
  aivss: AivssResult;
  /** Backwards-compatible flat score (the final AIVSS value). */
  aivssScore: number;
  bod: BodDecision;
  enforcement: "allow" | "kill_switch";
  reason: string;
};

export function isValidJanusInput(value: unknown): value is JanusInput {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.agentId !== "string" || !v.agentId) return false;
  if (typeof v.plannedAction !== "string" || !v.plannedAction) return false;
  // Reject the old numeric shape explicitly.
  if ("exploitation" in v || "impact" in v || "detectability" in v) return false;
  try {
    scoreAivss({
      cvssBte: v.cvssBte as number,
      lc: v.lc as AivssInput["lc"],
      cp: v.cp as AivssInput["cp"],
      ap: v.ap as AivssInput["ap"],
      rh: v.rh as AivssInput["rh"],
      es: v.es as AivssInput["es"],
    });
    return true;
  } catch {
    return false;
  }
}

export async function evaluateJanus(input: JanusInput): Promise<JanusResult> {
  const aivss = scoreAivss({
    cvssBte: input.cvssBte,
    lc: input.lc,
    cp: input.cp,
    ap: input.ap,
    rh: input.rh,
    es: input.es,
  });

  const bod = decideBodTimeline(input.bod ?? {}, aivss.effectClass);

  // Enforcement: kill switch when Effect Class is A2 (Substantial agentic
  // effect), otherwise allow. The BOD timeline is the remediation deadline,
  // not the enforcement trigger.
  if (aivss.effectClass === "A2") {
    await activateKillSwitch(
      input.agentId,
      `Janus SMA flagged A2 agentic effect (AIVSS ${aivss.aivss}, ${aivss.vector}).`
    );
    return {
      aivss,
      aivssScore: aivss.aivss,
      bod,
      enforcement: "kill_switch",
      reason: `Effect Class A2 (Substantial). Kill switch activated. Remediate within ${bod.recommendedLabel} (BOD baseline ${bod.baselineLabel}).`,
    };
  }

  return {
    aivss,
    aivssScore: aivss.aivss,
    bod,
    enforcement: "allow",
    reason: `Effect Class ${aivss.effectClass}. No kill switch. Remediate within ${bod.recommendedLabel} (BOD baseline ${bod.baselineLabel}).`,
  };
}
