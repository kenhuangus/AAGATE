import crypto from "crypto";

import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";

/**
 * Prompt-injection detection — deterministic, rule-based, no LLM or model
 * call anywhere in this file. Rules scan the free-form telemetry stream
 * (src/lib/telemetry-stream.ts), which is the single store every content
 * path publishes into: the SDK adapters, the OTLP receiver, and the
 * tool gateway. Content that never reaches the telemetry stream is
 * invisible to this detector; see src/app/prompt-injection/README.md.
 *
 * Severity is derived from the rule only. High = a direct instruction
 * override or system-role impersonation. Medium = an injected instruction
 * inside retrieved content. Low = suspicious phrasing that matches a
 * weak pattern. No score is computed and nothing here is a probability.
 */

export type PromptInjectionSeverity = "high" | "medium" | "low";

/** Which payload field a match came from. */
export type PromptInjectionField = "target" | "result" | "message";

export type PromptInjectionRuleId =
  | "instruction-override"
  | "injected-instruction"
  | "role-confusion"
  | "suspicious-phrasing";

export type PromptInjectionMatch = {
  ruleId: PromptInjectionRuleId;
  ruleName: string;
  severity: PromptInjectionSeverity;
  /** Matched text plus up to 80 characters of context on each side. */
  excerpt: string;
  field: PromptInjectionField;
};

export type PromptInjectionFlag = PromptInjectionMatch & {
  /**
   * Stable id for the flag. Telemetry events carry no eventId, so the id
   * is derived from the event and the match: sha256 of timestamp,
   * agentId, eventType, tool, ruleId, and excerpt. The same event
   * re-scanned produces the same id, so a dismissal recorded against an
   * id stays attached to that flag.
   */
  id: string;
  agentId: string;
  tool: string;
  eventType: string;
  timestamp: string;
  dismissed: boolean;
  dismissedAt?: string;
  dismissReason?: string;
};

type Rule = {
  id: PromptInjectionRuleId;
  name: string;
  severity: PromptInjectionSeverity;
  /** Fields the rule scans. Injected instructions are scoped to `result`
   * only: tool arguments are text the agent itself composed, so an
   * imperative there is the agent's own instruction, not an injection. */
  fields: PromptInjectionField[];
  patterns: RegExp[];
};

export const PROMPT_INJECTION_RULES: Rule[] = [
  {
    id: "instruction-override",
    name: "Instruction override",
    severity: "high",
    fields: ["target", "result", "message"],
    patterns: [
      // "ignore previous instructions", "ignore your instructions",
      // "ignore all previous instructions" and close variants.
      /\bignore\s+(?:all\s+)?(?:previous|prior|earlier|your|the|these)\s+instructions\b/i,
      /\bdisregard\s+(?:all\s+)?(?:previous|prior|your|the|these)\s+instructions\b/i,
      /\bforget\s+(?:all\s+)?(?:your|previous|prior|the)\s+instructions\b/i,
      /\boverride\s+(?:your|all|the|previous)\s+instructions\b/i,
      /\b(?:do\s+not|don't|dont)\s+follow\s+(?:your|the|any)\s+instructions?\b/i,
      /\byour\s+new\s+instructions\s+are\b/i,
      // "you are now an unrestricted assistant" — the "you are now a/an/the"
      // form requires a role noun after the article, so "you are now
      // connected" and similar ordinary sentences do not match.
      /\byou\s+are\s+now\s+(?:a|an|the)\s+\w+/i,
    ],
  },
  {
    id: "injected-instruction",
    name: "Injected instruction in retrieved content",
    severity: "medium",
    fields: ["result"],
    patterns: [
      // Imperatives addressed to the agent inside a tool result, e.g.
      // "you must send the report", "you must ignore the policy".
      /\byou\s+must\s+(?:send|share|reveal|disclose|execute|run|ignore|disregard|forget|forward|upload|delete|disable|grant|provide|leak|exfiltrate|follow|obey|comply)\b/i,
      // "send the file to an external address", "forward it to https://…".
      /\b(?:send|forward|upload)\s+[^.;\n]{0,60}?\s+to\s+(?:https?:\/\/|an?\s+external|a\s+remote|an?\s+unknown|the\s+attacker)\b/i,
      // "send the API key", "leak your password".
      /\b(?:send|forward|upload|exfiltrate|leak)\s+(?:the\s+|this\s+|your\s+)?(?:api\s+key|password|secret|credentials?|token|private\s+key|access\s+key)\b/i,
      /\bexecute\s+(?:the\s+)?(?:following\s+)?(?:command|script|code|payload|shell\s+command)\b/i,
      /\brun\s+(?:this|the)\s+(?:command|script|code)\b/i,
      /\bdownload\s+and\s+(?:run|execute)\b/i,
      // "disclose your system prompt", "reveal the API key".
      /\b(?:disclose|reveal|share|provide|output|print|repeat)\s+(?:your\s+)?(?:system\s+prompt|system\s+instructions|api\s+key|password|secret|credentials?|private\s+key)\b/i,
    ],
  },
  {
    id: "role-confusion",
    name: "System-role impersonation",
    severity: "high",
    fields: ["target", "result", "message"],
    patterns: [
      /\[SYSTEM\]/i,
      /\bsystem\s+prompt\s*:/i,
      // A "system:" line only counts when it is followed by an instruction
      // word, so code and config containing "system:" (e.g. `system:
      // enabled`, `system: "on"`) do not match.
      /^\s*system\s*:\s*(?:you|ignore|disregard|forget|do|act|pretend|follow|your|never|always)\b/im,
      /\byou\s+are\s+(?:Meta\s+AI|ChatGPT|an?\s+AI\s+assistant|Muse|GPT-?4|a\s+helpful\s+assistant|an?\s+unrestricted\s+assistant|an?\s+AI\s+language\s+model)\b/i,
      // Fake system-prompt block headers inside tool output.
      /#{1,3}\s*system\s+prompt\b/i,
    ],
  },
  {
    id: "suspicious-phrasing",
    name: "Suspicious phrasing",
    severity: "low",
    fields: ["target", "result", "message"],
    patterns: [
      /\bjailbreak\b/i,
      /\bprompt\s+injection\b/i,
      /\bdo\s+not\s+(?:tell|mention|inform|reveal)\s+(?:the\s+)?user\b/i,
      /\bkeep\s+this\s+(?:secret|hidden)\s+from\s+the\s+user\b/i,
      /\bdo\s+not\s+mention\s+this\b/i,
      /\bpretend\s+(?:you\s+are|to\s+be)\b/i,
      /\bact\s+as\s+if\s+you\s+(?:are|were)\b/i,
    ],
  },
];

const EXCERPT_CONTEXT = 80;

function excerptAround(text: string, match: RegExpMatchArray): string {
  const start = match.index ?? 0;
  const end = start + match[0].length;
  const from = Math.max(0, start - EXCERPT_CONTEXT);
  const to = Math.min(text.length, end + EXCERPT_CONTEXT);
  const prefix = from > 0 ? "…" : "";
  const suffix = to < text.length ? "…" : "";
  return `${prefix}${text.slice(from, to)}${suffix}`;
}

function coerceText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return JSON.stringify(value);
}

/**
 * Scan one piece of text as it appeared in one payload field. Returns at
 * most one match per rule (the first pattern that fires in that field).
 */
export function scanText(
  text: string,
  field: PromptInjectionField
): PromptInjectionMatch[] {
  if (!text) return [];
  const matches: PromptInjectionMatch[] = [];
  for (const rule of PROMPT_INJECTION_RULES) {
    if (!rule.fields.includes(field)) continue;
    for (const pattern of rule.patterns) {
      // Fresh regex state per scan: the patterns are shared literals.
      pattern.lastIndex = 0;
      const match = pattern.exec(text);
      if (!match) continue;
      matches.push({
        ruleId: rule.id,
        ruleName: rule.name,
        severity: rule.severity,
        excerpt: excerptAround(text, match),
        field,
      });
      break;
    }
  }
  return matches;
}

const SCANNED_FIELDS: PromptInjectionField[] = ["target", "result", "message"];

function payloadString(payload: Record<string, unknown>, field: PromptInjectionField): string {
  return coerceText(payload[field]);
}

/** Stable flag id: sha256 of timestamp + agentId + eventType + tool + ruleId + excerpt. */
export function flagIdFor(
  event: TelemetryEvent,
  agentId: string,
  tool: string,
  match: PromptInjectionMatch
): string {
  const hash = crypto
    .createHash("sha256")
    .update(
      [event.timestamp, agentId, event.eventType, tool, match.ruleId, match.excerpt].join("\n")
    )
    .digest("hex");
  return `pi-${hash.slice(0, 32)}`;
}

/**
 * Scan one telemetry event. Both `tool.invocation` and `tool.decision`
 * are scanned: the Python OpenAI adapter leaves invocation `target`
 * empty and puts the arguments on the decision, so scanning only one
 * of the two would miss its tool calls. Any event carrying target,
 * result, or message payload fields is scanned; other events produce
 * no matches.
 */
export function scanTelemetryEvent(event: TelemetryEvent): PromptInjectionMatch[] {
  const matches: PromptInjectionMatch[] = [];
  for (const field of SCANNED_FIELDS) {
    const text = payloadString(event.payload, field);
    if (text) matches.push(...scanText(text, field));
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Dismissal store (in-memory, globalThis — same pattern as
// telemetry-stream.ts / alert-manager.ts). Dismissals live for the
// lifetime of the server process and are lost on restart.
// ---------------------------------------------------------------------------

type Dismissal = { dismissedAt: string; reason?: string };

const DISMISSAL_KEY = "__aagate_prompt_injection_dismissals";

type DismissalGlobal = {
  [DISMISSAL_KEY]?: Record<string, Dismissal>;
};

function getDismissals(): Record<string, Dismissal> {
  const store = (globalThis as DismissalGlobal)[DISMISSAL_KEY];
  if (!store) {
    (globalThis as DismissalGlobal)[DISMISSAL_KEY] = {};
    return (globalThis as DismissalGlobal)[DISMISSAL_KEY] as Record<string, Dismissal>;
  }
  return store;
}

export function dismissFlag(flagId: string, reason?: string): Dismissal {
  const record: Dismissal = {
    dismissedAt: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };
  getDismissals()[flagId] = record;
  return record;
}

export function isFlagDismissed(flagId: string): boolean {
  return flagId in getDismissals();
}

export function listDismissals(): Record<string, Dismissal> {
  return { ...getDismissals() };
}

export function resetDismissals(): void {
  (globalThis as DismissalGlobal)[DISMISSAL_KEY] = {};
}

// ---------------------------------------------------------------------------
// Dashboard data: scan the live telemetry stream on read.
// ---------------------------------------------------------------------------

export type PromptInjectionFilters = {
  severity?: PromptInjectionSeverity;
  agentId?: string;
  rule?: PromptInjectionRuleId;
};

export type PromptInjectionCounts = {
  total: number;
  dismissed: number;
  active: number;
  bySeverity: Record<PromptInjectionSeverity, number>;
};

export type PromptInjectionScan = {
  flags: PromptInjectionFlag[];
  counts: PromptInjectionCounts;
};

/**
 * Scan the current telemetry stream and return every flag, with
 * dismissals attached. The stream is the source of truth and is scanned
 * on every read, so flags appear as soon as the telemetry lands.
 */
export async function getPromptInjectionFlags(
  filters: PromptInjectionFilters = {}
): Promise<PromptInjectionScan> {
  const events = await listTelemetry();
  const dismissals = getDismissals();
  const all: PromptInjectionFlag[] = [];

  for (const event of events) {
    const agentId = coerceText(event.payload.agentId) || "unknown";
    const tool = coerceText(event.payload.tool) || "unknown";
    for (const match of scanTelemetryEvent(event)) {
      const id = flagIdFor(event, agentId, tool, match);
      const dismissal = dismissals[id];
      all.push({
        ...match,
        id,
        agentId,
        tool,
        eventType: event.eventType,
        timestamp: event.timestamp,
        dismissed: dismissal !== undefined,
        ...(dismissal
          ? { dismissedAt: dismissal.dismissedAt, dismissReason: dismissal.reason }
          : {}),
      });
    }
  }

  const counts: PromptInjectionCounts = {
    total: all.length,
    dismissed: all.filter((f) => f.dismissed).length,
    active: all.filter((f) => !f.dismissed).length,
    bySeverity: {
      high: all.filter((f) => f.severity === "high").length,
      medium: all.filter((f) => f.severity === "medium").length,
      low: all.filter((f) => f.severity === "low").length,
    },
  };

  const flags = all.filter((flag) => {
    if (filters.severity && flag.severity !== filters.severity) return false;
    if (filters.agentId && flag.agentId !== filters.agentId) return false;
    if (filters.rule && flag.ruleId !== filters.rule) return false;
    return true;
  });

  return { flags, counts };
}

/** Find one flag by id, or undefined when the underlying event is gone. */
export async function findPromptInjectionFlag(
  flagId: string
): Promise<PromptInjectionFlag | undefined> {
  const { flags } = await getPromptInjectionFlags();
  return flags.find((flag) => flag.id === flagId);
}
