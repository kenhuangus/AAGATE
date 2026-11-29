import * as React from "react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BaselineDriftList } from "@/components/baseline-drift-list";
import type { BaselineDriftFlag } from "@/lib/baselines";

// The component uses Next's automatic JSX runtime, but vitest's esbuild
// compiles its JSX with the classic runtime (React.createElement). Point
// the global at React so the compiled component resolves it; the
// component itself stays idiomatic and is not changed for the test.
(globalThis as { React?: typeof React }).React = React;

const flag: BaselineDriftFlag = {
  id: "bd-test-1",
  agentId: "agent-1",
  kind: "new-tool",
  kindLabel: "New tool",
  severity: "high",
  tool: "shell",
  detail: "Tool shell was not used in the baseline window.",
  signature: "agent-1\nnew-tool\nshell\nshell",
  timestamp: "2026-11-29T10:00:00.000Z",
  acknowledged: false,
};

// Render-level check without a DOM: the repo has no jsdom or
// testing-library setup (vitest environment is node), so the component is
// rendered to an HTML string with react-dom/server and the output is
// checked for labels and action buttons.
describe("BaselineDriftList", () => {
  it("renders a drift flag with severity, kind, detail, and all three actions", () => {
    const html = renderToString(createElement(BaselineDriftList, { flags: [flag] }));
    expect(html).toContain("New tool");
    expect(html).toContain("high");
    expect(html).toContain("agent-1");
    expect(html).toContain("shell");
    expect(html).toContain("Tool shell was not used in the baseline window.");
    expect(html).toContain("Acknowledge");
    expect(html).toContain("Create incident");
    expect(html).toContain("Accept as new normal");
  });

  it("shows the acknowledged badge and reason for an acknowledged flag", () => {
    const acknowledged: BaselineDriftFlag = {
      ...flag,
      acknowledged: true,
      acknowledgedAt: "2026-11-29T10:05:00.000Z",
      acknowledgeReason: "checked, expected",
    };
    const html = renderToString(createElement(BaselineDriftList, { flags: [acknowledged] }));
    expect(html).toContain("Acknowledged");
    expect(html).toContain("checked, expected");
    expect(html).toContain("View incidents");
  });

  it("renders the empty state when there are no flags", () => {
    const html = renderToString(createElement(BaselineDriftList, { flags: [] }));
    expect(html).toContain("No baseline drift flags");
    expect(html).toContain("20 tool-call");
  });
});
