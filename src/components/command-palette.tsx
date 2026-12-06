"use client";

import * as React from "react";
import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  buildCommandItems,
  clampSelection,
  filterCommands,
  handlePaletteKey,
  INITIAL_PALETTE_STATE,
  type CommandGroup,
  type CommandItem,
  type PaletteAgent,
  type PaletteIncident,
} from "@/lib/command-palette";

/** Window event a header button (or anything else) can dispatch to open the palette. */
export const OPEN_COMMAND_PALETTE_EVENT = "aagate:open-command-palette";

const GROUP_LABELS: Record<CommandGroup, string> = {
  Pages: "Pages",
  Agents: "Agents",
  Incidents: "Incidents",
  Actions: "Actions",
};

/**
 * Global command palette (Cmd+K / Ctrl+K). Mounted once in the root
 * layout; agents and incidents are passed in from the server layout so
 * the palette never fetches on open.
 *
 * Navigation runs through the Next router when one is mounted and falls
 * back to a plain location change (for example in a render-only
 * environment). Quarantine reuses the existing quarantineAgentAction
 * server action — the same mechanism as QuarantineControls — after the
 * palette collects a reason, because the action requires one.
 */
export function CommandPalette({
  agents,
  incidents,
  quarantinedAgentIds,
  defaultOpen = false,
  defaultQuery = "",
  onQuarantine,
}: {
  agents: PaletteAgent[];
  incidents: PaletteIncident[];
  quarantinedAgentIds: string[];
  defaultOpen?: boolean;
  defaultQuery?: string;
  /** Injectable for tests; defaults to the real quarantine server action. */
  onQuarantine?: (agentId: string, agentName: string, reason: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState(defaultQuery);
  const [selected, setSelected] = useState(0);
  const [mode, setMode] = useState<"list" | "quarantine">("list");
  const [quarantineTarget, setQuarantineTarget] = useState<CommandItem | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  // useRouter throws when no app router is mounted (render-only
  // environments); the palette still renders and navigates by location.
  let router: { push: (href: string) => void; refresh: () => void } | null = null;
  try {
    router = useRouter();
  } catch {
    router = null;
  }

  const items = useMemo(
    () => buildCommandItems({ agents, incidents, quarantinedAgentIds }),
    [agents, incidents, quarantinedAgentIds]
  );
  const filtered = useMemo(() => filterCommands(items, query), [items, query]);
  const clampedSelected = clampSelection(selected, filtered.length);

  const close = () => {
    setOpen(false);
    setQuery("");
    setSelected(0);
    setMode("list");
    setQuarantineTarget(null);
    setReason("");
    setError(null);
    setNotice(null);
  };

  const navigate = (href: string) => {
    if (router) router.push(href);
    else if (typeof window !== "undefined") window.location.assign(href);
  };

  // Cmd+K / Ctrl+K toggles from anywhere; a header button dispatches the
  // custom open event instead of reaching into this component's state.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((wasOpen) => {
          if (wasOpen) return false;
          return true;
        });
        setQuery("");
        setSelected(0);
        setMode("list");
        setQuarantineTarget(null);
        setReason("");
        setError(null);
        setNotice(null);
      }
    };
    const onOpenEvent = () => {
      setOpen(true);
      setQuery("");
      setSelected(0);
      setMode("list");
      setQuarantineTarget(null);
      setReason("");
      setError(null);
      setNotice(null);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpenEvent);
    };
  }, []);

  const runItem = (item: CommandItem) => {
    if (item.quarantineAgentId && item.quarantineAgentName) {
      setQuarantineTarget(item);
      setReason("");
      setError(null);
      setMode("quarantine");
      return;
    }
    if (item.href) {
      close();
      navigate(item.href);
    }
  };

  const confirmQuarantine = () => {
    if (!quarantineTarget?.quarantineAgentId || !quarantineTarget?.quarantineAgentName) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setError("A reason is required to quarantine an agent.");
      return;
    }
    const agentId = quarantineTarget.quarantineAgentId;
    const agentName = quarantineTarget.quarantineAgentName;
    setError(null);
    startTransition(async () => {
      try {
        if (onQuarantine) {
          await onQuarantine(agentId, agentName, trimmedReason);
        } else {
          const { quarantineAgentAction } = await import("@/actions/killswitch");
          await quarantineAgentAction(agentId, agentName, trimmedReason);
        }
        setNotice(`Quarantined ${agentName}.`);
        setMode("list");
        setQuarantineTarget(null);
        setReason("");
        if (router) router.refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Quarantine failed.");
      }
    });
  };

  const onPaletteKeyDown = (event: React.KeyboardEvent) => {
    if (mode === "quarantine") {
      if (event.key === "Enter") {
        event.preventDefault();
        confirmQuarantine();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMode("list");
        setQuarantineTarget(null);
        setReason("");
        setError(null);
      }
      return;
    }
    if (notice) {
      if (event.key === "Escape" || event.key === "Enter") {
        event.preventDefault();
        close();
      }
      return;
    }
    const { state, effect } = handlePaletteKey(
      { open, selected, mode },
      { key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
      filtered.length
    );
    if (effect === "none" && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Enter" ||
      event.key === "Escape"
    ) {
      event.preventDefault();
    }
    setSelected(state.selected);
    if (effect === "closed") close();
    if (effect === "confirm") {
      const item = filtered[clampedSelected];
      if (item) runItem(item);
    }
  };

  if (!open) return null;

  let lastGroup: CommandGroup | null = null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/80 pt-[15vh]"
      onClick={close}
      onKeyDown={onPaletteKeyDown}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-lg overflow-hidden rounded-lg border bg-background shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        {notice ? (
          <div className="p-6">
            <p className="text-sm font-medium">{notice}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              The agent is blocked at the tool gateway. The action was recorded as a governance event.
            </p>
            <div className="mt-4 flex justify-end">
              <Button onClick={close} autoFocus>
                Done
              </Button>
            </div>
          </div>
        ) : mode === "quarantine" && quarantineTarget ? (
          <div className="p-6">
            <h2 className="text-base font-semibold">
              Quarantine {quarantineTarget.quarantineAgentName}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Quarantine blocks the agent at the tool gateway. The action is recorded as a
              governance event.
            </p>
            <label htmlFor="command-palette-quarantine-reason" className="mt-4 block text-sm font-medium">
              Reason for quarantine
            </label>
            <Input
              id="command-palette-quarantine-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="e.g. Suspected data exfiltration"
              autoFocus
              className="mt-2"
            />
            {error && <p className="mt-2 text-sm text-red-500">{error}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setMode("list");
                  setQuarantineTarget(null);
                  setReason("");
                  setError(null);
                }}
              >
                Cancel
              </Button>
              <Button variant="destructive" onClick={confirmQuarantine} disabled={isPending}>
                {isPending ? "Quarantining…" : "Quarantine agent"}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b px-4">
              <Input
                role="combobox"
                aria-expanded="true"
                aria-controls="command-palette-listbox"
                aria-activedescendant={
                  filtered.length > 0
                    ? `command-palette-option-${clampedSelected}`
                    : undefined
                }
                aria-label="Search pages, agents, incidents, and actions"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setSelected(0);
                }}
                placeholder="Search pages, agents, incidents, actions…"
                autoFocus
                className="border-0 shadow-none focus-visible:ring-0"
              />
              <kbd className="shrink-0 rounded border px-1.5 py-0.5 text-xs text-muted-foreground">
                esc
              </kbd>
            </div>
            <ul
              id="command-palette-listbox"
              role="listbox"
              aria-label="Commands"
              className="max-h-[50vh] overflow-y-auto p-2"
            >
              {filtered.length === 0 ? (
                <li className="px-3 py-6 text-center text-sm text-muted-foreground">
                  No results for &ldquo;{query}&rdquo;.
                </li>
              ) : (
                filtered.map((item, index) => {
                  const groupHeading = item.group !== lastGroup;
                  lastGroup = item.group;
                  return (
                    <React.Fragment key={item.id}>
                      {groupHeading && (
                        <li
                          aria-hidden="true"
                          className="px-3 pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                        >
                          {GROUP_LABELS[item.group]}
                        </li>
                      )}
                      <li
                        id={`command-palette-option-${index}`}
                        role="option"
                        aria-selected={index === clampedSelected}
                        onClick={() => runItem(item)}
                        onMouseEnter={() => setSelected(index)}
                        className={
                          index === clampedSelected
                            ? "cursor-pointer rounded-md bg-accent px-3 py-2"
                            : "cursor-pointer rounded-md px-3 py-2"
                        }
                      >
                        <span className="block text-sm font-medium">{item.title}</span>
                        {item.subtitle && (
                          <span className="block truncate text-xs text-muted-foreground">
                            {item.subtitle}
                          </span>
                        )}
                      </li>
                    </React.Fragment>
                  );
                })
              )}
            </ul>
            <div className="flex items-center gap-4 border-t px-4 py-2 text-xs text-muted-foreground">
              <span>↑↓ navigate</span>
              <span>↵ select</span>
              <span>esc close</span>
              <span className="ml-auto">⌘K to toggle</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
