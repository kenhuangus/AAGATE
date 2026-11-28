"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  SAVED_VIEW_PRESETS,
  SAVED_VIEWS_STORAGE_KEY,
  buildViewUrl,
  deleteSavedView,
  parseSavedViews,
  serializeSavedViews,
  upsertSavedView,
  type SavedView,
} from "@/lib/saved-views";

/**
 * Saved views (Phase 4.3). Renders on Overview and Incidents. The parent
 * passes the current view as path + query string; saving stores it in
 * localStorage, applying navigates to the stored URL.
 *
 * Views live in this browser's localStorage only — there is no user
 * identity in this app, so views are not shared between browsers or
 * people. The helper text says so.
 */
export function SavedViews({
  path,
  currentQuery,
}: {
  path: string;
  currentQuery: string;
}) {
  const router = useRouter();
  const [views, setViews] = useState<SavedView[]>([]);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    try {
      setViews(parseSavedViews(window.localStorage.getItem(SAVED_VIEWS_STORAGE_KEY)));
    } catch {
      setViews([]);
    }
  }, []);

  const persist = (next: SavedView[]) => {
    setViews(next);
    try {
      window.localStorage.setItem(SAVED_VIEWS_STORAGE_KEY, serializeSavedViews(next));
    } catch {
      setMessage("Could not save: browser storage is unavailable.");
    }
  };

  const saveCurrent = () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setMessage("Give the view a name first.");
      return;
    }
    persist(upsertSavedView(views, { name: trimmed, path, query: currentQuery }));
    setName("");
    setMessage(`Saved “${trimmed}”.`);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          placeholder="Name this view…"
          value={name}
          onChange={(event) => setName(event.target.value)}
          className="w-52"
          aria-label="Saved view name"
        />
        <Button variant="outline" size="sm" onClick={saveCurrent}>
          Save current view
        </Button>
      </div>
      {message && <p className="text-xs text-muted-foreground">{message}</p>}
      <div className="flex flex-wrap gap-2">
        {SAVED_VIEW_PRESETS.map((preset) => (
          <Button
            key={preset.name}
            variant="secondary"
            size="sm"
            onClick={() => router.push(buildViewUrl(preset))}
          >
            {preset.name}
          </Button>
        ))}
        {views.map((view) => (
          <span key={view.name} className="inline-flex items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              onClick={() => router.push(buildViewUrl(view))}
            >
              {view.name}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Delete saved view ${view.name}`}
              onClick={() => persist(deleteSavedView(views, view.name))}
            >
              ×
            </Button>
          </span>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Saved views live in this browser only (localStorage). There is no
        sign-in in this app, so views are not shared between browsers or
        people. Presets are built in and cannot be deleted.
      </p>
      <p className="text-xs text-muted-foreground">
        <Link href="/digest" className="underline">
          Weekly digest
        </Link>{" "}
        ·{" "}
        <Link href="/scorecard" className="underline">
          Scorecard
        </Link>
      </p>
    </div>
  );
}
