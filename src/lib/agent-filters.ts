import type { RiskHistory } from "@/lib/types";

/** Minimal agent shape the overview filters need. */
export type FilterableAgent = {
  id: string;
  name: string;
  status: "Online" | "Offline" | "Warning";
  riskScore: number;
  lastCheckIn: string;
};

export type StatusFilter = "All" | "Online" | "Warning" | "Offline";
export type RiskBand = "all" | "low" | "medium" | "high";
export type SortKey = "risk-desc" | "risk-asc" | "checkin-desc" | "checkin-asc";
export type TimeRange = "24h" | "7d" | "30d";
export type OverviewMode = "live" | "demo";

export const TIME_RANGE_DAYS: Record<TimeRange, number> = {
  "24h": 1,
  "7d": 7,
  "30d": 30,
};

export const TIME_RANGE_LABELS: Record<TimeRange, string> = {
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
};

/** Risk band for a score: low < 40, medium 40-69, high 70+. */
export function riskBandOf(score: number): Exclude<RiskBand, "all"> {
  if (score < 40) return "low";
  if (score < 70) return "medium";
  return "high";
}

export function parseOverviewMode(value: string | string[] | undefined): OverviewMode {
  return value === "demo" ? "demo" : "live";
}

export function filterAgents<T extends FilterableAgent>(
  agents: T[],
  filters: { query: string; status: StatusFilter; riskBand: RiskBand }
): T[] {
  const query = filters.query.trim().toLowerCase();
  return agents.filter((agent) => {
    if (query && !`${agent.name} ${agent.id}`.toLowerCase().includes(query)) {
      return false;
    }
    if (filters.status !== "All" && agent.status !== filters.status) {
      return false;
    }
    if (filters.riskBand !== "all" && riskBandOf(agent.riskScore) !== filters.riskBand) {
      return false;
    }
    return true;
  });
}

export function sortAgents<T extends FilterableAgent>(agents: T[], sortKey: SortKey): T[] {
  const sorted = agents.slice();
  switch (sortKey) {
    case "risk-desc":
      return sorted.sort((a, b) => b.riskScore - a.riskScore);
    case "risk-asc":
      return sorted.sort((a, b) => a.riskScore - b.riskScore);
    case "checkin-desc":
      return sorted.sort(
        (a, b) => new Date(b.lastCheckIn).getTime() - new Date(a.lastCheckIn).getTime()
      );
    case "checkin-asc":
      return sorted.sort(
        (a, b) => new Date(a.lastCheckIn).getTime() - new Date(b.lastCheckIn).getTime()
      );
  }
}

export type RangeFilterResult = {
  data: RiskHistory[];
  /** True when the requested range held no points, so all available history is shown instead. */
  fellBackToAllHistory: boolean;
};

/**
 * Keep only history points inside the requested range. When the range holds
 * no points but history exists (for example demo data dated July 2024),
 * return the full history and flag the fallback so the UI can say so.
 */
export function filterRiskHistoryByRange(
  history: RiskHistory[],
  range: TimeRange,
  now: Date = new Date()
): RangeFilterResult {
  const sorted = history
    .slice()
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  if (sorted.length === 0) {
    return { data: [], fellBackToAllHistory: false };
  }
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - TIME_RANGE_DAYS[range]);
  // 24h means "today": compare by calendar date so a point dated today counts.
  const inRange = sorted.filter((point) => new Date(point.date).getTime() >= cutoff.getTime());
  if (inRange.length === 0) {
    return { data: sorted, fellBackToAllHistory: true };
  }
  return { data: inRange, fellBackToAllHistory: false };
}
