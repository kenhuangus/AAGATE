/**
 * Command palette (Cmd+K) — pure logic, no React.
 *
 * The palette searches one flat item list: the 19 app pages, agents by
 * name, incidents by id/title, and actions (quarantine an agent, open the
 * risk calculator, open the digest, open alerts). Matching is a
 * case-insensitive subsequence ("fuzzy") match scored so word-start and
 * consecutive matches rank first. Keyboard handling is a small state
 * machine (handlePaletteKey) so the nav behaviour is unit-testable without
 * a DOM; the component in src/components/command-palette.tsx renders it.
 *
 * No new dependency: this is a hand-rolled matcher + state machine over
 * the existing Input/Button primitives.
 */

export type CommandGroup = "Pages" | "Agents" | "Incidents" | "Actions";

export type CommandItem = {
  id: string;
  group: CommandGroup;
  title: string;
  subtitle?: string;
  /** Extra searchable text beyond title/subtitle (ids, keywords). */
  keywords?: string;
  /** Navigation target. Absent for actions that run in the palette. */
  href?: string;
  /** Quarantine action: agent to quarantine. The palette collects a reason
   * first, then runs the existing quarantineAgentAction server action. */
  quarantineAgentId?: string;
  quarantineAgentName?: string;
};

/** The 19 page routes of the app, with the titles the pages show. */
export const COMMAND_PAGES: {
  title: string;
  href: string;
  subtitle?: string;
  keywords?: string;
}[] = [
  { title: "Agent Overview", href: "/", keywords: "dashboard home overview" },
  { title: "Register agent", href: "/agents/new", subtitle: "Add your first agent", keywords: "add new agent onboard" },
  { title: "Alert settings", href: "/alerts", keywords: "alerts triage notifications" },
  { title: "Baseline Profiler", href: "/baselines", keywords: "baseline profiler drift behavior" },
  { title: "Cross-Agent Correlation", href: "/correlations", keywords: "cross agent correlation coordinated attack fingerprint" },
  { title: "Anomaly Detection", href: "/anomaly-detection", keywords: "anomaly uebs baseline" },
  { title: "Weekly digest", href: "/digest", keywords: "digest weekly summary" },
  { title: "Dependency Graph", href: "/dependency-graph", keywords: "dependency graph agents tools handoff blast radius" },
  { title: "Live Events", href: "/events", keywords: "events telemetry stream live" },
  { title: "Incidents", href: "/incidents", keywords: "incidents queue" },
  // Dynamic routes: no id to navigate to on their own, so they land on
  // the list page where an agent / incident can be picked.
  { title: "Incident detail", href: "/incidents", subtitle: "Pick an incident from the list", keywords: "incident detail view" },
  { title: "MAESTRO Threat Model", href: "/maestro", keywords: "maestro threat model layers" },
  { title: "Policy Management", href: "/policies", keywords: "policies governance rules" },
  { title: "Prompt Injection", href: "/prompt-injection", keywords: "prompt injection security" },
  { title: "Risk Calculator", href: "/risk-calculator", keywords: "risk calculator score" },
  { title: "Scorecard", href: "/scorecard", keywords: "scorecard aivss" },
  { title: "Shadow Monitor", href: "/shadow-monitor", keywords: "shadow monitor unregistered" },
  { title: "Violation Analysis", href: "/violation-analysis", keywords: "violation analysis policy" },
  { title: "Agent detail", href: "/", subtitle: "Pick an agent from the overview", keywords: "agent detail view" },
];

export type PaletteAgent = {
  id: string;
  name: string;
  status?: string;
  riskScore?: number;
};

export type PaletteIncident = {
  id: string;
  title: string;
  severity?: string;
  status?: string;
};

/**
 * Case-insensitive subsequence match. Returns a score (higher is a better
 * match) or null when the query is not a subsequence of the text.
 * Word-start matches and consecutive runs score higher, so "rd" ranks
 * "Risk Calculator" above an incidental "r...d" spread.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (q.length === 0) return 0;
  if (q.length > t.length) return null;

  let score = 0;
  let tIndex = 0;
  let prevMatchedIndex = -2;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    let found = -1;
    for (let i = tIndex; i < t.length; i++) {
      if (t[i] === ch) {
        found = i;
        break;
      }
    }
    if (found === -1) return null;
    score += 10;
    // Bonus for a match at the start of the text or of a word.
    if (found === 0 || /[\s/_-]/.test(t[found - 1])) score += 5;
    // Bonus for a run of consecutive matches.
    if (found === prevMatchedIndex + 1) score += 3;
    prevMatchedIndex = found;
    tIndex = found + 1;
  }
  return score;
}

/**
 * Score one item against a query. Title and subtitle are fuzzy-matched
 * separately — matching across a concatenated "title + subtitle +
 * keywords" string lets a query match letters spread over unrelated
 * fields ("sentinel" matched "Quarantine Janus" that way). Keywords
 * (ids, synonyms) match by substring instead: an incident id is found by
 * "inc-ueba" but does not fuzzy-match unrelated queries.
 */
function itemScore(item: CommandItem, query: string): number | null {
  const scores: number[] = [];
  const titleScore = fuzzyScore(query, item.title);
  if (titleScore !== null) scores.push(titleScore);
  if (item.subtitle) {
    const subtitleScore = fuzzyScore(query, item.subtitle);
    if (subtitleScore !== null) scores.push(subtitleScore);
  }
  if (item.keywords && item.keywords.toLowerCase().includes(query.toLowerCase())) {
    scores.push(15);
  }
  return scores.length > 0 ? Math.max(...scores) : null;
}

/**
 * Filter items by query, keeping group order (Pages, Agents, Incidents,
 * Actions) and ranking within each group by fuzzy score. An empty query
 * returns every item in its built order.
 */
export function filterCommands(items: CommandItem[], query: string): CommandItem[] {
  const trimmed = query.trim();
  if (trimmed === "") return items.slice();
  const groupOrder: Record<CommandGroup, number> = {
    Pages: 0,
    Agents: 1,
    Incidents: 2,
    Actions: 3,
  };
  return items
    .map((item, index) => ({ item, index, score: itemScore(item, trimmed) }))
    .filter((entry): entry is { item: CommandItem; index: number; score: number } => entry.score !== null)
    .sort((a, b) => {
      const groupDiff = groupOrder[a.item.group] - groupOrder[b.item.group];
      if (groupDiff !== 0) return groupDiff;
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

/**
 * Build the full item list. One "Quarantine <name>" action per agent that
 * is not already quarantined; quarantined agents keep only their navigate
 * entry. The three navigation actions (risk calculator, digest, alerts)
 * duplicate their page entries on purpose: they are the actions the
 * palette advertises, and they match queries like "open alerts".
 */
export function buildCommandItems(input: {
  agents: PaletteAgent[];
  incidents: PaletteIncident[];
  quarantinedAgentIds: string[];
}): CommandItem[] {
  const quarantined = new Set(input.quarantinedAgentIds);
  const items: CommandItem[] = [];

  for (const page of COMMAND_PAGES) {
    items.push({ id: `page:${page.href}:${page.title}`, group: "Pages", ...page });
  }

  for (const agent of input.agents) {
    items.push({
      id: `agent:${agent.id}`,
      group: "Agents",
      title: agent.name,
      subtitle:
        agent.status !== undefined || agent.riskScore !== undefined
          ? [
              agent.status,
              agent.riskScore !== undefined ? `risk ${agent.riskScore}` : "",
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined,
      keywords: agent.id,
      href: `/agent/${agent.id}`,
    });
  }

  for (const incident of input.incidents) {
    items.push({
      id: `incident:${incident.id}`,
      group: "Incidents",
      title: incident.title,
      subtitle: [incident.severity, incident.status, incident.id]
        .filter(Boolean)
        .join(" · "),
      keywords: incident.id,
      href: `/incidents/${incident.id}`,
    });
  }

  items.push(
    {
      id: "action:risk-calculator",
      group: "Actions",
      title: "Open risk calculator",
      keywords: "risk calculator score",
      href: "/risk-calculator",
    },
    {
      id: "action:digest",
      group: "Actions",
      title: "Open weekly digest",
      keywords: "digest weekly summary",
      href: "/digest",
    },
    {
      id: "action:alerts",
      group: "Actions",
      title: "Open alerts",
      keywords: "alerts triage notifications",
      href: "/alerts",
    }
  );

  for (const agent of input.agents) {
    if (quarantined.has(agent.id)) continue;
    items.push({
      id: `action:quarantine:${agent.id}`,
      group: "Actions",
      title: `Quarantine ${agent.name}`,
      subtitle: "Asks for a reason, then blocks the agent at the tool gateway",
      keywords: `quarantine ${agent.name} ${agent.id} kill switch contain`,
      quarantineAgentId: agent.id,
      quarantineAgentName: agent.name,
    });
  }

  return items;
}

// ---------------------------------------------------------------------------
// Keyboard state machine
// ---------------------------------------------------------------------------

export type PaletteMode = "list" | "quarantine";

export type PaletteState = {
  open: boolean;
  selected: number;
  mode: PaletteMode;
};

export type PaletteKeyEffect = "none" | "opened" | "closed" | "confirm" | "back-to-list";

export type PaletteKeyEvent = {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
};

export const INITIAL_PALETTE_STATE: PaletteState = {
  open: false,
  selected: 0,
  mode: "list",
};

/**
 * Pure keyboard handling for the palette. Cmd+K / Ctrl+K toggles it from
 * anywhere; inside the palette ArrowUp/ArrowDown move the selection
 * (clamped, never wrapping past the ends), Enter confirms the selected
 * item, and Escape steps back out of the quarantine-reason form first,
 * then closes. Returns the next state plus what the component should do.
 */
export function handlePaletteKey(
  state: PaletteState,
  event: PaletteKeyEvent,
  itemCount: number
): { state: PaletteState; effect: PaletteKeyEffect } {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    const open = !state.open;
    return {
      state: { open, selected: 0, mode: "list" },
      effect: open ? "opened" : "closed",
    };
  }
  if (!state.open) return { state, effect: "none" };

  switch (event.key) {
    case "Escape":
      if (state.mode === "quarantine") {
        return { state: { ...state, mode: "list" }, effect: "back-to-list" };
      }
      return { state: { ...state, open: false }, effect: "closed" };
    case "ArrowDown":
      return {
        state: { ...state, selected: Math.min(state.selected + 1, Math.max(itemCount - 1, 0)) },
        effect: "none",
      };
    case "ArrowUp":
      return {
        state: { ...state, selected: Math.max(state.selected - 1, 0) },
        effect: "none",
      };
    case "Enter":
      return { state, effect: "confirm" };
    default:
      return { state, effect: "none" };
  }
}

/** Clamp a selection index after the filtered list changes size. */
export function clampSelection(selected: number, itemCount: number): number {
  if (itemCount <= 0) return 0;
  return Math.min(Math.max(selected, 0), itemCount - 1);
}
