"use client";

import { useMemo, useState } from "react";
import { explainAivss, scoreAivss, type AivssInput } from "@/lib/aivss";
import { decideBodTimeline, type BodInputs } from "@/lib/ssvc";
import { PageHeader } from "@/components/page-header";
import { ScoreExplainer } from "@/components/score-explainer";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";

export type CalculatorInitial = {
  cvssBte?: number;
  lc?: AivssInput["lc"];
  cp?: AivssInput["cp"];
  ap?: AivssInput["ap"];
  rh?: AivssInput["rh"];
  es?: AivssInput["es"];
  agentId?: string;
};

const LC_OPTIONS = [
  { value: "D", label: "D — Direct (attacker language directly controls the agent)" },
  { value: "I", label: "I — Indirect (attacker language arrives via retrieved content)" },
  { value: "M", label: "M — Mediated (language reduced to closed, validated fields)" },
  { value: "N", label: "N — None" },
  { value: "X", label: "X — Insufficient evidence" },
] as const;
const CP_OPTIONS = [
  { value: "C", label: "C — Cross-session (persists across sessions)" },
  { value: "S", label: "S — Session (persists within one session)" },
  { value: "N", label: "N — None" },
  { value: "X", label: "X — Insufficient evidence" },
] as const;
const AP_OPTIONS = [
  { value: "L", label: "L — Lateral (across a trust boundary to another agent/tenant)" },
  { value: "C", label: "C — Contained (within the same principal/policy domain)" },
  { value: "N", label: "N — None" },
  { value: "X", label: "X — Insufficient evidence" },
] as const;
const RH_OPTIONS = [
  { value: "D", label: "D — Demonstrated (human-verified episode)" },
  { value: "P", label: "P — Possible (agent can reach an evaluator/verifier)" },
  { value: "N", label: "N — None (all reward channels out of reach)" },
  { value: "X", label: "X — Insufficient evidence" },
] as const;
const ES_OPTIONS = [
  { value: "W", label: "W — Wide (dynamic/unvetted binding)" },
  { value: "M", label: "M — Managed (fixed, vendor-managed surface)" },
  { value: "N", label: "N — None / narrow" },
  { value: "X", label: "X — Insufficient evidence" },
] as const;

function MetricSelect({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-md border bg-background px-3 py-2 text-sm"
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    </div>
  );
}

export function RiskCalculator({ initial }: { initial: CalculatorInitial }) {
  const [cvssBte, setCvssBte] = useState(initial.cvssBte ?? 7.8);
  const [lc, setLc] = useState<AivssInput["lc"]>(initial.lc ?? "D");
  const [cp, setCp] = useState<AivssInput["cp"]>(initial.cp ?? "C");
  const [ap, setAp] = useState<AivssInput["ap"]>(initial.ap ?? "L");
  const [rh, setRh] = useState<AivssInput["rh"]>(initial.rh ?? "N");
  const [es, setEs] = useState<AivssInput["es"]>(initial.es ?? "W");
  const [exploitation, setExploitation] = useState<BodInputs["exploitation"]>("poc");
  const [automatable, setAutomatable] = useState(false);
  const [technicalImpact, setTechnicalImpact] = useState<BodInputs["technicalImpact"]>("total");
  const [exposed, setExposed] = useState(true);

  const result = useMemo(() => {
    try {
      return scoreAivss({ cvssBte, lc, cp, ap, rh, es });
    } catch {
      return null;
    }
  }, [cvssBte, lc, cp, ap, rh, es]);

  // Same inputs as the scorer: one sentence naming the ladder rule that
  // fired and the single change that would lower the Effect Class.
  const explanation = useMemo(() => {
    try {
      return explainAivss({ cvssBte, lc, cp, ap, rh, es });
    } catch {
      return null;
    }
  }, [cvssBte, lc, cp, ap, rh, es]);

  const bod = useMemo(
    () =>
      result
        ? decideBodTimeline(
            { exploitation, automatable, technicalImpact, exposed },
            result.effectClass
          )
        : null,
    [result, exploitation, automatable, technicalImpact, exposed]
  );

  const validCvss = Number.isFinite(cvssBte) && cvssBte >= 0 && cvssBte <= 10;

  return (
    <>
      <PageHeader
        title="Risk Calculator"
        description="OWASP AIVSS v1.0: CVSS-BTE plus the five agentic metrics. Lookup tables only — no arithmetic. U is informative and never changes the score."
      />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Inputs</CardTitle>
            <CardDescription>
              {initial.agentId ? `Prefilled for agent ${initial.agentId}. ` : ""}
              CVSS-BTE is the FIRST CVSS v4.0 score for the assessed path.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="cvssBte">CVSS-BTE (0.0 – 10.0)</Label>
              <Input
                id="cvssBte"
                type="number"
                min={0}
                max={10}
                step={0.1}
                value={cvssBte}
                onChange={(e) => setCvssBte(Number(e.target.value))}
              />
              {!validCvss ? <p className="text-sm text-destructive">CVSS-BTE must be between 0 and 10.</p> : null}
            </div>
            <MetricSelect id="lc" label="LC — Language-mediated control" value={lc} options={LC_OPTIONS} onChange={(v) => setLc(v as AivssInput["lc"])} />
            <MetricSelect id="cp" label="CP — Context persistence" value={cp} options={CP_OPTIONS} onChange={(v) => setCp(v as AivssInput["cp"])} />
            <MetricSelect id="ap" label="AP — Agentic control propagation" value={ap} options={AP_OPTIONS} onChange={(v) => setAp(v as AivssInput["ap"])} />
            <MetricSelect id="rh" label="RH — Reward hacking" value={rh} options={RH_OPTIONS} onChange={(v) => setRh(v as AivssInput["rh"])} />
            <MetricSelect id="es" label="ES — Extension binding surface" value={es} options={ES_OPTIONS} onChange={(v) => setEs(v as AivssInput["es"])} />
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Results</CardTitle>
              <CardDescription>Live from Lookup Tables U and AIVSS (v1.0 Sections 6.7–6.8).</CardDescription>
            </CardHeader>
            <CardContent>
              {result ? (
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between"><dt>CVSS-BTE</dt><dd>{result.cvssBte} ({result.cvssBand})</dd></div>
                  <div className="flex justify-between"><dt>Effect Class</dt><dd className="flex items-center gap-2"><span>{result.effectClass}</span>{result.provisional ? <Badge variant="secondary">provisional</Badge> : null}</dd></div>
                  <div className="flex justify-between"><dt>Agentic Uplift U</dt><dd>{result.upliftU ?? "unknown (ES:X)"}</dd></div>
                  <div className="flex justify-between text-base font-semibold"><dt>AIVSS</dt><dd>{result.aivss}</dd></div>
                  <div className="flex justify-between"><dt>Vector</dt><dd className="font-mono">{result.vector}</dd></div>
                  <div className="flex justify-between"><dt>Effect Class range</dt><dd>{result.classMin} – {result.classMax}</dd></div>
                  <div className="flex justify-between"><dt>AIVSS range</dt><dd>{result.aivssMin} – {result.aivssMax}</dd></div>
                </dl>
              ) : (
                <p className="text-sm text-destructive">Enter a valid CVSS-BTE (0–10) to score.</p>
              )}
              {explanation ? (
                <div className="mt-3 border-t pt-3">
                  <ScoreExplainer explanation={explanation} />
                </div>
              ) : null}
              {result?.provisional ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Provisional: triage at AIVSS {result.aivssMax} until re-scored. A provisional result must not be the sole basis for risk acceptance.
                </p>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>SSVC / BOD timeline</CardTitle>
              <CardDescription>CISA BOD 26-04 deployer table with the A2 one-tier overlay. Baseline shown beside the recommendation.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="exploitation">Exploitation evidence</Label>
                <select id="exploitation" value={exploitation} onChange={(e) => setExploitation(e.target.value as BodInputs["exploitation"])} className="w-full rounded-md border bg-background px-3 py-2 text-sm">
                  <option value="active">Active — exploitation observed (incl. KEV)</option>
                  <option value="poc">PoC — public proof of concept</option>
                  <option value="none">None known</option>
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="technicalImpact">Technical impact</Label>
                <select id="technicalImpact" value={technicalImpact} onChange={(e) => setTechnicalImpact(e.target.value as BodInputs["technicalImpact"])} className="w-full rounded-md border bg-background px-3 py-2 text-sm">
                  <option value="total">Total</option>
                  <option value="partial">Partial</option>
                </select>
              </div>
              <div className="flex items-center gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={automatable} onChange={(e) => setAutomatable(e.target.checked)} />
                  Automatable
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={exposed} onChange={(e) => setExposed(e.target.checked)} />
                  Publicly exposed
                </label>
              </div>
              {bod ? (
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between"><dt>BOD baseline</dt><dd>{bod.baseline} ({bod.baselineLabel})</dd></div>
                  <div className="flex justify-between"><dt>Recommended</dt><dd>{bod.recommended} ({bod.recommendedLabel})</dd></div>
                  <div className="flex justify-between"><dt>A2 overlay applied</dt><dd>{bod.a2OverlayApplied ? "Yes — advanced one tier" : "No"}</dd></div>
                </dl>
              ) : null}
            </CardContent>
          </Card>
        </div>
      </div>
    </>
  );
}
