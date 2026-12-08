"use client";

import { useMemo, useState, useTransition } from "react";
import type { Policy } from "@/lib/types";
import { POLICY_TEMPLATES } from "@/lib/policy-templates";
import { createPolicyAction, updatePolicyAction, togglePolicyAction, type PolicyFormValues } from "@/actions/policies";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

type PoliciesManagerProps = {
  policies: Policy[];
};

const defaultFormValues: PolicyFormValues = {
  name: "",
  description: "",
  control: "",
  regoCode: "",
};

type DryRunResult = {
  decision: "allow" | "deny";
  matchedPolicies: string[];
  explanation: string;
};

export function PoliciesManager({ policies }: PoliciesManagerProps) {
  const [activePolicyId, setActivePolicyId] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<PolicyFormValues>(defaultFormValues);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [showVersionsFor, setShowVersionsFor] = useState<string | null>(null);

  // Dry-run state.
  const [dryRunAgent, setDryRunAgent] = useState("");
  const [dryRunRole, setDryRunRole] = useState("admin");
  const [dryRunAction, setDryRunAction] = useState("read");
  const [dryRunResult, setDryRunResult] = useState<DryRunResult | null>(null);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [dryRunPending, setDryRunPending] = useState(false);
  const isFormValid = Boolean(
    formValues.name.trim() &&
      formValues.description.trim() &&
      formValues.control.trim() &&
      formValues.regoCode.trim()
  );

  const sortedPolicies = useMemo(
    () => [...policies].sort((a, b) => a.name.localeCompare(b.name)),
    [policies]
  );

  const modeLabel = activePolicyId ? "Edit Policy" : "Create Policy";

  const handleEdit = (policy: Policy) => {
    setActivePolicyId(policy.id);
    setFormValues({
      name: policy.name,
      description: policy.description,
      control: policy.control,
      regoCode: policy.regoCode,
    });
    setError(null);
  };

  const handleCancelEdit = () => {
    setActivePolicyId(null);
    setFormValues(defaultFormValues);
    setError(null);
  };

  const handleChange = (field: keyof PolicyFormValues, value: string) => {
    setFormValues((current) => ({ ...current, [field]: value }));
  };

  const applyTemplate = (templateIndex: number) => {
    const template = POLICY_TEMPLATES[templateIndex];
    if (!template) return;
    setActivePolicyId(null);
    setFormValues({
      name: template.name,
      description: template.description,
      control: template.control,
      regoCode: template.regoCode,
    });
    setError(null);
  };

  const handleSubmit = () => {
    setError(null);
    startTransition(async () => {
      try {
        if (activePolicyId) {
          await updatePolicyAction(activePolicyId, formValues);
        } else {
          await createPolicyAction(formValues);
        }
        handleCancelEdit();
      } catch (submitError) {
        setError(submitError instanceof Error ? submitError.message : "Failed to save policy.");
      }
    });
  };

  const handleToggle = (policy: Policy) => {
    startTransition(async () => {
      try {
        await togglePolicyAction(policy.id, !(policy.enabled ?? true));
      } catch (toggleError) {
        setError(toggleError instanceof Error ? toggleError.message : "Failed to update policy.");
      }
    });
  };

  const handleDryRun = async () => {
    setDryRunError(null);
    setDryRunResult(null);
    if (!dryRunAgent.trim() || !dryRunAction.trim()) {
      setDryRunError("Enter an agent id and an action to dry-run.");
      return;
    }
    setDryRunPending(true);
    try {
      const response = await fetch("/api/governance-policies/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: { id: dryRunAgent.trim(), role: dryRunRole },
          action: dryRunAction.trim(),
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error ?? "Dry-run failed.");
      }
      setDryRunResult(payload.result as DryRunResult);
    } catch (dryRunError) {
      setDryRunError(dryRunError instanceof Error ? dryRunError.message : "Dry-run failed.");
    } finally {
      setDryRunPending(false);
    }
  };

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Policy templates</CardTitle>
          <CardDescription>
            Start from a template instead of blank Rego. Each template carries its NIST AI RMF control; edit the prefilled Rego before saving.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {POLICY_TEMPLATES.map((template, index) => (
              <button
                key={template.name}
                type="button"
                onClick={() => applyTemplate(index)}
                className="rounded-lg border p-3 text-left hover:bg-muted"
              >
                <div className="font-medium">{template.name}</div>
                <div className="text-sm text-muted-foreground">{template.description}</div>
                <Badge variant="secondary" className="mt-2">{template.control}</Badge>
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Dry-run</CardTitle>
          <CardDescription>
            Pick an agent and a test action to see allow or deny plus which policies matched — before saving. Evaluates against the governance policy engine.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-2">
              <Label htmlFor="dry-run-agent">Agent id</Label>
              <Input
                id="dry-run-agent"
                value={dryRunAgent}
                onChange={(event) => setDryRunAgent(event.target.value)}
                placeholder="agent-001"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="dry-run-role">Role</Label>
              <select
                id="dry-run-role"
                value={dryRunRole}
                onChange={(event) => setDryRunRole(event.target.value)}
                className="rounded-md border bg-background px-3 py-2 text-sm"
              >
                <option value="admin">admin</option>
                <option value="auditor">auditor</option>
                <option value="operator">operator</option>
                <option value="agent">agent</option>
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="dry-run-action">Test action</Label>
              <Input
                id="dry-run-action"
                value={dryRunAction}
                onChange={(event) => setDryRunAction(event.target.value)}
                placeholder="read"
              />
            </div>
            <Button onClick={handleDryRun} disabled={dryRunPending}>
              {dryRunPending ? "Evaluating..." : "Run dry-run"}
            </Button>
          </div>
          {dryRunError ? <p className="text-sm text-destructive">{dryRunError}</p> : null}
          {dryRunResult ? (
            <div className="rounded-md border p-3 text-sm">
              <Badge variant={dryRunResult.decision === "allow" ? "secondary" : "destructive"}>
                {dryRunResult.decision.toUpperCase()}
              </Badge>
              <p className="mt-2">{dryRunResult.explanation}</p>
              <p className="text-muted-foreground">
                Matched policies: {dryRunResult.matchedPolicies.join(", ") || "—"}
              </p>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-[2fr,1fr]">
        <div className="space-y-4">
          {sortedPolicies.map((policy) => {
            const enabled = policy.enabled ?? true;
            const versions = policy.versions ?? [];
            return (
              <Card key={policy.id} className={cn(!enabled && "opacity-60")}>
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-2">
                    {policy.name}
                    <Badge variant="secondary">{policy.control}</Badge>
                    <Badge variant={enabled ? "secondary" : "outline"}>
                      {enabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </CardTitle>
                  <CardDescription>{policy.description}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <pre className="rounded-md bg-muted p-4 text-sm overflow-x-auto">
                    <code className="font-code">{policy.regoCode}</code>
                  </pre>
                  {versions.length > 0 ? (
                    <div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowVersionsFor(showVersionsFor === policy.id ? null : policy.id)}
                      >
                        {showVersionsFor === policy.id ? "Hide" : "Show"} version history ({versions.length})
                      </Button>
                      {showVersionsFor === policy.id ? (
                        <div className="mt-2 space-y-3">
                          {[...versions].reverse().map((version, i) => (
                            <div key={i} className="rounded-md border p-3">
                              <p className="text-xs text-muted-foreground">
                                Superseded {new Date(version.savedAt).toLocaleString()}
                              </p>
                              <pre className="mt-1 overflow-x-auto text-xs"><code>{version.regoCode}</code></pre>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" onClick={() => handleToggle(policy)} disabled={isPending}>
                      {enabled ? "Disable" : "Enable"}
                    </Button>
                    <Button variant="outline" onClick={() => handleEdit(policy)}>
                      Edit Policy
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
        <Card className="h-fit">
          <CardHeader>
            <CardTitle>{modeLabel}</CardTitle>
            <CardDescription>
              {activePolicyId
                ? "Update the policy fields and save changes. The previous Rego is kept in version history."
                : "Add a new policy with control mapping and Rego code, or pick a template above."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="policy-name">Policy Name</Label>
              <Input
                id="policy-name"
                value={formValues.name}
                onChange={(event) => handleChange("name", event.target.value)}
                placeholder="Data Access Control"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="policy-description">Description</Label>
              <Textarea
                id="policy-description"
                value={formValues.description}
                onChange={(event) => handleChange("description", event.target.value)}
                placeholder="Describe the intent of the policy."
                className="min-h-[80px]"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="policy-control">Control Mapping</Label>
              <Input
                id="policy-control"
                value={formValues.control}
                onChange={(event) => handleChange("control", event.target.value)}
                placeholder="NIST AI RMF - V.1"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="policy-rego">Rego Code</Label>
              <Textarea
                id="policy-rego"
                value={formValues.regoCode}
                onChange={(event) => handleChange("regoCode", event.target.value)}
                placeholder="package aagate"
                className="min-h-[160px] font-mono"
              />
            </div>
            {error ? (
              <p className="text-sm text-destructive">{error}</p>
            ) : null}
            <div className={cn("flex flex-wrap gap-2", activePolicyId ? "justify-between" : "justify-end")}>
              {activePolicyId ? (
                <Button variant="ghost" onClick={handleCancelEdit} disabled={isPending}>
                  Cancel
                </Button>
              ) : null}
              <Button onClick={handleSubmit} disabled={isPending || !isFormValid}>
                {isPending ? "Saving..." : activePolicyId ? "Save Changes" : "Create Policy"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
