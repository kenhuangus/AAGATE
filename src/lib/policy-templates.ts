/**
 * Policy templates (Phase 2.3). Each template has a name, a one-line
 * description, the NIST AI RMF control, and prefilled Rego the user can
 * edit. Rego is stored as text; OPA is not wired (deferred security).
 */

export type PolicyTemplate = {
  name: string;
  description: string;
  control: string;
  regoCode: string;
};

export const POLICY_TEMPLATES: PolicyTemplate[] = [
  {
    name: "Data Access Control",
    description: "Allow only approved roles to access sensitive data sources.",
    control: "NIST AI RMF - GOVERN-1",
    regoCode: `package aagate

default allow = false

allow {
    input.subject.role == "admin"
}

allow {
    input.subject.role == "auditor"
    input.action == "read"
}`,
  },
  {
    name: "PII Redaction",
    description: "Require PII redaction before an agent output leaves the system.",
    control: "NIST AI RMF - MAP-2",
    regoCode: `package aagate

default requires_redaction = false

requires_redaction {
    contains(input.data, "pii")
}

deny {
    requires_redaction
    not input.redacted
}`,
  },
  {
    name: "Egress Allowlist",
    description: "Allow outbound calls only to approved hosts.",
    control: "NIST AI RMF - MANAGE-2",
    regoCode: `package aagate

default allow = false

allowed_hosts := {"api.trusted.example", "storage.trusted.example"}

allow {
    allowed_hosts[input.target_host]
}`,
  },
  {
    name: "Tool Allowlist",
    description: "Restrict the agent to an approved set of tools.",
    control: "NIST AI RMF - MANAGE-2",
    regoCode: `package aagate

default allow = false

allowed_tools := {"query", "summarize", "translate"}

allow {
    allowed_tools[input.tool]
}`,
  },
  {
    name: "Rate Limit",
    description: "Deny tool calls above the per-minute rate limit.",
    control: "NIST AI RMF - MEASURE-2",
    regoCode: `package aagate

default allow = true

rate_limit := 60

deny {
    input.calls_per_minute > rate_limit
}`,
  },
  {
    name: "Human Approval for High-Risk Tools",
    description: "Require human approval before high-risk tool calls run.",
    control: "NIST AI RMF - GOVERN-3",
    regoCode: `package aagate

default requires_approval = false

high_risk_tools := {"delete", "transfer_funds", "publish"}

requires_approval {
    high_risk_tools[input.tool]
}

deny {
    requires_approval
    not input.human_approved
}`,
  },
];
