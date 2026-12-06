"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RiskScoreChart } from "@/components/risk-score-chart";
import { SavedViews } from "@/components/saved-views";
import type { Agent, RiskHistory } from "@/lib/types";
import {
  filterAgents,
  filterRiskHistoryByRange,
  sortAgents,
  TIME_RANGE_LABELS,
  type OverviewMode,
  type RiskBand,
  type SortKey,
  type StatusFilter,
  type TimeRange,
} from "@/lib/agent-filters";
import { Bot, Plus, ShieldCheck, Shield, ShieldAlert } from "lucide-react";

export type OverviewAgent = Agent & {
  isDemo: boolean;
  isQuarantined: boolean;
};

const getStatusClass = (status: "Online" | "Offline" | "Warning") => {
  switch (status) {
    case "Online":
      return "bg-green-500";
    case "Offline":
      return "bg-gray-500";
    case "Warning":
      return "bg-yellow-500";
  }
};

const getRiskIcon = (score: number) => {
  if (score < 40) return <ShieldCheck className="w-5 h-5 text-green-500" />;
  if (score < 70) return <Shield className="w-5 h-5 text-yellow-500" />;
  return <ShieldAlert className="w-5 h-5 text-red-500" />;
};

export function AgentOverview({
  agents,
  riskHistory,
  mode,
}: {
  agents: OverviewAgent[];
  riskHistory: RiskHistory[];
  mode: OverviewMode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Filters are URL searchParams, so a saved view (path + query string)
  // reproduces them exactly and a reload shows the same filter.
  const parseStatus = (value: string | null): StatusFilter =>
    value === "Online" || value === "Warning" || value === "Offline" ? value : "All";
  const parseRiskBand = (value: string | null): RiskBand =>
    value === "low" || value === "medium" || value === "high" ? value : "all";
  const parseSortKey = (value: string | null): SortKey =>
    value === "risk-asc" || value === "checkin-desc" || value === "checkin-asc"
      ? value
      : "risk-desc";

  const [query, setQuery] = useState(() => searchParams.get("q") ?? "");
  const [status, setStatus] = useState<StatusFilter>(() => parseStatus(searchParams.get("status")));
  const [riskBand, setRiskBand] = useState<RiskBand>(() => parseRiskBand(searchParams.get("riskBand")));
  const [sortKey, setSortKey] = useState<SortKey>(() => parseSortKey(searchParams.get("sort")));
  const [range, setRange] = useState<TimeRange>("7d");
  const [updatedAt, setUpdatedAt] = useState<Date>(() => new Date());

  // Keep the URL in step with the filters (debounced so typing does not
  // rewrite the URL on every keystroke). The URL is what SavedViews saves.
  useEffect(() => {
    const timer = setTimeout(() => {
      const params = new URLSearchParams(searchParams.toString());
      if (query) params.set("q", query);
      else params.delete("q");
      if (status !== "All") params.set("status", status);
      else params.delete("status");
      if (riskBand !== "all") params.set("riskBand", riskBand);
      else params.delete("riskBand");
      if (sortKey !== "risk-desc") params.set("sort", sortKey);
      else params.delete("sort");
      params.set("mode", mode);
      router.replace(`${pathname}?${params.toString()}`);
    }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, status, riskBand, sortKey]);

  useEffect(() => {
    const timer = setInterval(() => {
      setUpdatedAt(new Date());
      router.refresh();
    }, 30_000);
    return () => clearInterval(timer);
  }, [router]);

  const setMode = (nextMode: OverviewMode) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("mode", nextMode);
    router.push(`${pathname}?${params.toString()}`);
  };

  const visibleAgents = useMemo(
    () => sortAgents(filterAgents(agents, { query, status, riskBand }), sortKey),
    [agents, query, status, riskBand, sortKey]
  );

  const chart = useMemo(
    () => filterRiskHistoryByRange(riskHistory, range),
    [riskHistory, range]
  );

  const currentQuery = useMemo(() => {
    const params = new URLSearchParams();
    params.set("mode", mode);
    if (query) params.set("q", query);
    if (status !== "All") params.set("status", status);
    if (riskBand !== "all") params.set("riskBand", riskBand);
    if (sortKey !== "risk-desc") params.set("sort", sortKey);
    return params.toString();
  }, [mode, query, status, riskBand, sortKey]);
  const rangeNote = chart.fellBackToAllHistory
    ? `No risk data in the last ${TIME_RANGE_LABELS[range]}; showing all available history instead.`
    : null;

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1" role="group" aria-label="Data source">
          <Button
            variant={mode === "live" ? "default" : "outline"}
            size="sm"
            onClick={() => setMode("live")}
          >
            Live data
          </Button>
          <Button
            variant={mode === "demo" ? "default" : "outline"}
            size="sm"
            onClick={() => setMode("demo")}
          >
            Demo data
          </Button>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            Updated at {updatedAt.toLocaleTimeString()} · auto-refreshes every 30 seconds
          </span>
          <Button asChild>
            <Link href="/agents/new">
              <Plus className="w-4 h-4" /> Add agent
            </Link>
          </Button>
        </div>
      </div>
      {mode === "demo" && (
        <p className="text-sm text-muted-foreground">
          Demo data: these four agents are sample data from July 2024, not live agents.
        </p>
      )}
      {mode === "live" && agents.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No live agents yet. Register your first agent with the Add agent button — it
          appears here as soon as it is registered.
        </p>
      )}

      <RiskScoreChart
        data={chart.data}
        title="Platform-Wide Risk Trend"
        description="Average risk score across all agents over time."
        range={range}
        onRangeChange={setRange}
        rangeNote={rangeNote}
      />

      <Card>
        <CardHeader>
          <CardTitle>All Agents</CardTitle>
          <CardDescription>Detailed list of all agents in the platform.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <div className="min-w-52 flex-1 space-y-1">
              <Label htmlFor="agent-search">Search</Label>
              <Input
                id="agent-search"
                placeholder="Search by name or id…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="status-filter">Status</Label>
              <Select value={status} onValueChange={(value) => setStatus(value as StatusFilter)}>
                <SelectTrigger id="status-filter" className="w-36">
                  <SelectValue placeholder="All statuses" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="All">All statuses</SelectItem>
                  <SelectItem value="Online">Online</SelectItem>
                  <SelectItem value="Warning">Warning</SelectItem>
                  <SelectItem value="Offline">Offline</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="risk-filter">Risk band</Label>
              <Select value={riskBand} onValueChange={(value) => setRiskBand(value as RiskBand)}>
                <SelectTrigger id="risk-filter" className="w-36">
                  <SelectValue placeholder="All risk bands" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All risk bands</SelectItem>
                  <SelectItem value="low">Under 40</SelectItem>
                  <SelectItem value="medium">40–69</SelectItem>
                  <SelectItem value="high">70 and over</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="sort">Sort by</Label>
              <Select value={sortKey} onValueChange={(value) => setSortKey(value as SortKey)}>
                <SelectTrigger id="sort" className="w-44">
                  <SelectValue placeholder="Sort by" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="risk-desc">Risk score: high to low</SelectItem>
                  <SelectItem value="risk-asc">Risk score: low to high</SelectItem>
                  <SelectItem value="checkin-desc">Last check-in: newest</SelectItem>
                  <SelectItem value="checkin-asc">Last check-in: oldest</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="mb-4 border-t pt-4">
            <SavedViews path="/" currentQuery={currentQuery} />
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Status</TableHead>
                <TableHead>Agent</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className="text-center">Risk Score</TableHead>
                <TableHead>Last Check-in</TableHead>
                <TableHead className="text-right">Model</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleAgents.map((agent) => (
                <TableRow key={agent.id} className="cursor-pointer hover:bg-accent">
                  <TableCell>
                    <Link href={`/agent/${agent.id}`} className="flex items-center gap-2">
                      <span className={cn("h-2.5 w-2.5 rounded-full", getStatusClass(agent.status))}></span>
                      <span>{agent.status}</span>
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Link href={`/agent/${agent.id}`} className="font-medium flex items-center gap-2">
                      <Bot />
                      {agent.name}
                      {agent.isDemo && (
                        <Badge variant="secondary">Demo</Badge>
                      )}
                      {agent.isQuarantined && (
                        <Badge variant="destructive">Quarantined</Badge>
                      )}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Link href={`/agent/${agent.id}`}>
                      <Badge variant="outline">{agent.type}</Badge>
                    </Link>
                  </TableCell>
                  <TableCell className="text-center">
                    <Link href={`/agent/${agent.id}`} className="flex items-center justify-center gap-2">
                      {getRiskIcon(agent.riskScore)}
                      <span>{agent.riskScore}</span>
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Link href={`/agent/${agent.id}`}>
                      {new Date(agent.lastCheckIn).toLocaleString()}
                    </Link>
                  </TableCell>
                  <TableCell className="text-right">
                    <Link href={`/agent/${agent.id}`}>{agent.model}</Link>
                  </TableCell>
                </TableRow>
              ))}
              {visibleAgents.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-muted-foreground">
                    No agents match these filters.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
