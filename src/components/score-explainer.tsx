import type { AivssExplanation } from "@/lib/aivss";

/**
 * One-line plain-language "why this score" for an assessed AIVSS result.
 * The sentence comes from explainAivss / explainAivssResult; this
 * component only renders it, so every surface shows the same words.
 */
export function ScoreExplainer({ explanation }: { explanation: AivssExplanation }) {
  return (
    <p className="text-sm text-muted-foreground">
      <span className="font-medium text-foreground">Why this score: </span>
      {explanation.sentence}
    </p>
  );
}
