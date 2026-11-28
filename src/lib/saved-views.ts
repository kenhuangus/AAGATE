/**
 * Saved views (Phase 4.3). A saved view is { name, path, query string } —
 * the filters on Overview and Incidents are URL searchParams, so storing
 * the query string reproduces the filter exactly.
 *
 * Persistence is localStorage, per browser. There is no user identity in
 * this app (no auth), so a view cannot be a server feature; the component
 * says so in its helper text.
 */

export type SavedView = {
  name: string;
  path: string;
  /** Query string without the leading "?", e.g. "riskBand=high&sort=risk-desc". */
  query: string;
};

export const SAVED_VIEWS_STORAGE_KEY = "aagate.savedViews.v1";

/** Built-in presets shipped with the app. Presets cannot be deleted. */
export const SAVED_VIEW_PRESETS: SavedView[] = [
  {
    name: "My high-risk agents",
    path: "/",
    query: "mode=live&riskBand=high&sort=risk-desc",
  },
  {
    name: "Unacknowledged Critical",
    path: "/incidents",
    query: "status=New&severity=Critical",
  },
];

export function buildViewUrl(view: SavedView): string {
  return view.query ? `${view.path}?${view.query}` : view.path;
}

/** Serialize saved views for localStorage. */
export function serializeSavedViews(views: SavedView[]): string {
  return JSON.stringify(views);
}

/** Parse stored saved views; returns [] for empty, corrupt, or wrong-shaped data. */
export function parseSavedViews(raw: string | null | undefined): SavedView[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedView =>
        !!item &&
        typeof item === "object" &&
        typeof (item as SavedView).name === "string" &&
        typeof (item as SavedView).path === "string" &&
        typeof (item as SavedView).query === "string"
    );
  } catch {
    return [];
  }
}

/** Add a view, replacing any existing view with the same name. */
export function upsertSavedView(views: SavedView[], view: SavedView): SavedView[] {
  return [...views.filter((v) => v.name !== view.name), view];
}

export function deleteSavedView(views: SavedView[], name: string): SavedView[] {
  return views.filter((v) => v.name !== name);
}
