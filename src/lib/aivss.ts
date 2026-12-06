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

// --- Plain-language score explanation (UX feature 1) ---------------------
// explainAivss derives one sentence from the same inputs as scoreAivss:
// it names the ladder rule that fired first and the single metric change
// that lowers the Effect Class. It never scores anything new and never
// computes with numbers: the "what class results" for a candidate change
// is the same effectClassFor ladder re-evaluated with one metric changed
// to a less severe value. ES never affects the Effect Class, so it never
// appears in the sentence. CVSS-BTE and its band set the AIVSS number
// through Lookup Table AIVSS, not the class, so they do not appear either.

export type AivssMetricKey = "lc" | "cp" | "ap" | "rh";

export type AivssExplanationChange = {
  /** One step per entry: "improve" has exactly one, "assess" one per unknown metric. */
  steps: Array<{ metric: AivssMetricKey; from: string; to: string }>;
  /** Effect Class after the change. */
  resultClass: EffectClass;
  /**
   * "improve" lowers the class by changing a known value;
   * "assess" resolves unknown (X) evidence to its least severe value.
   */
  kind: "improve" | "assess";
};

export type AivssExplanation = {
  effectClass: EffectClass;
  /** Metrics that drove the class, in ladder-rule order. Empty for A0. */
  drivers: AivssMetricKey[];
  /** Single metric change that lowers the class, or null when none exists. */
  change: AivssExplanationChange | null;
  /** One plain-language sentence: the reason plus the change. */
  sentence: string;
};

const METRIC_NAMES: Record<AivssMetricKey, string> = {
  lc: "language-mediated control",
  cp: "context persistence",
  ap: "agentic control propagation",
  rh: "reward hacking",
};

const METRIC_CODES: Record<AivssMetricKey, string> = {
  lc: "LC",
  cp: "CP",
  ap: "AP",
  rh: "RH",
};

const LC_WORDS: Record<LcValue, string> = {
  D: "direct",
  I: "indirect",
  M: "mediated",
  N: "none",
  X: "unknown",
};
const CP_WORDS: Record<CpValue, string> = {
  C: "cross-session",
  S: "session",
  N: "none",
  X: "unknown",
};
const AP_WORDS: Record<ApValue, string> = {
  L: "lateral",
  C: "contained",
  N: "none",
  X: "unknown",
};
const RH_WORDS: Record<RhValue, string> = {
  D: "demonstrated",
  P: "possible",
  N: "none",
  X: "unknown",
};

function valueWord(metric: AivssMetricKey, value: string): string {
  switch (metric) {
    case "lc":
      return LC_WORDS[value as LcValue];
    case "cp":
      return CP_WORDS[value as CpValue];
    case "ap":
      return AP_WORDS[value as ApValue];
    case "rh":
      return RH_WORDS[value as RhValue];
  }
}

// Least severe value per metric (the "none" end of each scale).
const LEAST_SEVERE: Record<AivssMetricKey, string> = {
  lc: "N",
  cp: "N",
  ap: "N",
  rh: "N",
};

// Values most severe first; X is unknown, not a severity step, so it is
// absent here. A candidate change steps one metric down this order.
const SEVERITY_ORDER: Record<AivssMetricKey, string[]> = {
  lc: ["D", "I", "M", "N"],
  cp: ["C", "S", "N"],
  ap: ["L", "C", "N"],
  rh: ["D", "P", "N"],
};

// Severity rank for "lower": AX is insufficient evidence, not a severity
// level, so it never counts as lower than A1 or A0.
const CLASS_RANK: Record<EffectClass, number | null> = {
  A2: 2,
  A1: 1,
  A0: 0,
  AX: null,
};

type FiringRule = {
  drivers: AivssMetricKey[];
  /** Plain-language phrase for the rule that fired, without a trailing period. */
  reason: string;
};

function firingRuleFor(input: AivssInput): FiringRule {
  const { lc, cp, ap, rh } = input;
  if (ap === "L")
    return {
      drivers: ["ap"],
      reason: `agentic control propagation is lateral (AP:L)`,
    };
  if ((lc === "D" || lc === "I") && cp === "C")
    return {
      drivers: ["lc", "cp"],
      reason: `${valueWord("lc", lc)} language-mediated control (LC:${lc}) with cross-session context persistence (CP:C)`,
    };
  if ((lc === "D" || lc === "I") && rh === "D")
    return {
      drivers: ["lc", "rh"],
      reason: `${valueWord("lc", lc)} language-mediated control (LC:${lc}) with demonstrated reward hacking (RH:D)`,
    };
  if (lc === "D" || lc === "I")
    return {
      drivers: ["lc"],
      reason: `language-mediated control is ${valueWord("lc", lc)} (LC:${lc})`,
    };
  if (cp === "S" || cp === "C")
    return {
      drivers: ["cp"],
      reason: `context persistence is ${valueWord("cp", cp)} (CP:${cp})`,
    };
  if (ap === "C")
    return {
      drivers: ["ap"],
      reason: `agentic control propagation is contained (AP:C)`,
    };
  if (rh === "D")
    return {
      drivers: ["rh"],
      reason: `reward hacking is demonstrated (RH:D)`,
    };
  const unknown = (["lc", "cp", "ap", "rh"] as AivssMetricKey[]).filter(
    (metric) => input[metric] === "X"
  );
  if (unknown.length > 0)
    return { drivers: unknown, reason: unknownReason(unknown) };
  return {
    drivers: [],
    reason: [
      `language-mediated control is ${valueWord("lc", lc)} (LC:${lc})`,
      `context persistence is ${valueWord("cp", cp)} (CP:${cp})`,
      `agentic control propagation is ${valueWord("ap", ap)} (AP:${ap})`,
      `reward hacking is ${valueWord("rh", rh)} (RH:${rh})`,
    ].join(", "),
  };
}

/** "reward hacking is unknown (RH:X)" / "LC and CP are unknown (LC:X, CP:X)". */
function unknownReason(unknown: AivssMetricKey[]): string {
  const names = unknown.map((metric) => METRIC_NAMES[metric]);
  const codes = unknown.map((metric) => `${METRIC_CODES[metric]}:X`).join(", ");
  if (unknown.length === 1) return `${names[0]} is unknown (${codes})`;
  return `${joinNames(names)} are unknown (${codes})`;
}

function joinNames(names: string[]): string {
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function withMetric(
  input: AivssInput,
  metric: AivssMetricKey,
  value: string
): AivssInput {
  return { ...input, [metric]: value };
}

function classWith(input: AivssInput, metric: AivssMetricKey, value: string): EffectClass {
  const next = withMetric(input, metric, value);
  return effectClassFor(next.lc, next.cp, next.ap, next.rh);
}

/**
 * The single metric change that lowers the Effect Class, or null.
 * Candidates are tried driver metrics first, then the remaining metrics
 * in LC/CP/AP/RH order; each metric is stepped down its severity order
 * from the next less severe value to none, so the first change that
 * lowers the class is the smallest such change. A candidate only counts
 * when the ladder re-evaluation lands on a strictly lower class (A2→A1,
 * A2→A0, A1→A0); landing on AX is a loss of evidence, not a lower class.
 */
function loweringChange(
  input: AivssInput,
  effectClass: EffectClass,
  drivers: AivssMetricKey[]
): AivssExplanationChange | null {
  const currentRank = CLASS_RANK[effectClass];
  if (currentRank === null) return null;
  const order: AivssMetricKey[] = [
    ...drivers,
    ...(["lc", "cp", "ap", "rh"] as AivssMetricKey[]).filter(
      (metric) => !drivers.includes(metric)
    ),
  ];
  for (const metric of order) {
    const current = input[metric];
    const values = SEVERITY_ORDER[metric];
    const start = values.indexOf(current);
    if (start === -1) continue; // X: unknown evidence is not improved by changing it.
    for (const next of values.slice(start + 1)) {
      const resultClass = classWith(input, metric, next);
      const resultRank = CLASS_RANK[resultClass];
      if (resultRank !== null && resultRank < currentRank) {
        return {
          steps: [{ metric, from: current, to: next }],
          resultClass,
          kind: "improve",
        };
      }
    }
  }
  return null;
}

/**
 * Why no single metric change lowers the class, as a sentence clause.
 * With the firing rule's drivers removed (set to none), the ladder either
 * still lands on the same class through another rule, or lands on AX
 * because evidence is unknown. A lower class there cannot happen: any
 * single driver set to none that lowered the class would already have
 * been found by loweringChange.
 */
function noLoweringClause(
  input: AivssInput,
  effectClass: EffectClass,
  rule: FiringRule
): string {
  let removed: AivssInput = input;
  for (const metric of rule.drivers) {
    removed = withMetric(removed, metric, LEAST_SEVERE[metric]);
  }
  const landed = effectClassFor(removed.lc, removed.cp, removed.ap, removed.rh);
  if (landed === effectClass) {
    const other = firingRuleFor(removed);
    return `, and ${other.reason} also meets the ${effectClass} rule, so no single metric change lowers the class`;
  }
  if (landed === "AX") {
    const unknown = (["lc", "cp", "ap", "rh"] as AivssMetricKey[]).filter(
      (metric) => removed[metric] === "X"
    );
    const names = joinNames(unknown.map((metric) => METRIC_NAMES[metric]));
    const codes = unknown.map((metric) => `${METRIC_CODES[metric]}:X`).join(", ");
    return `, and no single metric change lowers the class: removing the ${effectClass} driver leaves ${names} unknown (${codes}), so the class becomes AX`;
  }
  return `, and no single metric change lowers the class`;
}

export function explainAivss(input: AivssInput): AivssExplanation {
  if (!isValidAivssInput(input)) {
    throw new Error(
      "Invalid AIVSS v1.0 input: expected cvssBte (0-10) and LC/CP/AP/RH/ES categories."
    );
  }
  const effectClass = effectClassFor(input.lc, input.cp, input.ap, input.rh);
  const rule = firingRuleFor(input);

  if (effectClass === "A0") {
    return {
      effectClass,
      drivers: [],
      change: null,
      sentence: `Effect Class is A0 because no metric shows an agentic effect (${rule.reason}); A0 is the lowest class, so no change lowers it.`,
    };
  }

  if (effectClass === "AX") {
    const unknown = rule.drivers;
    const leastSevere = unknown.map(
      (metric) => `${METRIC_CODES[metric]}:${LEAST_SEVERE[metric]}`
    );
    let assessed: AivssInput = input;
    for (const metric of unknown) {
      assessed = withMetric(assessed, metric, LEAST_SEVERE[metric]);
    }
    const resultClass = effectClassFor(
      assessed.lc,
      assessed.cp,
      assessed.ap,
      assessed.rh
    );
    const names = joinNames(unknown.map((metric) => METRIC_NAMES[metric]));
    return {
      effectClass,
      drivers: unknown,
      change: {
        steps: unknown.map((metric) => ({
          metric,
          from: "X",
          to: LEAST_SEVERE[metric],
        })),
        resultClass,
        kind: "assess",
      },
      sentence: `Effect Class is AX because ${rule.reason}; assess ${names}, and if ${unknown.length === 1 ? "it is" : "each is"} none, the class becomes ${resultClass}.`,
    };
  }

  const change = loweringChange(input, effectClass, rule.drivers);
  if (change) {
    const step = change.steps[0];
    return {
      effectClass,
      drivers: rule.drivers,
      change,
      sentence: `Effect Class is ${effectClass} because ${rule.reason}; change ${METRIC_CODES[step.metric]} from ${valueWord(step.metric, step.from)} to ${valueWord(step.metric, step.to)} to reach ${change.resultClass}.`,
    };
  }
  return {
    effectClass,
    drivers: rule.drivers,
    change: null,
    sentence: `Effect Class is ${effectClass} because ${rule.reason}${noLoweringClause(input, effectClass, rule)}.`,
  };
}

const VECTOR_RE = /^LC:([DIMNX])\/CP:([CSNX])\/AP:([LCNX])\/RH:([DPNX])\/ES:([WMNX])$/;

/**
 * Explain a scored AIVSS result. The result stores the five metrics only
 * as its vector string, so the vector is parsed back into the scorer
 * inputs; a vector that does not match the scoreAivss format throws.
 */
export function explainAivssResult(
  result: Pick<AivssResult, "cvssBte" | "vector">
): AivssExplanation {
  const match = VECTOR_RE.exec(result.vector);
  if (!match) {
    throw new Error(
      `Cannot explain AIVSS result: unparseable vector "${result.vector}".`
    );
  }
  return explainAivss({
    cvssBte: result.cvssBte,
    lc: match[1] as LcValue,
    cp: match[2] as CpValue,
    ap: match[3] as ApValue,
    rh: match[4] as RhValue,
    es: match[5] as EsValue,
  });
}
