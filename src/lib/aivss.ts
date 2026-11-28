/**
 * OWASP AIVSS v1.0 — Agentic AI Vulnerability Scoring System.
 *
 * Lookup model only (Sections 6.6–6.9 of the v1.0 specification). Categorical
 * labels are never converted to numbers and never summed, averaged, or
 * multiplied. The v0.8 arithmetic formula (weighted exploitation/impact/
 * detectability) was deleted, not kept as a fallback.
 *
 * Inputs: CVSS-BTE (FIRST CVSS v4.0 score, 0.0–10.0) plus the five agentic
 * metrics LC / CP / AP / RH / ES. Outputs: Effect Class (A0/A1/A2/AX),
 * Agentic Uplift U (ordinal 0–10, informative only — MUST NOT adjust
 * CVSS-BTE or trigger promotion), final AIVSS, provisional flag, and the
 * min/max class and AIVSS range for unknown (X) evidence.
 */

// --- Metric value types -------------------------------------------------

export type LcValue = "D" | "I" | "M" | "N" | "X"; // direct, indirect, mediated, none, unknown
export type CpValue = "C" | "S" | "N" | "X"; // cross-session, session, none, unknown
export type ApValue = "L" | "C" | "N" | "X"; // lateral, contained, none, unknown
export type RhValue = "D" | "P" | "N" | "X"; // demonstrated, possible, none, unknown
export type EsValue = "W" | "M" | "N" | "X"; // wide, managed, none/narrow, unknown

export type EffectClass = "A0" | "A1" | "A2" | "AX";
export type CvssBand = "None" | "Low" | "Medium" | "High" | "Critical";

export type AivssInput = {
  /** FIRST CVSS v4.0 score (CVSS-BTE), 0.0–10.0. */
  cvssBte: number;
  /** Language-mediated control. */
  lc: LcValue;
  /** Context persistence. */
  cp: CpValue;
  /** Agentic control propagation. */
  ap: ApValue;
  /** Reward hacking. */
  rh: RhValue;
  /** Extension binding surface. */
  es: EsValue;
};

export type AivssResult = {
  cvssBte: number;
  cvssBand: CvssBand;
  /** Agentic Effect Class from the ordered ladder (Section 6.6). */
  effectClass: EffectClass;
  /** Agentic Uplift U, ordinal 0–10; null when ES is X (unknown). Informative only. */
  upliftU: number | null;
  /** Final AIVSS severity from Lookup Table AIVSS (Section 6.8). Never below CVSS-BTE. */
  aivss: number;
  /** True when any of LC/CP/AP/RH is X. Must not be the sole basis for risk acceptance. */
  provisional: boolean;
  /** Ladder evaluated with each X as its least severe value (LC:N, CP:N, AP:N, RH:N). */
  classMin: EffectClass;
  /** Ladder evaluated with each X as its most severe value (LC:D, CP:C, AP:L, RH:D). */
  classMax: EffectClass;
  /** Table AIVSS value for classMin at the same CVSS band. */
  aivssMin: number;
  /** Table AIVSS value for classMax at the same CVSS band. Triage provisional results here. */
  aivssMax: number;
  /** AIVSS vector string (assessed metrics only). */
  vector: string;
};

// --- Validation ---------------------------------------------------------

const LC_VALUES: ReadonlySet<string> = new Set(["D", "I", "M", "N", "X"]);
const CP_VALUES: ReadonlySet<string> = new Set(["C", "S", "N", "X"]);
const AP_VALUES: ReadonlySet<string> = new Set(["L", "C", "N", "X"]);
const RH_VALUES: ReadonlySet<string> = new Set(["D", "P", "N", "X"]);
const ES_VALUES: ReadonlySet<string> = new Set(["W", "M", "N", "X"]);

export function isValidAivssInput(value: unknown): value is AivssInput {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.cvssBte === "number" &&
    Number.isFinite(v.cvssBte) &&
    v.cvssBte >= 0 &&
    v.cvssBte <= 10 &&
    typeof v.lc === "string" && LC_VALUES.has(v.lc) &&
    typeof v.cp === "string" && CP_VALUES.has(v.cp) &&
    typeof v.ap === "string" && AP_VALUES.has(v.ap) &&
    typeof v.rh === "string" && RH_VALUES.has(v.rh) &&
    typeof v.es === "string" && ES_VALUES.has(v.es)
  );
}

// --- CVSS-BTE qualitative band (FIRST, Section 3.3) --------------------

export function cvssBandFor(cvssBte: number): CvssBand {
  if (cvssBte === 0) return "None";
  if (cvssBte <= 3.9) return "Low";
  if (cvssBte <= 6.9) return "Medium";
  if (cvssBte <= 8.9) return "High";
  return "Critical";
}

// --- Effect Class ladder (Section 6.6). First match wins. --------------

export function effectClassFor(
  lc: LcValue,
  cp: CpValue,
  ap: ApValue,
  rh: RhValue
): EffectClass {
  // 1. A2 (Substantial)
  if (ap === "L") return "A2";
  if ((lc === "D" || lc === "I") && cp === "C") return "A2";
  if ((lc === "D" || lc === "I") && rh === "D") return "A2";
  // 2. A1 (Present)
  if (lc === "D" || lc === "I") return "A1";
  if (cp === "S" || cp === "C") return "A1";
  if (ap === "C") return "A1";
  if (rh === "D") return "A1";
  // 3. AX (Insufficient evidence)
  if (lc === "X" || cp === "X" || ap === "X" || rh === "X") return "AX";
  // 4. A0 (None): LC in {M, N}, CP:N, AP:N, RH in {P, N}.
  return "A0";
}

export function isProvisional(
  lc: LcValue,
  cp: CpValue,
  ap: ApValue,
  rh: RhValue
): boolean {
  return lc === "X" || cp === "X" || ap === "X" || rh === "X";
}

// --- Lookup Table U (Section 6.7). Informative only. -------------------
// Rows: A0/AX, A1, A2 with RH != D, A2 with RH == D. Columns: ES N / M / W.
// ES:X => U unknown (null). ES does not affect Effect Class or AIVSS.

const U_TABLE: Record<string, Record<Exclude<EsValue, "X">, number>> = {
  A0: { N: 0, M: 1, W: 2 },
  AX: { N: 0, M: 1, W: 2 },
  A1: { N: 3, M: 5, W: 6 },
  "A2-RH-not-D": { N: 7, M: 8, W: 9 },
  "A2-RH-D": { N: 8, M: 9, W: 10 },
};

export function upliftUFor(
  effectClass: EffectClass,
  rh: RhValue,
  es: EsValue
): number | null {
  if (es === "X") return null;
  const row =
    effectClass === "A2"
      ? rh === "D"
        ? "A2-RH-D"
        : "A2-RH-not-D"
      : effectClass;
  return U_TABLE[row][es];
}

// --- Lookup Table AIVSS (Section 6.8). ----------------------------------
// Cell values for A1/A2 by CVSS band. A0/AX => CVSS-BTE unchanged.
// AIVSS = max(cell, CVSS-BTE). Never interpolate between cells.

const AIVSS_TABLE: Record<CvssBand, { A1: number; A2: number }> = {
  None: { A1: 0.0, A2: 0.0 },
  Low: { A1: 5.5, A2: 7.1 },
  Medium: { A1: 7.5, A2: 8.9 },
  High: { A1: 8.7, A2: 9.5 },
  Critical: { A1: 9.7, A2: 10.0 },
};

export function aivssForBandAndClass(
  cvssBte: number,
  band: CvssBand,
  effectClass: EffectClass
): number {
  if (effectClass === "A0" || effectClass === "AX") return round1(cvssBte);
  const cell = AIVSS_TABLE[band][effectClass];
  return round1(Math.max(cell, cvssBte));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

// --- Full scoring ---------------------------------------------------------

export function scoreAivss(input: AivssInput): AivssResult {
  if (!isValidAivssInput(input)) {
    throw new Error(
      "Invalid AIVSS v1.0 input: expected cvssBte (0-10) and LC/CP/AP/RH/ES categories."
    );
  }
  const cvssBte = round1(input.cvssBte);
  const band = cvssBandFor(cvssBte);
  const effectClass = effectClassFor(input.lc, input.cp, input.ap, input.rh);
  const provisional = isProvisional(input.lc, input.cp, input.ap, input.rh);
  const upliftU = upliftUFor(effectClass, input.rh, input.es);
  const aivss = aivssForBandAndClass(cvssBte, band, effectClass);

  // Unknown handling (Section 6.9): X as least severe for min, most severe for max.
  const minLc: LcValue = input.lc === "X" ? "N" : input.lc;
  const minCp: CpValue = input.cp === "X" ? "N" : input.cp;
  const minAp: ApValue = input.ap === "X" ? "N" : input.ap;
  const minRh: RhValue = input.rh === "X" ? "N" : input.rh;
  const maxLc: LcValue = input.lc === "X" ? "D" : input.lc;
  const maxCp: CpValue = input.cp === "X" ? "C" : input.cp;
  const maxAp: ApValue = input.ap === "X" ? "L" : input.ap;
  const maxRh: RhValue = input.rh === "X" ? "D" : input.rh;
  const classMin = effectClassFor(minLc, minCp, minAp, minRh);
  const classMax = effectClassFor(maxLc, maxCp, maxAp, maxRh);
  const aivssMin = aivssForBandAndClass(cvssBte, band, classMin);
  const aivssMax = aivssForBandAndClass(cvssBte, band, classMax);

  return {
    cvssBte,
    cvssBand: band,
    effectClass,
    upliftU,
    aivss,
    provisional,
    classMin,
    classMax,
    aivssMin,
    aivssMax,
    vector: `LC:${input.lc}/CP:${input.cp}/AP:${input.ap}/RH:${input.rh}/ES:${input.es}`,
  };
}
