import * as React from "react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { explainAivss } from "@/lib/aivss";
import { ScoreExplainer } from "@/components/score-explainer";

// The component uses Next's automatic JSX runtime, but vitest's esbuild
// compiles its JSX with the classic runtime (React.createElement). Point
// the global at React so the compiled component resolves it; the
// component itself stays idiomatic and is not changed for the test.
(globalThis as { React?: typeof React }).React = React;

// Render-level check without a DOM: the repo has no jsdom or
// testing-library setup (vitest environment is node), so the component is
// rendered to an HTML string with react-dom/server and the output is
// checked for the label and the exact explanation sentence.
describe("ScoreExplainer renders the explanation", () => {
  it("shows the 'Why this score' label and the ASI06 sentence", () => {
    const explanation = explainAivss({
      cvssBte: 7.8,
      lc: "D",
      cp: "C",
      ap: "L",
      rh: "N",
      es: "W",
    });
    const html = renderToString(createElement(ScoreExplainer, { explanation }));
    expect(html).toContain("Why this score:");
    expect(html).toContain(explanation.sentence);
    expect(html).toContain("agentic control propagation is lateral (AP:L)");
  });

  it("shows the A0 sentence for a no-effect assessment", () => {
    const explanation = explainAivss({
      cvssBte: 5.0,
      lc: "M",
      cp: "N",
      ap: "N",
      rh: "P",
      es: "N",
    });
    const html = renderToString(createElement(ScoreExplainer, { explanation }));
    expect(html).toContain("Why this score:");
    expect(html).toContain(explanation.sentence);
  });
});
