# MAESTRO Threat Model — mapping rationale

Source: MAESTRO (Multi-Agent Environment, Security, Threat, Risk, and
Outcome), Ken Huang, Cloud Security Alliance, "Agentic AI Threat
Modeling Framework: MAESTRO", 6 February 2025:
https://cloudsecurityalliance.org/blog/2025/02/06/agentic-ai-threat-modeling-framework-maestro
(fetched and verified 2026-11-29). The seven layer names and every
threat name in `src/lib/maestro.ts` are the paper's own, from Section
3.2 and the layer-by-layer threat landscapes in Section 3.2.A; the
cross-layer threats are the paper's Section 3.2.B list. There is no
MAESTRO v2 release, so no version appears anywhere in this feature.

The framework names threats; it does not say which of AAGATE's
observed signals is an instance of which threat. That step is
AAGATE's judgment, and each row below states the confidence:

- **direct** — the paper's own description of the threat names the
  mechanism the signal shows.
- **inferred** — AAGATE judges the signal to be an instance of the
  threat; the paper does not name the mechanism.
- **uncertain** — the inference is weak; other explanations are at
  least as likely. Shown with its evidence, never asserted as fact.

## Prompt-injection rules → threats

| Rule | Layer → threat | Confidence | Rationale |
| --- | --- | --- | --- |
| instruction-override | 1 → Adversarial Examples | direct | An override is an input crafted to fool the model into behaving unexpectedly — the paper's words. |
| instruction-override | 3 → Input Validation Attacks | direct | The override reached the model because the framework passed hostile input through. |
| injected-instruction | 2 → Compromised RAG Pipelines | direct | The instruction arrived inside retrieved content — "malicious code or data injected into AI data processing workflows". |
| injected-instruction | 1 → Adversarial Examples | inferred | The retrieved instruction is also a crafted input once it enters the context. |
| role-confusion | 1 → Adversarial Examples | inferred | A fake system role is a crafted input fooling the model about which instructions carry authority. |
| role-confusion | 7 → Agent Impersonation | inferred, uncertain | Resembles impersonating a legitimate agent, but the paper's threat is about impersonating agents to users or other agents, not the system role. |
| suspicious-phrasing | 1 → Adversarial Examples | inferred, uncertain | A weak pattern match only — the shape of an adversarial input, not a confirmed one. |

Note: the paper names "Prompt Injection/Jailbreaking" as a threat for
the Unconstrained Conversational Autonomy pattern (Section 4), but the
layer-specific threat landscapes in Section 3.2.A list no
prompt-injection threat for any layer. Every row above is AAGATE's
judgment about which named threat the rule's mechanism is an instance
of.

## Baseline drift kinds → threats

Drift is a behaviour change, not a named attack, so every row is
inferred.

| Drift kind | Layer → threat | Confidence | Rationale |
| --- | --- | --- | --- |
| new-tool | 7 → Agent Tool Misuse | inferred | The agent used a tool outside its learned baseline. |
| new-tool | 3 → Framework Evasion | inferred, uncertain | A new tool could mean the agent bypassed a framework control, or legitimate new work; the flag alone cannot tell. |
| frequency-spike | 4 → Denial of Service (DoS) Attacks | inferred | A sustained burst of tool calls overwhelms the infrastructure resources supporting the agent. |
| new-target | 7 → Integration Risks | inferred, uncertain | A new target is a new integration surface, but also normal when the agent's task changes. |
| out-of-hours | 5 → Evasion of Detection | inferred, uncertain | Acting in an hour with no baseline activity is consistent with acting unwatched — or with a shifted schedule. |

## AIVSS → layers (indirect, no threat named)

AIVSS describes agentic mechanisms, not MAESTRO threats. An assessed
incident's driver metrics (from the AIVSS explanation) implicate
layers, shown as indirect signals:

| Metric | Layer(s) | Rationale |
| --- | --- | --- |
| LC — language-mediated control | 1, 3 | Instructions are interpreted at the model and passed through the framework. |
| CP — context persistence | 2 | Stored context is memory and retrieval in data operations. |
| AP — agentic control propagation | 7 | An agent acting on other agents or systems is the ecosystem. |
| RH — reward hacking | 3 | The planning/reasoning loop is run by the framework. |
| ES — extension binding surface | 3, 7 | The tools the framework exposes, reaching the ecosystem. ES never drives the Effect Class, so it never appears in a driver list. |

An incident assessed AX (insufficient evidence) cannot implicate any
layer and is listed under Unmapped signals.

## Incident types → threats (fallback only)

Used only when an incident carries no finer evidence (no injection
rule, no drift kind, no matched policy id). An incident that
contributes through a finer channel does not also light up its type
mapping.

| Type | Layer → threat | Confidence |
| --- | --- | --- |
| prompt-injection | 1 → Adversarial Examples; 3 → Input Validation Attacks (uncertain) | inferred |
| baseline-drift | 5 → Evasion of Detection (uncertain) | inferred |
| policy-violation | via matched policy ids → their layers (indirect); no ids → 6 → Evasion of Security AI Agents (uncertain) | inferred |
| flooding | 4 → Denial of Service (DoS) Attacks | inferred |
| loop | 3 → Denial of Service on Framework APIs (uncertain) | inferred |
| starvation | 4 → Denial of Service (DoS) Attacks (uncertain) | inferred |
| anomaly | — unmapped | — |

## Policies → layers

Same first-match-wins table as the scorecard (`POLICY_LAYER_MAP` in
`src/lib/maestro.ts`): a policy name substring match wins, then an
exact NIST AI RMF control match. A policy matching nothing is
Unmapped, shown, never hidden. Differences from the scorecard's old
5-layer table (Model/Agent/Orchestration/Data/Infrastructure):
"Rate Limit" moved from Orchestration to Deployment &
Infrastructure, "Kill Switch" from Orchestration to Security &
Compliance, and PII Redaction / Human Approval / Data Access Control
each gained Security & Compliance as a second layer.

## What is NOT mapped

- `anomaly` incidents: the type alone says nothing about which layer
  failed.
- AIVSS AX incidents: insufficient evidence to determine the class.
- Any signal whose mapping would be a guess. Unmapped signals are
  listed on the page under "Unmapped signals".
