import { describe, expect, it } from "vitest";
import {
  buildCommandItems,
  clampSelection,
  COMMAND_PAGES,
  filterCommands,
  fuzzyScore,
  handlePaletteKey,
  INITIAL_PALETTE_STATE,
  type CommandItem,
  type PaletteAgent,
  type PaletteIncident,
} from "@/lib/command-palette";

const agents: PaletteAgent[] = [
  { id: "agent-001", name: "Janus", status: "Online", riskScore: 22 },
  { id: "agent-003", name: "Sentinel", status: "Warning", riskScore: 78 },
];

const incidents: PaletteIncident[] = [
  { id: "inc-qsaf-agent-003-loop", title: "QSAF loop detected", severity: "Medium", status: "New" },
  { id: "inc-ueba-agent-001", title: "Anomalous agent behaviour (UEBA)", severity: "High", status: "New" },
];

function build(quarantined: string[] = []): CommandItem[] {
  return buildCommandItems({ agents, incidents, quarantinedAgentIds: quarantined });
}

describe("fuzzyScore", () => {
  it("matches a subsequence case-insensitively and rejects a non-subsequence", () => {
    expect(fuzzyScore("rsk", "Risk Calculator")).not.toBeNull();
    expect(fuzzyScore("RSK", "Risk Calculator")).toBe(fuzzyScore("rsk", "Risk Calculator"));
    expect(fuzzyScore("xyz", "Risk Calculator")).toBeNull();
    expect(fuzzyScore("riskcalculatorx", "Risk Calculator")).toBeNull();
  });

  it("scores an empty query as 0 and ranks word-start matches above scattered ones", () => {
    expect(fuzzyScore("", "Risk Calculator")).toBe(0);
    const wordStart = fuzzyScore("rc", "Risk Calculator") as number;
    const scattered = fuzzyScore("rc", "Scorecard") as number;
    expect(wordStart).toBeGreaterThan(scattered);
  });

  it("scores consecutive runs above spread-out matches", () => {
    const consecutive = fuzzyScore("abc", "abc") as number;
    const spread = fuzzyScore("abc", "aXbXc") as number;
    expect(consecutive).toBeGreaterThan(spread);
  });
});

describe("COMMAND_PAGES", () => {
  it("covers all 19 page routes", () => {
    expect(COMMAND_PAGES).toHaveLength(19);
    expect(COMMAND_PAGES.map((page) => page.href)).toEqual(
      expect.arrayContaining([
        "/",
        "/agents/new",
        "/alerts",
        "/anomaly-detection",
        "/baselines",
        "/correlations",
        "/dependency-graph",
        "/digest",
        "/events",
        "/incidents",
        "/incidents",
        "/maestro",
        "/policies",
        "/prompt-injection",
        "/risk-calculator",
        "/scorecard",
        "/shadow-monitor",
        "/violation-analysis",
      ])
    );
  });
});

describe("buildCommandItems", () => {
  it("builds pages, agents, incidents, and actions", () => {
    const items = build();
    expect(items.filter((item) => item.group === "Pages")).toHaveLength(19);
    expect(items.filter((item) => item.group === "Agents")).toHaveLength(2);
    expect(items.filter((item) => item.group === "Incidents")).toHaveLength(2);
    const actions = items.filter((item) => item.group === "Actions");
    expect(actions.map((item) => item.title)).toEqual(
      expect.arrayContaining([
        "Open risk calculator",
        "Open weekly digest",
        "Open alerts",
        "Quarantine Janus",
        "Quarantine Sentinel",
      ])
    );
  });

  it("links agents and incidents to their detail pages", () => {
    const items = build();
    expect(items.find((item) => item.id === "agent:agent-003")?.href).toBe("/agent/agent-003");
    expect(items.find((item) => item.id === "incident:inc-ueba-agent-001")?.href).toBe(
      "/incidents/inc-ueba-agent-001"
    );
  });

  it("omits the quarantine action for an already-quarantined agent but keeps its navigate entry", () => {
    const items = build(["agent-003"]);
    expect(items.some((item) => item.id === "action:quarantine:agent-003")).toBe(false);
    expect(items.some((item) => item.id === "action:quarantine:agent-001")).toBe(true);
    expect(items.some((item) => item.id === "agent:agent-003")).toBe(true);
  });

  it("carries the quarantine target on the action item", () => {
    const items = build();
    const action = items.find((item) => item.id === "action:quarantine:agent-001");
    expect(action?.quarantineAgentId).toBe("agent-001");
    expect(action?.quarantineAgentName).toBe("Janus");
    expect(action?.href).toBeUndefined();
  });
});

describe("filterCommands", () => {
  it("returns everything in built order for an empty query", () => {
    const items = build();
    expect(filterCommands(items, "")).toEqual(items);
    expect(filterCommands(items, "   ")).toEqual(items);
  });

  it("matches pages by title and keywords", () => {
    const items = build();
    const titles = filterCommands(items, "risk calc").map((item) => item.title);
    expect(titles).toContain("Risk Calculator");
    expect(titles).toContain("Open risk calculator");
    // The page entry ranks in the Pages group before the Actions entry.
    expect(titles.indexOf("Risk Calculator")).toBeLessThan(titles.indexOf("Open risk calculator"));
  });

  it("matches agents by name and incidents by id and title", () => {
    const items = build();
    expect(filterCommands(items, "sentinel").map((item) => item.id)).toEqual(
      expect.arrayContaining(["agent:agent-003", "action:quarantine:agent-003"])
    );
    expect(filterCommands(items, "inc-ueba").map((item) => item.id)).toEqual([
      "incident:inc-ueba-agent-001",
    ]);
    expect(filterCommands(items, "ueba").map((item) => item.title)).toContain(
      "Anomalous agent behaviour (UEBA)"
    );
  });

  it("matches the quarantine action by the word quarantine and by agent name", () => {
    const items = build();
    const titles = filterCommands(items, "quarantine").map((item) => item.title);
    expect(titles).toEqual(["Quarantine Janus", "Quarantine Sentinel"]);
    expect(filterCommands(items, "quarantine janus").map((item) => item.id)).toEqual([
      "action:quarantine:agent-001",
    ]);
  });

  it("does not match across field boundaries: sentinel finds Sentinel, not Janus", () => {
    const items = build();
    expect(filterCommands(items, "sentinel").map((item) => item.id)).toEqual([
      "agent:agent-003",
      "action:quarantine:agent-003",
    ]);
  });

  it("returns nothing when nothing matches", () => {
    expect(filterCommands(build(), "zzzzqqq")).toEqual([]);
  });
});

describe("handlePaletteKey", () => {
  it("toggles open with Cmd+K and Ctrl+K, and resets selection and mode on open", () => {
    const opened = handlePaletteKey(INITIAL_PALETTE_STATE, { key: "k", metaKey: true }, 5);
    expect(opened.effect).toBe("opened");
    expect(opened.state.open).toBe(true);
    expect(opened.state.selected).toBe(0);
    expect(opened.state.mode).toBe("list");

    const closed = handlePaletteKey(opened.state, { key: "K", ctrlKey: true }, 5);
    expect(closed.effect).toBe("closed");
    expect(closed.state.open).toBe(false);
  });

  it("ignores other keys while closed", () => {
    const result = handlePaletteKey(INITIAL_PALETTE_STATE, { key: "ArrowDown" }, 5);
    expect(result).toEqual({ state: INITIAL_PALETTE_STATE, effect: "none" });
  });

  it("moves the selection with ArrowDown/ArrowUp and clamps at both ends", () => {
    const open = { open: true, selected: 0, mode: "list" as const };
    const down = handlePaletteKey(open, { key: "ArrowDown" }, 3);
    expect(down.state.selected).toBe(1);
    const bottom = handlePaletteKey({ ...open, selected: 2 }, { key: "ArrowDown" }, 3);
    expect(bottom.state.selected).toBe(2);
    const up = handlePaletteKey({ ...open, selected: 2 }, { key: "ArrowUp" }, 3);
    expect(up.state.selected).toBe(1);
    const top = handlePaletteKey(open, { key: "ArrowUp" }, 3);
    expect(top.state.selected).toBe(0);
  });

  it("confirms on Enter and closes on Escape", () => {
    const open = { open: true, selected: 1, mode: "list" as const };
    expect(handlePaletteKey(open, { key: "Enter" }, 3).effect).toBe("confirm");
    const closed = handlePaletteKey(open, { key: "Escape" }, 3);
    expect(closed.effect).toBe("closed");
    expect(closed.state.open).toBe(false);
  });

  it("steps back out of quarantine mode on Escape before closing", () => {
    const inQuarantine = { open: true, selected: 0, mode: "quarantine" as const };
    const back = handlePaletteKey(inQuarantine, { key: "Escape" }, 3);
    expect(back.effect).toBe("back-to-list");
    expect(back.state.open).toBe(true);
    expect(back.state.mode).toBe("list");
    const closed = handlePaletteKey(back.state, { key: "Escape" }, 3);
    expect(closed.effect).toBe("closed");
  });
});

describe("clampSelection", () => {
  it("clamps into range and returns 0 for an empty list", () => {
    expect(clampSelection(5, 3)).toBe(2);
    expect(clampSelection(-1, 3)).toBe(0);
    expect(clampSelection(1, 3)).toBe(1);
    expect(clampSelection(0, 0)).toBe(0);
  });
});
