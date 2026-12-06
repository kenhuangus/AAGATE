"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  MAX_RECENT_ITEMS,
  RECENT_ITEMS_STORAGE_KEY,
  parseRecentItems,
  recordRecentVisit,
  serializeRecentItems,
  type RecentItem,
} from "@/lib/recent-items";

/**
 * Records one visit in localStorage. Rendered by the agent and incident
 * detail pages; the sidebar reads the same key.
 */
export function RecordVisit({
  kind,
  id,
  name,
  href,
}: {
  kind: RecentItem["kind"];
  id: string;
  name: string;
  href: string;
}) {
  useEffect(() => {
    try {
      const current = parseRecentItems(window.localStorage.getItem(RECENT_ITEMS_STORAGE_KEY));
      const next = recordRecentVisit(current, { kind, id, name, href });
      window.localStorage.setItem(RECENT_ITEMS_STORAGE_KEY, serializeRecentItems(next));
    } catch {
      // Storage unavailable: recent work just stays empty.
    }
  }, [kind, id, name, href]);
  return null;
}

/** Last 5 opened agents/incidents, rendered in the sidebar. */
export function RecentList() {
  const [items, setItems] = useState<RecentItem[]>([]);

  useEffect(() => {
    const read = () => {
      try {
        setItems(parseRecentItems(window.localStorage.getItem(RECENT_ITEMS_STORAGE_KEY)));
      } catch {
        setItems([]);
      }
    };
    read();
    window.addEventListener("storage", read);
    // Re-read when the user navigates back to a page with the sidebar.
    const interval = window.setInterval(read, 2000);
    return () => {
      window.removeEventListener("storage", read);
      window.clearInterval(interval);
    };
  }, []);

  return (
    <div className="px-2 py-2">
      <p className="mb-2 px-2 text-xs font-medium text-muted-foreground">
        Recent · last {MAX_RECENT_ITEMS}
      </p>
      {items.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">
          Nothing opened yet. Agents and incidents you open will show up here.
        </p>
      ) : (
        <ul className="space-y-1">
          {items.map((item) => (
            <li key={`${item.kind}:${item.id}`}>
              <Link
                href={item.href}
                className="block truncate rounded-md px-2 py-1 text-xs hover:bg-accent"
                title={`${item.kind === "agent" ? "Agent" : "Incident"}: ${item.name}`}
              >
                <span className="text-muted-foreground">
                  {item.kind === "agent" ? "Agent" : "Incident"} ·{" "}
                </span>
                {item.name}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
