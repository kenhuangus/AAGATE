import { RiskCalculator, type CalculatorInitial } from "@/components/risk-calculator";
import type { AivssInput } from "@/lib/aivss";

const VALID: Record<string, readonly string[]> = {
  lc: ["D", "I", "M", "N", "X"],
  cp: ["C", "S", "N", "X"],
  ap: ["L", "C", "N", "X"],
  rh: ["D", "P", "N", "X"],
  es: ["W", "M", "N", "X"],
};

function pickMetric(
  raw: string | undefined,
  key: "lc" | "cp" | "ap" | "rh" | "es"
): string | undefined {
  if (!raw) return undefined;
  const upper = raw.toUpperCase();
  return (VALID[key] as readonly string[]).includes(upper) ? upper : undefined;
}

export default async function RiskCalculatorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const first = (v: string | string[] | undefined) =>
    Array.isArray(v) ? v[0] : v;
  const cvssRaw = Number(first(params.cvssBte));
  const initial: CalculatorInitial = {
    agentId: first(params.agentId),
    cvssBte: Number.isFinite(cvssRaw) ? cvssRaw : undefined,
    lc: pickMetric(first(params.lc), "lc") as CalculatorInitial["lc"],
    cp: pickMetric(first(params.cp), "cp") as CalculatorInitial["cp"],
    ap: pickMetric(first(params.ap), "ap") as CalculatorInitial["ap"],
    rh: pickMetric(first(params.rh), "rh") as CalculatorInitial["rh"],
    es: pickMetric(first(params.es), "es") as CalculatorInitial["es"],
  };
  return <RiskCalculator initial={initial} />;
}
