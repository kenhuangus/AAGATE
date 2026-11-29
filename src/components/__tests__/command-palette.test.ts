import * as React from "react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CommandPalette } from "@/components/command-palette";
import type { PaletteAgent, PaletteIncident } from "@/lib/command-palette";

// The component uses Next's automatic JSX runtime, but vitest's esbuild
// compiles its JSX with the classic runtime (React.createElement). Point
// the global at React so the compiled component resolves it; the
// component itself stays idiomatic and is not changed for the test.
(globalThis as { React?: typeof React }).React = React;

// Render-level checks without a DOM: the repo has no jsdom or
// testing-library setup (vitest environment is node), so the component is
// rendered to an HTML string with react-dom/server. Keyboard behaviour is
// covered at the state-machine level in src/lib/__tests__/command-palette.test.ts
// (handlePaletteKey: Cmd+K toggle, ArrowUp/ArrowDown, Enter, Escape);
// this file checks what that state machine drives: open/closed rendering,
// filtering, grouping, and the aria attributes the keyboard behaviour
// depends on.

const agents: PaletteAgent[] = [
  { id: "agent-001", name: "Janus", status: "Online", riskScore: 22 },
  { id: "agent-003", name: "Sentinel", status: "Warning", riskScore: 78 },
];

const incidents: PaletteIncident[] = [
  { id: "inc-qsaf-agent-003-loop", title: "QSAF loop detected", severity: "Medium", status: "New" },
  { id: "inc-ueba-agent-001", title: "Anomalous agent behaviour (UEBA)", severity: "High", status: "New" },
];

function render(props: {
  defaultOpen?: boolean;
  defaultQuery?: string;
  quarantinedAgentIds?: string[];
}) {
  return renderToString(
    createElement(CommandPalette, {
      agents,
      incidents,
      quarantinedAgentIds: props.quarantinedAgentIds ?? [],
      defaultOpen: props.defaultOpen ?? true,
      defaultQuery: props.defaultQuery ?? "",
    })
  );
}

describe("CommandPalette renders closed and open states", () => {
  it("renders nothing when closed", () => {
    expect(render({ defaultOpen: false })).toBe("");
  });

  it("renders the dialog with the search box and keyboard hints when open", () => {
    const html = render({});
    expect(html).toContain('role="dialog"');
    expect(html).toContain("Command palette");
    expect(html).toContain("Search pages, agents, incidents, actions");
    expect(html).toContain("navigate");
    expect(html).toContain("esc close");
  });

  it("exposes the combobox/listbox aria wiring the keyboard nav depends on", () => {
    const html = render({});
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="command-palette-listbox"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('role="option"');
    expect(html).toContain('aria-activedescendant="command-palette-option-0"');
    expect(html).toContain('aria-selected="true"');
  });
});

describe("CommandPalette lists pages, agents, incidents, and actions", () => {
  it("shows all four groups with pages, agents, incidents, and actions", () => {
    const html = render({});
    expect(html).toContain("Pages");
    expect(html).toContain("Agents");
    expect(html).toContain("Incidents");
    expect(html).toContain("Actions");
    expect(html).toContain("Agent Overview");
    expect(html).toContain("Risk Calculator");
    expect(html).toContain("Weekly digest");
    expect(html).toContain("Dependency Graph");
    expect(html).toContain("Janus");
    expect(html).toContain("Sentinel");
    expect(html).toContain("QSAF loop detected");
    expect(html).toContain("Anomalous agent behaviour (UEBA)");
    expect(html).toContain("Open risk calculator");
    expect(html).toContain("Open weekly digest");
    expect(html).toContain("Open alerts");
    expect(html).toContain("Quarantine Janus");
    expect(html).toContain("Quarantine Sentinel");
  });

  it("filters by query: a Sentinel query shows Sentinel entries, not Janus", () => {
    const html = render({ defaultQuery: "sentinel" });
    expect(html).toContain("Sentinel");
    expect(html).toContain("Quarantine Sentinel");
    expect(html).not.toContain("Janus");
    expect(html).not.toContain("Quarantine Janus");
    expect(html).not.toContain("Risk Calculator");
  });

  it("shows the empty state when nothing matches", () => {
    const html = render({ defaultQuery: "zzzzqqq" });
    expect(html).toContain("No results");
    expect(html).not.toContain('role="option"');
  });

  it("omits the quarantine action for an already-quarantined agent", () => {
    const html = render({ quarantinedAgentIds: ["agent-003"] });
    expect(html).not.toContain("Quarantine Sentinel");
    expect(html).toContain("Quarantine Janus");
    // The agent itself is still listed and navigable.
    expect(html).toContain("Sentinel");
  });
});
