/**
 * Recent work (Phase 4.3). The last 5 agents and incidents the user
 * opened, tracked in localStorage by the detail pages recording a visit.
 * No server-side per-user tracking: there is no auth or user identity.
 */

export type RecentItem = {
  kind: "agent" | "incident";
  id: string;
  name: string;
  href: string;
  visitedAt: string;
};

export const RECENT_ITEMS_STORAGE_KEY = "aagate.recentItems.v1";
export const MAX_RECENT_ITEMS = 5;

/** Prepend a visit, de-duplicating by kind+id, capped at 5. Pure. */
export function recordRecentVisit(
  items: RecentItem[],
  visit: Omit<RecentItem, "visitedAt">,
  visitedAt: string = new Date().toISOString()
): RecentItem[] {
  const next = [
    { ...visit, visitedAt },
    ...items.filter((item) => !(item.kind === visit.kind && item.id === visit.id)),
  ];
  return next.slice(0, MAX_RECENT_ITEMS);
}

export function serializeRecentItems(items: RecentItem[]): string {
  return JSON.stringify(items);
}

/** Parse stored recent items; [] for empty, corrupt, or wrong-shaped data. */
export function parseRecentItems(raw: string | null | undefined): RecentItem[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RecentItem =>
        !!item &&
        typeof item === "object" &&
        ((item as RecentItem).kind === "agent" || (item as RecentItem).kind === "incident") &&
        typeof (item as RecentItem).id === "string" &&
        typeof (item as RecentItem).name === "string" &&
        typeof (item as RecentItem).href === "string" &&
        typeof (item as RecentItem).visitedAt === "string"
    );
  } catch {
    return [];
  }
}
