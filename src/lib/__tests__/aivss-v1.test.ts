import { describe, expect, it } from "vitest";
import {
  aivssForBandAndClass,
  cvssBandFor,
  effectClassFor,
  isValidAivssInput,
  scoreAivss,
  upliftUFor,
} from "@/lib/aivss";
import {
  advanceTimelineOneTier,
  bodBaselineFor,
  decideBodTimeline,
} from "@/lib/ssvc";

describe("AIVSS v1.0 conformance (OWASP AIVSS v1.0, Sections 6.6-6.9, 8)", () => {
  it("ASI06 reference fixture: CVSS-BT 7.8 High, LC:D CP:C AP:L RH:N ES:W => A2, U 9, AIVSS 9.5", () => {
    const r = scoreAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" });
    expect(r.cvssBand).toBe("High");
    expect(r.effectClass).toBe("A2");
    expect(r.upliftU).toBe(9);
    expect(r.aivss).toBe(9.5);
    expect(r.provisional).toBe(false);
    expect(r.classMin).toBe("A2");
    expect(r.classMax).toBe("A2");
    expect(r.aivssMin).toBe(9.5);
    expect(r.aivssMax).toBe(9.5);
  });

  it("ASI01 low path: CVSS-BT 2.1 Low, LC:D CP:S AP:L RH:N ES:M => A2, U 8, AIVSS 7.1", () => {
    const r = scoreAivss({ cvssBte: 2.1, lc: "D", cp: "S", ap: "L", rh: "N", es: "M" });
    expect(r.cvssBand).toBe("Low");
    expect(r.effectClass).toBe("A2");
    expect(r.upliftU).toBe(8);
    expect(r.aivss).toBe(7.1);
    expect(r.provisional).toBe(false);
  });

  it("EchoLeak CVE-2025-32711: CVSS-BT 7.8 High, LC:I CP:N AP:N RH:X ES:M => A1 provisional, U 5, AIVSS 8.7, range 8.7-9.5", () => {
    const r = scoreAivss({ cvssBte: 7.8, lc: "I", cp: "N", ap: "N", rh: "X", es: "M" });
    expect(r.effectClass).toBe("A1");
    expect(r.provisional).toBe(true);
    expect(r.upliftU).toBe(5);
    expect(r.aivss).toBe(8.7);
    expect(r.classMin).toBe("A1");
    expect(r.classMax).toBe("A2");
    expect(r.aivssMin).toBe(8.7);
    expect(r.aivssMax).toBe(9.5);
  });

  it("LC:N CP:N AP:N RH:X => AX, min A0 max A1", () => {
    const r = scoreAivss({ cvssBte: 5.0, lc: "N", cp: "N", ap: "N", rh: "X", es: "N" });
    expect(r.effectClass).toBe("AX");
    expect(r.provisional).toBe(true);
    expect(r.classMin).toBe("A0");
    expect(r.classMax).toBe("A1");
    expect(r.aivssMin).toBe(5.0); // A0 => CVSS-BTE unchanged
    expect(r.aivssMax).toBe(7.5); // Medium x A1
    expect(r.upliftU).toBe(0); // AX uses the A0 row
  });

  it("LC:N CP:N AP:L RH:X => provisional A2, min/max A2", () => {
    const r = scoreAivss({ cvssBte: 5.0, lc: "N", cp: "N", ap: "L", rh: "X", es: "W" });
    expect(r.effectClass).toBe("A2");
    expect(r.provisional).toBe(true);
    expect(r.classMin).toBe("A2");
    expect(r.classMax).toBe("A2");
    expect(r.aivssMin).toBe(8.9);
    expect(r.aivssMax).toBe(8.9);
  });

  it("ladder precedence: A2 clauses win over A1, A1 wins over AX, AX wins over A0", () => {
    // AP:L beats everything else, even with X present elsewhere.
    expect(effectClassFor("X", "X", "L", "X")).toBe("A2");
    // LC:D + CP:C => A2.
    expect(effectClassFor("D", "C", "N", "N")).toBe("A2");
    // LC:I + RH:D => A2.
    expect(effectClassFor("I", "N", "N", "D")).toBe("A2");
    // LC:D alone => A1 (not A2).
    expect(effectClassFor("D", "N", "N", "N")).toBe("A1");
    // CP:S alone => A1; AP:C alone => A1; RH:D alone => A1.
    expect(effectClassFor("N", "S", "N", "N")).toBe("A1");
    expect(effectClassFor("N", "N", "C", "N")).toBe("A1");
    expect(effectClassFor("N", "N", "N", "D")).toBe("A1");
    // Known A1 evidence is not lowered by an X elsewhere.
    expect(effectClassFor("D", "X", "N", "X")).toBe("A1");
    // All known-none => A0; LC:M and RH:P count as none.
    expect(effectClassFor("M", "N", "N", "P")).toBe("A0");
    expect(effectClassFor("N", "N", "N", "N")).toBe("A0");
    // Any X with no A1/A2 evidence => AX.
    expect(effectClassFor("N", "X", "N", "N")).toBe("AX");
  });

  it("Lookup Table U: every row and column", () => {
    expect(upliftUFor("A0", "N", "N")).toBe(0);
    expect(upliftUFor("A0", "N", "M")).toBe(1);
    expect(upliftUFor("A0", "N", "W")).toBe(2);
    expect(upliftUFor("AX", "X", "W")).toBe(2);
    expect(upliftUFor("A1", "N", "N")).toBe(3);
    expect(upliftUFor("A1", "N", "M")).toBe(5);
    expect(upliftUFor("A1", "N", "W")).toBe(6);
    expect(upliftUFor("A2", "N", "N")).toBe(7);
    expect(upliftUFor("A2", "N", "M")).toBe(8);
    expect(upliftUFor("A2", "N", "W")).toBe(9);
    expect(upliftUFor("A2", "D", "N")).toBe(8);
    expect(upliftUFor("A2", "D", "M")).toBe(9);
    expect(upliftUFor("A2", "D", "W")).toBe(10);
    // RH:X evaluates as RH != D.
    expect(upliftUFor("A2", "X", "W")).toBe(9);
    // ES:X => U unknown; ES never affects Effect Class or AIVSS.
    expect(upliftUFor("A2", "N", "X")).toBeNull();
    const r = scoreAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "X" });
    expect(r.upliftU).toBeNull();
    expect(r.aivss).toBe(9.5);
    expect(r.provisional).toBe(false); // ES:X alone does not make it provisional
  });

  it("Lookup Table AIVSS: every band x class cell, AIVSS never below CVSS-BTE", () => {
    expect(aivssForBandAndClass(0.0, "None", "A1")).toBe(0.0);
    expect(aivssForBandAndClass(0.0, "None", "A2")).toBe(0.0);
    expect(aivssForBandAndClass(2.1, "Low", "A1")).toBe(5.5);
    expect(aivssForBandAndClass(2.1, "Low", "A2")).toBe(7.1);
    expect(aivssForBandAndClass(5.0, "Medium", "A1")).toBe(7.5);
    expect(aivssForBandAndClass(5.0, "Medium", "A2")).toBe(8.9);
    expect(aivssForBandAndClass(7.8, "High", "A1")).toBe(8.7);
    expect(aivssForBandAndClass(7.8, "High", "A2")).toBe(9.5);
    expect(aivssForBandAndClass(9.2, "Critical", "A1")).toBe(9.7);
    expect(aivssForBandAndClass(9.2, "Critical", "A2")).toBe(10.0);
    // A0/AX => CVSS-BTE unchanged.
    expect(aivssForBandAndClass(7.8, "High", "A0")).toBe(7.8);
    expect(aivssForBandAndClass(7.8, "High", "AX")).toBe(7.8);
    // Higher-of rule: CVSS-BTE 8.8/8.9 with A1 stays at CVSS-BTE, not 8.7.
    expect(aivssForBandAndClass(8.8, "High", "A1")).toBe(8.8);
    expect(aivssForBandAndClass(8.9, "High", "A1")).toBe(8.9);
    expect(aivssForBandAndClass(9.9, "Critical", "A1")).toBe(9.9);
  });

  it("CVSS bands follow FIRST boundaries", () => {
    expect(cvssBandFor(0)).toBe("None");
    expect(cvssBandFor(0.1)).toBe("Low");
    expect(cvssBandFor(3.9)).toBe("Low");
    expect(cvssBandFor(4.0)).toBe("Medium");
    expect(cvssBandFor(6.9)).toBe("Medium");
    expect(cvssBandFor(7.0)).toBe("High");
    expect(cvssBandFor(8.9)).toBe("High");
    expect(cvssBandFor(9.0)).toBe("Critical");
    expect(cvssBandFor(10)).toBe("Critical");
  });

  it("rejects the old numeric shape and out-of-range input", () => {
    expect(isValidAivssInput({ exploitation: 8, impact: 9, detectability: 3 })).toBe(false);
    expect(isValidAivssInput({ cvssBte: 11, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" })).toBe(false);
    expect(isValidAivssInput({ cvssBte: 7.8, lc: "Z", cp: "C", ap: "L", rh: "N", es: "W" })).toBe(false);
    expect(isValidAivssInput({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" })).toBe(true);
    expect(() =>
      scoreAivss({ cvssBte: 7.8, lc: "Z" as never, cp: "C", ap: "L", rh: "N", es: "W" })
    ).toThrow(/Invalid AIVSS/);
  });

  it("ASI01 high-CIA contrast from Section 8.2: CVSS-BT 9.2 Critical x A1 => 9.7", () => {
    // Same ASI label, different band/cell: Critical x A1 = 9.7.
    const r = scoreAivss({ cvssBte: 9.2, lc: "D", cp: "N", ap: "N", rh: "N", es: "M" });
    expect(r.effectClass).toBe("A1");
    expect(r.aivss).toBe(9.7);
  });
});

describe("SSVC/BOD 26-04 timelines with the A2 overlay (Section 7.3)", () => {
  it("advances one tier for A2: FSU->60D, 60D->14D, 14D->3D", () => {
    expect(advanceTimelineOneTier("FSU")).toBe("60D");
    expect(advanceTimelineOneTier("60D")).toBe("14D");
    expect(advanceTimelineOneTier("14D")).toBe("3D");
    expect(advanceTimelineOneTier("3D")).toBe("3D");
  });

  it("never creates 3DF via the overlay and never shortens an existing 3DF", () => {
    expect(advanceTimelineOneTier("3DF")).toBe("3DF");
    const d = decideBodTimeline(
      { exploitation: "active", automatable: true, technicalImpact: "total", exposed: true },
      "A2"
    );
    expect(d.baseline).toBe("3DF");
    expect(d.recommended).toBe("3DF");
    expect(d.a2OverlayApplied).toBe(false);
  });

  it("does not advance when Effect Class is not A2", () => {
    const d = decideBodTimeline({ exploitation: "none", exposed: true }, "A1");
    expect(d.baseline).toBe("14D");
    expect(d.recommended).toBe("14D");
    expect(d.a2OverlayApplied).toBe(false);
  });

  it("A2 overlay applies on a normal baseline and the baseline is reported beside it", () => {
    const d = decideBodTimeline({ exploitation: "poc", exposed: false }, "A2");
    expect(d.baseline).toBe("60D");
    expect(d.recommended).toBe("14D");
    expect(d.a2OverlayApplied).toBe(true);
    expect(d.baselineLabel).toBe("60 days");
    expect(d.recommendedLabel).toBe("14 days");
  });

  it("missing-metadata rule: 14 days when exposed, FSU when internal", () => {
    expect(bodBaselineFor({})).toBe("FSU");
    expect(bodBaselineFor({ exposed: true })).toBe("14D");
    expect(bodBaselineFor({ exploitation: "none", exposed: true })).toBe("14D");
    expect(bodBaselineFor({ exploitation: "poc", exposed: false })).toBe("60D");
    expect(bodBaselineFor({ exploitation: "active", exposed: true })).toBe("3D");
    expect(bodBaselineFor({ exploitation: "active", exposed: false })).toBe("14D");
  });
});
