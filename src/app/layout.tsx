import type { Metadata } from "next";
import "./globals.css";
import { DashboardLayout } from "@/components/dashboard-layout";
import { CommandPalette } from "@/components/command-palette";
import { getDemoAgents, getLiveAgents } from "@/lib/telemetry-agent-store";
import { listIncidents } from "@/lib/incidents";
import { listKillSwitches } from "@/lib/killswitch";

export const metadata: Metadata = {
  title: "AAGATE Dashboard",
  description: "Agentic AI Governance Assurance & Trust Engine",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Palette data only: demo + live agents, incidents, quarantined ids.
  // The palette is a convenience, so a failure here falls back to empty
  // lists instead of breaking the page.
  let agents: { id: string; name: string; status: string; riskScore: number }[] = [];
  let incidents: { id: string; title: string; severity: string; status: string }[] = [];
  let quarantinedAgentIds: string[] = [];
  try {
    const [demoAgents, liveAgents, incidentList, killSwitches] = await Promise.all([
      getDemoAgents(),
      getLiveAgents(),
      listIncidents(),
      listKillSwitches(),
    ]);
    const seen = new Set<string>();
    agents = [...demoAgents, ...liveAgents]
      .filter((agent) => {
        if (seen.has(agent.id)) return false;
        seen.add(agent.id);
        return true;
      })
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        status: agent.status,
        riskScore: agent.riskScore,
      }));
    incidents = incidentList.map((incident) => ({
      id: incident.id,
      title: incident.title,
      severity: incident.severity,
      status: incident.status,
    }));
    quarantinedAgentIds = killSwitches.map((entry) => entry.agentId);
  } catch {
    // Palette falls back to pages and actions only.
  }

  return (
    <html lang="en" className="dark">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
      </head>
      <body className="font-body antialiased">
        <DashboardLayout>{children}</DashboardLayout>
        <CommandPalette
          agents={agents}
          incidents={incidents}
          quarantinedAgentIds={quarantinedAgentIds}
        />
      </body>
    </html>
  );
}
