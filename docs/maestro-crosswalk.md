# MAESTRO Threat Crosswalk

MAESTRO (Multi-Agent Environment, Security, Threat, Risk, and Outcome),
Ken Huang, Cloud Security Alliance, "Agentic AI Threat Modeling
Framework: MAESTRO", 6 February 2025:
https://cloudsecurityalliance.org/blog/2025/02/06/agentic-ai-threat-modeling-framework-maestro

The canonical model is SEVEN layers — there is no MAESTRO v2. The
layer names and the representative threats below are the paper's own
(Section 3.2.A). An earlier draft of this file used a five-layer
shorthand (Model / Agent / Orchestration / Data / Infrastructure);
that shorthand is retired — the scorecard (`src/lib/scorecard.ts`)
and the threat-model page (`src/app/maestro`) both use the seven
layers below, driven by the single mapping table in
`src/lib/maestro.ts` (`POLICY_LAYER_MAP`).

| MAESTRO Layer | Representative threats (paper) | AAGATE mitigations | Telemetry / event hooks |
| --- | --- | --- | --- |
| 1. Foundation Models | Adversarial Examples, Model Stealing, Backdoor Attacks, Membership Inference Attacks, Data Poisoning (Training Phase), Reprogramming Attacks, Denial of Service (DoS) Attacks | Policy guardrails, prompt sanitization | Prompt-injection flags (`instruction-override`, `role-confusion`, `suspicious-phrasing`) |
| 2. Data Operations | Data Poisoning, Data Exfiltration, Denial of Service on Data Infrastructure, Data Tampering, Compromised RAG Pipelines | PII Redaction, Data Access Control, LPCI sanitization, audit hashing | Prompt-injection flags (`injected-instruction` in retrieved content), AIVSS CP driver |
| 3. Agent Frameworks | Compromised Framework Components, Backdoor Attacks, Input Validation Attacks, Supply Chain Attacks, Denial of Service on Framework APIs, Framework Evasion | Tool Allowlist, Human Approval, Behavioral Constraints, tool gating | Prompt-injection flags, drift flags (`new-tool`), AIVSS LC / RH drivers, `tool.invocation` |
| 4. Deployment & Infrastructure | Compromised Container Images, Orchestration Attacks, Infrastructure-as-Code (IaC) Manipulation, Denial of Service (DoS) Attacks, Resource Hijacking, Lateral Movement | Egress Allowlist, Rate Limit, kill switch containment | Drift flags (`frequency-spike`), flooding incidents, `containment.executed` |
| 5. Evaluation & Observability | Manipulation of Evaluation Metrics, Compromised Observability Tools, Denial of Service on Evaluation Infrastructure, Evasion of Detection, Data Leakage through Observability, Poisoning Observability Data | Baseline profiler, anomaly detection, alerting | Drift flags (`out-of-hours`), `agent.anomaly.detected` |
| 6. Security & Compliance | Security Agent Data Poisoning, Evasion of Security AI Agents, Compromised Security AI Agents, Regulatory Non-Compliance by AI Security Agents, Bias in Security AI Agents, Lack of Explainability in Security AI Agents, Model Extraction of AI Security Agents | PII Redaction, Human Approval, Data Access Control, Kill Switch | Policy decisions (`policy.violation`, deny audit entries) |
| 7. Agent Ecosystem | Compromised Agents, Agent Impersonation, Agent Identity Attack, Agent Tool Misuse, Agent Goal Manipulation, Marketplace Manipulation, Integration Risks, Horizontal/Vertical Solution Vulnerabilities, Repudiation, Compromised Agent Registry, Malicious Agent Discovery, Agent Pricing Model Manipulation, Inaccurate Agent Capability Description | ANS identity controls, tool-gateway allowlists | Drift flags (`new-tool`, `new-target`), AIVSS AP driver, handoff edges |

Cross-layer threats (paper Section 3.2.B — span layers, assigned to
none): Supply Chain Attacks, Lateral Movement, Privilege Escalation,
Data Leakage, Goal Misalignment Cascades.

The full signal-to-threat rationale — including which mappings are
inferred or uncertain and which signals stay unmapped — lives in
`src/app/maestro/README.md` and in the comments in
`src/lib/maestro.ts`.
