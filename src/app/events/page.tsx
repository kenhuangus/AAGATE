"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { TelemetryEvent } from "@/lib/telemetry-stream";

const POLL_MS = 5000;

function agentIdOf(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.agentId === "string") return payload.agentId;
  const agent = payload.agent as Record<string, unknown> | undefined;
  if (agent && typeof agent.id === "string") return agent.id;
  return "—";
}

export default function LiveEventsPage() {
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [paused, setPaused] = useState(false);
  const [agentFilter, setAgentFilter] = useState("");
  const [agentSearch, setAgentSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/telemetry");
      if (!response.ok) throw new Error(`Telemetry request failed with ${response.status}.`);
      const data = (await response.json()) as { events: TelemetryEvent[] };
      setEvents(data.events);
      setUpdatedAt(new Date().toLocaleTimeString());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load telemetry.");
    }
  }, []);

  useEffect(() => {
    load();
    if (paused) return;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [load, paused]);

  const eventTypes = useMemo(
    () => Array.from(new Set(events.map((e) => e.eventType))).sort(),
    [events]
  );

  const filtered = events.filter((event) => {
    if (agentFilter && agentIdOf(event) !== agentFilter) return false;
    if (agentSearch && !agentIdOf(event).toLowerCase().includes(agentSearch.toLowerCase()))
      return false;
    if (typeFilter && event.eventType !== typeFilter) return false;
    return true;
  });

  const agentIds = useMemo(
    () => Array.from(new Set(events.map(agentIdOf))).filter((id) => id !== "—").sort(),
    [events]
  );

  return (
    <>
      <PageHeader
        title="Live Events"
        description="Telemetry events as they arrive, newest first. The list refreshes every 5 seconds unless paused."
      >
        <Button variant="outline" onClick={() => setPaused((p) => !p)}>
          {paused ? "Resume" : "Pause"}
        </Button>
      </PageHeader>

      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Filter</CardTitle>
            <CardDescription>
              {paused ? "Paused — showing the last loaded events." : "Live tail."}
              {updatedAt ? ` Last updated ${updatedAt}.` : ""}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-4">
            <div className="space-y-2">
              <Label htmlFor="event-agent">Agent</Label>
              <select
                id="event-agent"
                value={agentFilter}
                onChange={(e) => setAgentFilter(e.target.value)}
                className="rounded-md border bg-background px-3 py-2 text-sm"
              >
                <option value="">All agents</option>
                {agentIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="event-type">Event type</Label>
              <select
                id="event-type"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="rounded-md border bg-background px-3 py-2 text-sm"
              >
                <option value="">All types</option>
                {eventTypes.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="event-search">Agent id contains</Label>
              <Input
                id="event-search"
                value={agentSearch}
                onChange={(e) => setAgentSearch(e.target.value)}
                placeholder="e.g. report-summarizer"
                className="w-64"
              />
            </div>
          </CardContent>
        </Card>

        {error && <p className="text-sm text-red-500">{error}</p>}

        <Card>
          <CardHeader>
            <CardTitle>Events</CardTitle>
            <CardDescription>
              {filtered.length} event{filtered.length === 1 ? "" : "s"} shown.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {filtered.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No events yet. Register an agent with the SDK and send a heartbeat
                or a tool call — it appears here within seconds.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Event</TableHead>
                    <TableHead>Agent</TableHead>
                    <TableHead>Message</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.slice(0, 200).map((event, index) => {
                    const payload = event.payload as Record<string, unknown>;
                    const message =
                      typeof payload.message === "string" ? payload.message : "—";
                    const agentId = agentIdOf(event);
                    return (
                      <TableRow key={`${event.timestamp}-${index}`}>
                        <TableCell className="whitespace-nowrap">
                          {new Date(event.timestamp).toLocaleTimeString()}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{event.eventType}</Badge>
                        </TableCell>
                        <TableCell className="font-mono text-sm">
                          {agentId === "—" ? (
                            "—"
                          ) : (
                            <Link href={`/agent/${agentId}`} className="underline">
                              {agentId}
                            </Link>
                          )}
                        </TableCell>
                        <TableCell className="font-mono text-sm">{message}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
