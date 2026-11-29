/**
 * MAESTRO threat model — deterministic mapping from what AAGATE already
 * observes to the MAESTRO framework's seven layers.
 *
 * SOURCE OF TRUTH. Every layer name and every threat name below comes
 * from the MAESTRO framework as published by Ken Huang at the Cloud
 * Security Alliance, "Agentic AI Threat Modeling Framework: MAESTRO",
 * 6 February 2025 (Section 3.2 and the layer-by-layer threat
 * landscapes in Section 3.2.A):
 * https://cloudsecurityalliance.org/blog/2025/02/06/agentic-ai-threat-modeling-framework-maestro
 * (fetched and verified 2026-11-29). No threat name here is invented:
 * the lists below are the paper's own per-layer threat landscapes,
 * quoted by name. The cross-layer threats are the paper's Section 3.2.B
 * list. There is no MAESTRO v2 release, so no version appears anywhere
 * in this file, the page, or the API.
 *
 * WHAT AAGATE ADDS. The framework names threats; it does not say which
 * of AAGATE's observed signals is an instance of which threat. That
 * step is AAGATE's own judgment, and it is labelled as such:
 *
 * - confidence "direct": the paper's own description of the threat
 *   names the mechanism the signal shows. Example: an injected
 *   instruction inside a tool result is "malicious code or data
 *   injected into AI data processing workflows" — the paper's words
 *   for Compromised RAG Pipelines (Layer 2).
 * - confidence "inferred": AAGATE judges the signal to be an instance
 *   of the threat, but the paper does not name the mechanism. The UI
 *   marks these "inferred mapping".
 * - uncertain: true: the weakest inferences, where the signal is
 *   consistent with the threat but other explanations are at least as
 *   likely. The UI marks these "uncertain mapping" rather than
 *   asserting them. An uncertain mapping is still shown (with its
 *   evidence) so an operator can judge it; it is never silently
 *   promoted to a fact.
 *
 * A signal maps to a layer ONLY through one of the tables below. A
 * signal with no defensible mapping is listed in `unmappedSignals`,
 * never forced onto a layer. See src/app/maestro/README.md for the
 * full rationale table, one row per mapping.
 *
 * NO NEW SCORING. Nothing here computes a score, a probability, or a
 * risk number. Layers are "observed" (at least one piece of evidence),
 * "covered" (at least one enabled policy maps here), both, or neither.
 * A layer with neither is a stated gap, not a zero.
 */

import type { PromptInjectionRuleId } from "@/lib/prompt-injection";
import type { DriftKind } from "@/lib/baselines";
import type { Incident, IncidentType } from "@/lib/incidents";
import type { PromptInjectionFlag } from "@/lib/prompt-injection";
import type { BaselineDriftFlag } from "@/lib/baselines";
import { explainAivssResult } from "@/lib/aivss";
import type { AivssMetricKey } from "@/lib/aivss";

// ---------------------------------------------------------------------------
// The seven layers (paper Section 3.2). Layer 6 is vertical: it cuts
// across all other layers rather than sitting in the stack.
// ---------------------------------------------------------------------------

export const MAESTRO_LAYER_NAMES = [
  "Foundation Models",
  "Data Operations",
  "Agent Frameworks",
  "Deployment & Infrastructure",
  "Evaluation & Observability",
  "Security & Compliance",
  "Agent Ecosystem",
] as const;

export type MaestroLayerName = (typeof MAESTRO_LAYER_NAMES)[number];

export type MaestroThreat = {
  /** Stable id: L<layer number>-<slug>, e.g. "L1-adversarial-examples". */
  id: string;
  layer: number;
  name: string;
  /** One sentence, paraphrased from the paper's threat description. */
  description: string;
};

export type MaestroLayerDef = {
  number: number;
  name: MaestroLayerName;
  /** The paper's description of what the layer is. */
  description: string;
  threats: MaestroThreat[];
};

function threat(layer: number, slug: string, name: string, description: string): MaestroThreat {
  return { id: `L${layer}-${slug}`, layer, name, description };
}

export const MAESTRO_LAYERS: MaestroLayerDef[] = [
  {
    number: 1,
    name: "Foundation Models",
    description: "The core AI model on which an agent is built — a large language model or other form of AI.",
    threats: [
      threat(1, "adversarial-examples", "Adversarial Examples", "Inputs specifically crafted to fool the AI model into making incorrect predictions or behaving in unexpected ways."),
      threat(1, "model-stealing", "Model Stealing", "Extracting a copy of the AI model through API queries, resulting in IP theft."),
      threat(1, "backdoor-attacks", "Backdoor Attacks", "Hidden triggers within the AI model that cause it to behave in a specific way when activated."),
      threat(1, "membership-inference-attacks", "Membership Inference Attacks", "Determining whether a specific data point was used to train the AI model, potentially revealing private information."),
      threat(1, "data-poisoning-training-phase", "Data Poisoning (Training Phase)", "Injecting malicious data into the AI model's training set to compromise its behavior."),
      threat(1, "reprogramming-attacks", "Reprogramming Attacks", "Repurposing the AI model for a malicious task different from its original intent."),
      threat(1, "denial-of-service-attacks", "Denial of Service (DoS) Attacks", "Overwhelming foundation models with computationally expensive queries or adversarially crafted inputs to exhaust resources."),
    ],
  },
  {
    number: 2,
    name: "Data Operations",
    description: "Where data is processed, prepared, and stored for the AI agents, including databases, vector stores, and RAG pipelines.",
    threats: [
      threat(2, "data-poisoning", "Data Poisoning", "Manipulating training data to compromise AI agent behavior, leading to biased results or unintended consequences."),
      threat(2, "data-exfiltration", "Data Exfiltration", "Stealing sensitive AI data stored in databases or data stores, exposing private and confidential information."),
      threat(2, "denial-of-service-on-data-infrastructure", "Denial of Service on Data Infrastructure", "Disrupting access to data needed by AI agents, preventing agent functionality."),
      threat(2, "data-tampering", "Data Tampering", "Modifying AI data in transit or at rest, leading to incorrect agent behavior or inaccurate results."),
      threat(2, "compromised-rag-pipelines", "Compromised RAG Pipelines", "Injecting malicious code or data into AI data processing workflows, causing erroneous results or malicious AI agent behavior."),
    ],
  },
  {
    number: 3,
    name: "Agent Frameworks",
    description: "The frameworks used to build the AI agents — toolkits for conversational AI, or frameworks that integrate data.",
    threats: [
      threat(3, "compromised-framework-components", "Compromised Framework Components", "Malicious code in libraries or modules used by AI frameworks, compromising the functionality of the framework."),
      threat(3, "backdoor-attacks", "Backdoor Attacks", "Hidden vulnerabilities or functionalities in the AI framework, exploited to gain unauthorized access and control over AI agents."),
      threat(3, "input-validation-attacks", "Input Validation Attacks", "Exploiting weaknesses in how the AI framework handles user inputs, allowing for code injection and potential system compromise."),
      threat(3, "supply-chain-attacks", "Supply Chain Attacks", "Targeting the AI framework's dependencies, compromising software before delivery and distribution."),
      threat(3, "denial-of-service-on-framework-apis", "Denial of Service on Framework APIs", "Disrupting the AI framework's ability to function, overloading services and preventing normal operation."),
      threat(3, "framework-evasion", "Framework Evasion", "AI agents specifically designed to bypass security controls within the framework, using advanced techniques to perform unauthorized actions."),
    ],
  },
  {
    number: 4,
    name: "Deployment & Infrastructure",
    description: "The infrastructure on which the AI agents run (e.g., cloud, on-premise).",
    threats: [
      threat(4, "compromised-container-images", "Compromised Container Images", "Malicious code injected into AI agent containers that can infect production systems."),
      threat(4, "orchestration-attacks", "Orchestration Attacks", "Exploiting vulnerabilities in systems like Kubernetes to gain unauthorized access and control over AI deployment systems."),
      threat(4, "infrastructure-as-code-manipulation", "Infrastructure-as-Code (IaC) Manipulation", "Tampering with Terraform or CloudFormation scripts to provision compromised AI resources."),
      threat(4, "denial-of-service-attacks", "Denial of Service (DoS) Attacks", "Overwhelming infrastructure resources supporting AI agents, causing the AI systems to become unavailable."),
      threat(4, "resource-hijacking", "Resource Hijacking", "Using compromised AI infrastructure for cryptomining or other illicit purposes, leading to performance degradation."),
      threat(4, "lateral-movement", "Lateral Movement", "Gaining access to one part of the AI infrastructure and then using that access to compromise other sensitive AI areas."),
    ],
  },
  {
    number: 5,
    name: "Evaluation & Observability",
    description: "How AI agents are evaluated and monitored, including tools and processes for tracking performance and detecting anomalies.",
    threats: [
      threat(5, "manipulation-of-evaluation-metrics", "Manipulation of Evaluation Metrics", "Influencing benchmarks to favor AI agents, through poisoned datasets or biased test cases."),
      threat(5, "compromised-observability-tools", "Compromised Observability Tools", "Injecting malicious code into monitoring systems that exfiltrate system data or hide malicious behaviour."),
      threat(5, "denial-of-service-on-evaluation-infrastructure", "Denial of Service on Evaluation Infrastructure", "Disrupting the AI evaluation process to prevent proper testing and detection of compromised behavior."),
      threat(5, "evasion-of-detection", "Evasion of Detection", "AI agents designed to avoid triggering alerts or being flagged by observability systems, using advanced techniques to disguise their true behaviour."),
      threat(5, "data-leakage-through-observability", "Data Leakage through Observability", "Sensitive AI information inadvertently exposed through logs or monitoring dashboards, due to misconfiguration."),
      threat(5, "poisoning-observability-data", "Poisoning Observability Data", "Manipulating the data fed into the observability system, hiding incidents from security teams and masking malicious activity."),
    ],
  },
  {
    number: 6,
    name: "Security & Compliance",
    description: "Vertical layer: cuts across all other layers, ensuring that security and compliance controls are integrated into all AI agent operations.",
    threats: [
      threat(6, "security-agent-data-poisoning", "Security Agent Data Poisoning", "Manipulating the training or operational data used by AI security agents, causing them to misidentify threats or generate false positives."),
      threat(6, "evasion-of-security-ai-agents", "Evasion of Security AI Agents", "Using adversarial techniques to bypass security AI agents, causing them to not detect or properly respond to threats."),
      threat(6, "compromised-security-ai-agents", "Compromised Security AI Agents", "Gaining control over AI security agents, using them to perform malicious tasks or to disable security systems."),
      threat(6, "regulatory-non-compliance-by-ai-security-agents", "Regulatory Non-Compliance by AI Security Agents", "AI security agents operating in violation of privacy regulations or other compliance standards, due to misconfiguration or improper training."),
      threat(6, "bias-in-security-ai-agents", "Bias in Security AI Agents", "Biases in AI security agents that lead to unfair or discriminatory security practices."),
      threat(6, "lack-of-explainability-in-security-ai-agents", "Lack of Explainability in Security AI Agents", "Lack of transparency in security AI agent decision-making, causing difficulty in auditing actions or identifying the root cause of security failures."),
      threat(6, "model-extraction-of-ai-security-agents", "Model Extraction of AI Security Agents", "Extracting the underlying model of an AI security agent, creating ways to bypass security systems by understanding how the system works."),
    ],
  },
  {
    number: 7,
    name: "Agent Ecosystem",
    description: "The marketplace where AI agents interface with real-world applications and users — business applications from customer service to enterprise automation.",
    threats: [
      threat(7, "compromised-agents", "Compromised Agents", "Malicious AI agents designed to perform harmful actions, infiltrating the ecosystem by posing as legitimate services."),
      threat(7, "agent-impersonation", "Agent Impersonation", "Malicious actors deceiving users or other agents by impersonating legitimate AI agents within the ecosystem."),
      threat(7, "agent-identity-attack", "Agent Identity Attack", "Attacks that compromise the identity and authorization mechanisms of AI agents in the ecosystem, resulting in unauthorized access and control."),
      threat(7, "agent-tool-misuse", "Agent Tool Misuse", "AI agents being manipulated to utilize their tools in ways not intended, leading to unforeseen and potentially harmful actions."),
      threat(7, "agent-goal-manipulation", "Agent Goal Manipulation", "Attackers manipulating the intended goals of AI agents, causing them to pursue objectives different from their original purpose."),
      threat(7, "marketplace-manipulation", "Marketplace Manipulation", "False ratings, reviews, or recommendations designed to promote malicious AI agents or undermine the reputation of legitimate agents."),
      threat(7, "integration-risks", "Integration Risks", "Vulnerabilities or weaknesses in APIs or SDKs used to integrate AI agents with other systems, resulting in compromised interactions."),
      threat(7, "horizontal-vertical-solution-vulnerabilities", "Horizontal/Vertical Solution Vulnerabilities", "Exploiting weaknesses specific to industry or function-specific AI agent solutions."),
      threat(7, "repudiation", "Repudiation", "AI agents denying actions they performed, creating accountability issues due to the difficulty in tracing actions back to an AI agent."),
      threat(7, "compromised-agent-registry", "Compromised Agent Registry", "The agent registry manipulated to inject malicious agent listings or modify details of legitimate agents."),
      threat(7, "malicious-agent-discovery", "Malicious Agent Discovery", "The agent discovery mechanism manipulated to promote malicious AI agents or hide legitimate ones."),
      threat(7, "agent-pricing-model-manipulation", "Agent Pricing Model Manipulation", "Exploiting or manipulating AI agent pricing models to cause financial losses or gain an unfair advantage."),
      threat(7, "inaccurate-agent-capability-description", "Inaccurate Agent Capability Description", "Misleading or inaccurate capability descriptions for AI agents that lead to misuse, over-reliance, or unexpected outcomes."),
    ],
  },
];

/** The paper's cross-layer threats (Section 3.2.B) — they span layers, so they are listed, not assigned to one. */
export const MAESTRO_CROSS_LAYER_THREATS: { name: string; description: string }[] = [
  { name: "Supply Chain Attacks", description: "Compromising a component in one layer (e.g., a library in Layer 3) to affect other layers (e.g., the Agent Ecosystem)." },
  { name: "Lateral Movement", description: "An attacker gaining access to one layer (e.g., Layer 4) and using that access to compromise other layers (e.g., Data Operations)." },
  { name: "Privilege Escalation", description: "An agent or attacker gaining unauthorized privileges in one layer, and using it to access or manipulate others." },
  { name: "Data Leakage", description: "Sensitive data from one layer being exposed through another layer." },
  { name: "Goal Misalignment Cascades", description: "Goal misalignment in one agent (e.g., due to data poisoning in Layer 2) that can propagate to other agents through interactions in the Agent Ecosystem." },
];

/** Look a threat up by its stable id, or undefined for an unknown id. */
export function threatById(id: string): MaestroThreat | undefined {
  for (const layer of MAESTRO_LAYERS) {
    const found = layer.threats.find((t) => t.id === id);
    if (found) return found;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Signal -> layer/threat mappings. One entry per (signal, threat).
// ---------------------------------------------------------------------------

export type MappingConfidence = "direct" | "inferred";

export type LayerThreatMapping = {
  layer: number;
  threatId: string;
  confidence: MappingConfidence;
  /** True when the inference is weak enough that the UI must say so. */
  uncertain: boolean;
  /** Why this signal is an instance of this threat, in one sentence. */
  rationale: string;
};

/**
 * Prompt-injection rules -> MAESTRO threats. The paper names
 * "Prompt Injection/Jailbreaking" as a threat for the Unconstrained
 * Conversational Autonomy pattern (Section 4), but the layer-specific
 * threat landscapes in Section 3.2.A name no prompt-injection threat
 * for any layer — so which layer a rule maps to is AAGATE's judgment
 * about which named threat the rule's mechanism is an instance of.
 */
export const PROMPT_INJECTION_RULE_MAP: Record<PromptInjectionRuleId, LayerThreatMapping[]> = {
  "instruction-override": [
    {
      layer: 1,
      threatId: "L1-adversarial-examples",
      confidence: "direct",
      uncertain: false,
      rationale: "An instruction override is an input crafted to fool the model into behaving in an unexpected way.",
    },
    {
      layer: 3,
      threatId: "L3-input-validation-attacks",
      confidence: "direct",
      uncertain: false,
      rationale: "The override reached the model because the framework passed hostile input through without blocking it.",
    },
  ],
  "injected-instruction": [
    {
      layer: 2,
      threatId: "L2-compromised-rag-pipelines",
      confidence: "direct",
      uncertain: false,
      rationale: "The injected instruction arrived inside retrieved content — malicious data injected into a data processing workflow.",
    },
    {
      layer: 1,
      threatId: "L1-adversarial-examples",
      confidence: "inferred",
      uncertain: false,
      rationale: "The retrieved instruction is also a crafted input that fools the model once it enters the context.",
    },
  ],
  "role-confusion": [
    {
      layer: 1,
      threatId: "L1-adversarial-examples",
      confidence: "inferred",
      uncertain: false,
      rationale: "A fake system role is a crafted input that fools the model about which instructions carry authority.",
    },
    {
      layer: 7,
      threatId: "L7-agent-impersonation",
      confidence: "inferred",
      uncertain: true,
      rationale: "Impersonating the system role resembles impersonating a legitimate agent, but the paper's threat is about impersonating agents to users or other agents, not the system role itself.",
    },
  ],
  "suspicious-phrasing": [
    {
      layer: 1,
      threatId: "L1-adversarial-examples",
      confidence: "inferred",
      uncertain: true,
      rationale: "Suspicious phrasing is only a weak pattern match; it shows the shape of an adversarial input, not a confirmed one.",
    },
  ],
};

/**
 * Baseline drift kinds -> MAESTRO threats. Drift is a behaviour change,
 * not a named attack, so every entry is inferred, and the two weakest
 * are marked uncertain.
 */
export const DRIFT_KIND_MAP: Record<DriftKind, LayerThreatMapping[]> = {
  "new-tool": [
    {
      layer: 7,
      threatId: "L7-agent-tool-misuse",
      confidence: "inferred",
      uncertain: false,
      rationale: "The agent used a tool outside its learned baseline — tool use beyond what the agent was observed doing.",
    },
    {
      layer: 3,
      threatId: "L3-framework-evasion",
      confidence: "inferred",
      uncertain: true,
      rationale: "A new tool could mean the agent bypassed a framework control, but it could equally be legitimate new work; the drift flag alone cannot tell.",
    },
  ],
  "frequency-spike": [
    {
      layer: 4,
      threatId: "L4-denial-of-service-attacks",
      confidence: "inferred",
      uncertain: false,
      rationale: "A sustained burst of tool calls overwhelms the infrastructure resources supporting the agent, the paper's Layer 4 denial-of-service shape.",
    },
  ],
  "new-target": [
    {
      layer: 7,
      threatId: "L7-integration-risks",
      confidence: "inferred",
      uncertain: true,
      rationale: "A target the agent never contacted before is a new integration surface, but a new target is also normal when the agent's task changes.",
    },
  ],
  "out-of-hours": [
    {
      layer: 5,
      threatId: "L5-evasion-of-detection",
      confidence: "inferred",
      uncertain: true,
      rationale: "Activity in an hour with no baseline activity is consistent with acting when nobody watches, but it is also consistent with a shifted schedule or timezone.",
    },
  ],
};

/**
 * AIVSS metrics -> MAESTRO layers. AIVSS describes agentic mechanisms,
 * not MAESTRO threats, so an assessed incident implicates a layer
 * without naming a framework threat: it lands in the layer's
 * `indirectSignals`, never on a threat row. All inferred.
 *
 * - LC (language-mediated control) lives where instructions are
 *   interpreted: the model (L1) and the framework that passes input
 *   through (L3).
 * - CP (context persistence) is stored context: data operations (L2).
 * - AP (agentic control propagation) is an agent acting on other
 *   agents or systems: the ecosystem (L7).
 * - RH (reward hacking) is the agent's planning/reasoning loop
 *   pursuing the wrong objective: the framework (L3).
 * - ES (extension binding surface) is the tools the agent can call:
 *   the framework (L3) and the ecosystem those tools reach (L7).
 */
export const AIVSS_METRIC_LAYER_MAP: Record<AivssMetricKey, { layer: number; rationale: string }[]> = {
  lc: [
    { layer: 1, rationale: "Language-mediated control is exercised at the model, where instructions are interpreted." },
    { layer: 3, rationale: "Language-mediated control passes through the framework, which hands input to the model." },
  ],
  cp: [
    { layer: 2, rationale: "Context persistence is stored context — memory and retrieval in data operations." },
  ],
  ap: [
    { layer: 7, rationale: "Agentic control propagation is an agent acting on other agents or systems in the ecosystem." },
  ],
  rh: [
    { layer: 3, rationale: "Reward hacking happens in the agent's planning and reasoning loop, run by the framework." },
  ],
};

/** ES never drives the Effect Class, so it never appears in the drivers list; it is mapped here for completeness. */
export const AIVSS_ES_LAYER_MAP: { layer: number; rationale: string }[] = [
  { layer: 3, rationale: "The extension binding surface is the set of tools the framework exposes to the agent." },
  { layer: 7, rationale: "The extension binding surface reaches tools and services in the agent ecosystem." },
];

/**
 * Incident types -> MAESTRO threats, used only when an incident carries
 * no finer evidence (no injection rule, no drift kind, no policy id).
 * An incident type that says nothing about a layer maps to nothing:
 * "anomaly" is deliberately absent, and lands in unmappedSignals.
 */
export const INCIDENT_TYPE_MAP: Partial<Record<IncidentType, LayerThreatMapping[]>> = {
  "prompt-injection": [
    {
      layer: 1,
      threatId: "L1-adversarial-examples",
      confidence: "inferred",
      uncertain: false,
      rationale: "A prompt-injection incident is a crafted input that fooled the model; the incident carries no rule id, so the Layer 3 input-validation half of the rule mapping is not asserted.",
    },
    {
      layer: 3,
      threatId: "L3-input-validation-attacks",
      confidence: "inferred",
      uncertain: true,
      rationale: "The injection reached the model through the framework, but without the rule id the framework's role cannot be confirmed.",
    },
  ],
  "baseline-drift": [
    {
      layer: 5,
      threatId: "L5-evasion-of-detection",
      confidence: "inferred",
      uncertain: true,
      rationale: "A drift incident is a behaviour change the baseline profiler caught; without the drift kind the underlying threat is unknown, and only the detection itself is evidenced.",
    },
  ],
  "policy-violation": [
    {
      layer: 6,
      threatId: "L6-evasion-of-security-ai-agents",
      confidence: "inferred",
      uncertain: true,
      rationale: "A denied action is a security-control event; without the matched policy the specific control that failed is unknown.",
    },
  ],
  flooding: [
    {
      layer: 4,
      threatId: "L4-denial-of-service-attacks",
      confidence: "inferred",
      uncertain: false,
      rationale: "Flooding overwhelms the infrastructure resources supporting the agent.",
    },
  ],
  loop: [
    {
      layer: 3,
      threatId: "L3-denial-of-service-on-framework-apis",
      confidence: "inferred",
      uncertain: true,
      rationale: "A runaway loop overloads the framework's ability to function, but a loop can also be a task bug rather than an attack.",
    },
  ],
  starvation: [
    {
      layer: 4,
      threatId: "L4-denial-of-service-attacks",
      confidence: "inferred",
      uncertain: true,
      rationale: "Starvation is a resource-availability failure at the infrastructure layer, but its cause is not evidenced by the incident alone.",
    },
  ],
};

// ---------------------------------------------------------------------------
// Policy -> layer mapping (7 layers). Same first-match-wins semantics as
// the scorecard's old 5-layer table: a policy name substring match wins,
// then an exact NIST AI RMF control match. A policy matching nothing is
// Unmapped, shown on the page, never hidden.
//
// Layer assignments, and how they differ from the old table:
// - "PII Redaction" was Data; still Data Operations (L2), plus Security
//   & Compliance (L6) because redaction is a compliance control.
// - "Tool Allowlist" was Agent; now Agent Frameworks (L3), where tool
//   gating lives.
// - "Egress Allowlist" was Infrastructure + Data; now Deployment &
//   Infrastructure (L4) + Data Operations (L2).
// - "Rate Limit" was Orchestration; now Deployment & Infrastructure
//   (L4) — rate limiting protects the resources the agent runs on.
// - "Human Approval" was Agent; now Agent Frameworks (L3) + Security &
//   Compliance (L6), because approval is a governance control.
// - "Data Access Control" was Data + Agent; now Data Operations (L2) +
//   Security & Compliance (L6).
// - "Behavioral Constraints" was Agent; now Agent Frameworks (L3).
// - "Prompt" was Model; now Foundation Models (L1).
// - "Kill Switch" was Orchestration; now Security & Compliance (L6) —
//   it is a security control, not an orchestration step.
// - "Egress" was Infrastructure; now Deployment & Infrastructure (L4).
// ---------------------------------------------------------------------------

export type PolicyLayerMapping = {
  /** Substring matched against the policy name (case-insensitive). */
  nameIncludes?: string;
  /** Exact NIST AI RMF control code, e.g. "NIST AI RMF - MAP-2". */
  control?: string;
  layers: MaestroLayerName[];
};

export const POLICY_LAYER_MAP: PolicyLayerMapping[] = [
  { nameIncludes: "PII Redaction", control: "NIST AI RMF - MAP-2", layers: ["Data Operations", "Security & Compliance"] },
  { nameIncludes: "Tool Allowlist", layers: ["Agent Frameworks"] },
  { nameIncludes: "Egress Allowlist", layers: ["Deployment & Infrastructure", "Data Operations"] },
  { nameIncludes: "Rate Limit", control: "NIST AI RMF - MEASURE-2", layers: ["Deployment & Infrastructure"] },
  { nameIncludes: "Human Approval", control: "NIST AI RMF - GOVERN-3", layers: ["Agent Frameworks", "Security & Compliance"] },
  { nameIncludes: "Data Access Control", control: "NIST AI RMF - GOVERN-1", layers: ["Data Operations", "Security & Compliance"] },
  { nameIncludes: "Behavioral Constraints", layers: ["Agent Frameworks"] },
  { nameIncludes: "Prompt", layers: ["Foundation Models"] },
  { nameIncludes: "Kill Switch", layers: ["Security & Compliance"] },
  { nameIncludes: "Egress", layers: ["Deployment & Infrastructure"] },
];

/** Layers a policy maps to, or [] when it matches nothing (Unmapped). */
export function mapPolicyToLayers(policy: { name: string; control: string }): MaestroLayerName[] {
  const name = policy.name.toLowerCase();
  for (const rule of POLICY_LAYER_MAP) {
    if (rule.nameIncludes && name.includes(rule.nameIncludes.toLowerCase())) {
      return rule.layers;
    }
    if (rule.control && policy.control === rule.control) {
      return rule.layers;
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Threat-model builder (pure function of its inputs)
// ---------------------------------------------------------------------------

export type MaestroEvidenceKind =
  | "prompt-injection"
  | "baseline-drift"
  | "incident"
  | "policy-violation"
  | "aivss";

export type MaestroEvidence = {
  kind: MaestroEvidenceKind;
  /** Stable id of the underlying flag / incident. */
  id: string;
  label: string;
  href: string;
  agentId?: string;
  timestamp?: string;
  severity?: string;
  /** True when the operator dismissed / acknowledged the flag. The threat was still observed. */
  triaged?: boolean;
};

export type MaestroObservedThreat = {
  threat: MaestroThreat;
  confidence: MappingConfidence;
  uncertain: boolean;
  rationale: string;
  evidence: MaestroEvidence[];
};

/** An assessed incident — or a policy-violation incident resolved through its matched policies — implicates a layer without naming a framework threat. */
export type MaestroIndirectSignal = {
  source: "aivss" | "policy-violation";
  effectClass?: string;
  metric?: AivssMetricKey;
  metricLabel?: string;
  rationale: string;
  evidence: MaestroEvidence;
};

export type MaestroLayerModel = {
  number: number;
  name: MaestroLayerName;
  description: string;
  /** Framework threats with at least one piece of evidence. */
  observedThreats: MaestroObservedThreat[];
  /** Framework threats with no evidence — the honest gap inside the layer. */
  unobservedThreats: MaestroThreat[];
  /** AIVSS-driven signals: the layer is implicated, no threat is named. */
  indirectSignals: MaestroIndirectSignal[];
  /** Names of enabled policies mapped to this layer. */
  coveringPolicies: string[];
  observed: boolean;
  covered: boolean;
};

export type MaestroUnmappedSignal = {
  signal: string;
  detail: string;
  agentId?: string;
  href?: string;
};

export type MaestroThreatModel = {
  generatedAt: string;
  /** One entry per layer, in layer order 1–7. */
  layers: MaestroLayerModel[];
  /** Signals no mapping covers. Listed, never forced onto a layer. */
  unmappedSignals: MaestroUnmappedSignal[];
  counts: {
    observedLayers: number;
    coveredLayers: number;
    gapLayers: number;
    observedThreats: number;
    totalThreats: number;
    evidenceCount: number;
    unmappedCount: number;
  };
};

export type MaestroPolicyInput = {
  id?: string;
  name: string;
  control: string;
  enabled?: boolean;
};

export type BuildMaestroInput = {
  injectionFlags: PromptInjectionFlag[];
  driftFlags: BaselineDriftFlag[];
  incidents: Incident[];
  policies: MaestroPolicyInput[];
  /** When set, only evidence for this agent lights up; policy coverage is system-wide and unfiltered. */
  agentId?: string;
  now?: Date;
};

const METRIC_LABELS: Record<AivssMetricKey, string> = {
  lc: "language-mediated control (LC)",
  cp: "context persistence (CP)",
  ap: "agentic control propagation (AP)",
  rh: "reward hacking (RH)",
};

type MutableLayer = {
  observed: Map<string, MaestroObservedThreat>;
  indirect: MaestroIndirectSignal[];
  policies: string[];
};

function newMutableLayers(): MutableLayer[] {
  return MAESTRO_LAYERS.map(() => ({ observed: new Map(), indirect: [], policies: [] }));
}

function addEvidence(
  layers: MutableLayer[],
  mapping: LayerThreatMapping,
  evidence: MaestroEvidence
): void {
  const layer = layers[mapping.layer - 1];
  const existing = layer.observed.get(mapping.threatId);
  if (existing) {
    if (!existing.evidence.some((e) => e.id === evidence.id && e.kind === evidence.kind)) {
      existing.evidence.push(evidence);
    }
    return;
  }
  const threat = threatById(mapping.threatId);
  if (!threat) return; // A mapping naming no framework threat is dropped, never invented around.
  layer.observed.set(mapping.threatId, {
    threat,
    confidence: mapping.confidence,
    uncertain: mapping.uncertain,
    rationale: mapping.rationale,
    evidence: [evidence],
  });
}

export function buildMaestroThreatModel(input: BuildMaestroInput): MaestroThreatModel {
  const now = input.now ?? new Date();
  const agentId = input.agentId;
  const layers = newMutableLayers();
  const unmappedSignals: MaestroUnmappedSignal[] = [];
  let evidenceCount = 0;

  const forAgent = (flagAgentId?: string): boolean =>
    agentId === undefined || flagAgentId === agentId;

  // Prompt-injection flags, one evidence entry per (flag, threat).
  for (const flag of input.injectionFlags) {
    if (!forAgent(flag.agentId)) continue;
    const evidence: MaestroEvidence = {
      kind: "prompt-injection",
      id: flag.id,
      label: `${flag.ruleName} (${flag.severity}) — ${flag.tool}`,
      href: "/prompt-injection",
      agentId: flag.agentId,
      timestamp: flag.timestamp,
      severity: flag.severity,
      ...(flag.dismissed ? { triaged: true } : {}),
    };
    for (const mapping of PROMPT_INJECTION_RULE_MAP[flag.ruleId] ?? []) {
      addEvidence(layers, mapping, evidence);
      evidenceCount += 1;
    }
  }

  // Baseline drift flags.
  for (const flag of input.driftFlags) {
    if (!forAgent(flag.agentId)) continue;
    const evidence: MaestroEvidence = {
      kind: "baseline-drift",
      id: flag.id,
      label: `${flag.kindLabel} — ${flag.tool}: ${flag.detail}`,
      href: "/baselines",
      agentId: flag.agentId,
      timestamp: flag.timestamp,
      severity: flag.severity,
      ...(flag.acknowledged ? { triaged: true } : {}),
    };
    for (const mapping of DRIFT_KIND_MAP[flag.kind] ?? []) {
      addEvidence(layers, mapping, evidence);
      evidenceCount += 1;
    }
  }

  // Incidents: finer evidence first (policy ids resolve to policies;
  // aivss drivers implicate layers indirectly), then the type mapping.
  // An incident that contributes through a finer channel does NOT also
  // light up its type mapping — the same incident must not count twice
  // for one layer under two different rationales.
  const policyById = new Map<string, MaestroPolicyInput>();
  for (const policy of input.policies) {
    if (policy.id) policyById.set(policy.id, policy);
  }
  for (const incident of input.incidents) {
    if (!forAgent(incident.agentId)) continue;
    const evidence: MaestroEvidence = {
      kind: "incident",
      id: incident.id,
      label: `${incident.title} (${incident.severity})`,
      href: `/incidents/${incident.id}`,
      agentId: incident.agentId,
      timestamp: incident.firstSeen,
      severity: incident.severity,
    };
    let mapped = false;

    // Policy-violation incidents: resolve matched policy ids to layers.
    // The denied action names no MAESTRO threat, so it lands as an
    // indirect signal on each matched layer, never as a threat row.
    if (incident.type === "policy-violation") {
      const matchedLayers = new Set<number>();
      const matchedNames: string[] = [];
      for (const policyId of incident.evidence.policyIds) {
        const policy = policyById.get(policyId);
        if (!policy) continue;
        matchedNames.push(policy.name);
        for (const layerName of mapPolicyToLayers(policy)) {
          matchedLayers.add(MAESTRO_LAYERS.find((l) => l.name === layerName)?.number ?? 0);
        }
      }
      if (matchedLayers.size > 0) {
        mapped = true;
        for (const layerNumber of matchedLayers) {
          if (layerNumber === 0) continue;
          layers[layerNumber - 1].indirect.push({
            source: "policy-violation",
            rationale: `A denied action matched ${matchedNames.join(", ")}, mapped to this layer; the denied action itself names no MAESTRO threat.`,
            evidence: { ...evidence, kind: "policy-violation" },
          });
          evidenceCount += 1;
        }
      }
    }

    // AIVSS-assessed incidents: each driver metric implicates its layers
    // indirectly — no framework threat is named for these.
    if (incident.aivss) {
      try {
        const explanation = explainAivssResult(incident.aivss);
        if (explanation.effectClass === "AX") {
          unmappedSignals.push({
            signal: `AIVSS ${explanation.effectClass} incident`,
            detail: `${incident.title}: insufficient evidence to determine the Effect Class, so no layer can be implicated.`,
            agentId: incident.agentId,
            href: `/incidents/${incident.id}`,
          });
          // Handled as unmapped: the type mapping must not also fire for
          // the same incident.
          mapped = true;
        } else {
          for (const metric of explanation.drivers) {
            for (const entry of AIVSS_METRIC_LAYER_MAP[metric] ?? []) {
              layers[entry.layer - 1].indirect.push({
                source: "aivss",
                effectClass: explanation.effectClass,
                metric,
                metricLabel: METRIC_LABELS[metric],
                rationale: entry.rationale,
                evidence: { ...evidence, kind: "aivss" },
              });
              evidenceCount += 1;
            }
          }
          mapped = true;
        }
      } catch {
        // An unparseable vector is data corruption, not a mapping:
        // leave the incident to its type mapping below.
      }
    }

    if (!mapped) {
      const mappings = INCIDENT_TYPE_MAP[incident.type];
      if (!mappings || mappings.length === 0) {
        unmappedSignals.push({
          signal: `${incident.type} incident`,
          detail: `${incident.title}: the incident type alone says nothing about which MAESTRO layer failed, so it is not forced onto one.`,
          agentId: incident.agentId,
          href: `/incidents/${incident.id}`,
        });
      } else {
        for (const mapping of mappings) {
          addEvidence(layers, mapping, evidence);
          evidenceCount += 1;
        }
      }
    }
  }

  // Policy coverage: enabled policies only, same mapping as the scorecard.
  for (const policy of input.policies) {
    if (policy.enabled === false) continue;
    for (const layerName of mapPolicyToLayers(policy)) {
      const layer = layers[MAESTRO_LAYERS.findIndex((l) => l.name === layerName)];
      if (layer && !layer.policies.includes(policy.name)) {
        layer.policies.push(policy.name);
      }
    }
  }

  const modelLayers: MaestroLayerModel[] = MAESTRO_LAYERS.map((def, index) => {
    const mutable = layers[index];
    const observedThreats = Array.from(mutable.observed.values())
      .filter((o) => threatById(o.threat.id) !== undefined)
      .sort((a, b) => a.threat.name.localeCompare(b.threat.name));
    const observedIds = new Set(observedThreats.map((o) => o.threat.id));
    return {
      number: def.number,
      name: def.name,
      description: def.description,
      observedThreats,
      unobservedThreats: def.threats.filter((t) => !observedIds.has(t.id)),
      indirectSignals: mutable.indirect,
      coveringPolicies: mutable.policies,
      observed: observedThreats.length > 0 || mutable.indirect.length > 0,
      covered: mutable.policies.length > 0,
    };
  });

  const totalThreats = MAESTRO_LAYERS.reduce((sum, l) => sum + l.threats.length, 0);
  return {
    generatedAt: now.toISOString(),
    layers: modelLayers,
    unmappedSignals,
    counts: {
      observedLayers: modelLayers.filter((l) => l.observed).length,
      coveredLayers: modelLayers.filter((l) => l.covered).length,
      gapLayers: modelLayers.filter((l) => !l.observed && !l.covered).length,
      observedThreats: modelLayers.reduce((sum, l) => sum + l.observedThreats.length, 0),
      totalThreats,
      evidenceCount,
      unmappedCount: unmappedSignals.length,
    },
  };
}
