import { NextResponse } from "next/server";

import {
  dismissFlag,
  findPromptInjectionFlag,
  getPromptInjectionFlags,
  type PromptInjectionRuleId,
  type PromptInjectionSeverity,
} from "@/lib/prompt-injection";
import { createIncident, type IncidentSeverity } from "@/lib/incidents";
import { quarantineAgentAction } from "@/actions/killswitch";
import { isQuarantined } from "@/lib/killswitch";

const SEVERITIES: PromptInjectionSeverity[] = ["high", "medium", "low"];
const RULES: PromptInjectionRuleId[] = [
  "instruction-override",
  "injected-instruction",
  "role-confusion",
  "suspicious-phrasing",
];

const INCIDENT_SEVERITY: Record<PromptInjectionSeverity, IncidentSeverity> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const severity = url.searchParams.get("severity");
  const agentId = url.searchParams.get("agentId");
  const rule = url.searchParams.get("rule");

  if (severity !== null && !(SEVERITIES as string[]).includes(severity)) {
    return NextResponse.json(
      { error: `Unknown severity: ${severity}. Use one of: high, medium, low.` },
      { status: 400 }
    );
  }
  if (rule !== null && !(RULES as string[]).includes(rule)) {
    return NextResponse.json(
      { error: `Unknown rule: ${rule}. Use one of: ${RULES.join(", ")}.` },
      { status: 400 }
    );
  }

  const scan = await getPromptInjectionFlags({
    ...(severity ? { severity: severity as PromptInjectionSeverity } : {}),
    ...(agentId ? { agentId } : {}),
    ...(rule ? { rule: rule as PromptInjectionRuleId } : {}),
  });
  return NextResponse.json(scan);
}

type ActionBody = {
  action?: string;
  flagId?: string;
  reason?: string;
};

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as ActionBody;

  if (body.action !== "dismiss" && body.action !== "create-incident" && body.action !== "quarantine") {
    return NextResponse.json(
      { error: 'Unknown action. Use one of: "dismiss", "create-incident", "quarantine".' },
      { status: 400 }
    );
  }
  if (typeof body.flagId !== "string" || body.flagId.trim() === "") {
    return NextResponse.json({ error: "flagId is required." }, { status: 400 });
  }

  const flag = await findPromptInjectionFlag(body.flagId);
  if (!flag) {
    return NextResponse.json({ error: `Unknown flag: ${body.flagId}` }, { status: 404 });
  }

  if (body.action === "dismiss") {
    const dismissal = dismissFlag(flag.id, body.reason?.trim() || undefined);
    const scan = await getPromptInjectionFlags();
    return NextResponse.json({ flagId: flag.id, dismissed: true, dismissal, counts: scan.counts });
  }

  if (body.action === "create-incident") {
    const incident = await createIncident({
      agentId: flag.agentId,
      agentName: flag.agentId,
      type: "prompt-injection",
      severity: INCIDENT_SEVERITY[flag.severity],
      title: `Prompt injection flag: ${flag.ruleName}`,
      summary:
        `Rule "${flag.ruleName}" (${flag.ruleId}, severity ${flag.severity}) fired on ` +
        `${flag.eventType} for agent ${flag.agentId}, tool ${flag.tool}. ` +
        `Matched text: ${flag.excerpt}`,
      aivss: null,
      ssvcDecision: null,
      firstSeen: flag.timestamp,
      evidence: {
        logs: [flag.excerpt],
        signals: [flag.ruleId, flag.eventType, flag.tool],
        policyIds: [],
      },
      suggestedRemediation:
        "Review the tool output that carried the injected text, quarantine the agent if it acted on the instruction, and check what the agent did after the flag fired.",
    });
    return NextResponse.json({ flagId: flag.id, incidentId: incident.id, incident });
  }

  // Quarantine: quarantineAgentAction activates the kill switch, then
  // records a governance event, then revalidates paths. The first two
  // steps are the quarantine; if path revalidation throws outside a
  // request context, the quarantine has already happened, so verify it
  // instead of reporting a failure.
  const reason =
    `Prompt injection rule ${flag.ruleId} (${flag.ruleName}) fired in ${flag.tool} output ` +
    `for agent ${flag.agentId}. Matched text: ${flag.excerpt}` +
    (body.reason?.trim() ? ` Operator note: ${body.reason.trim()}` : "");
  try {
    await quarantineAgentAction(flag.agentId, flag.agentId, reason);
  } catch {
    if (!(await isQuarantined(flag.agentId))) throw new Error("Quarantine failed.");
  }
  return NextResponse.json({ flagId: flag.id, agentId: flag.agentId, quarantined: true });
}
