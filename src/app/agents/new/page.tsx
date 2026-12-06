"use client";

import { useState } from "react";
import Link from "next/link";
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
import { Textarea } from "@/components/ui/textarea";
import { PageHeader } from "@/components/page-header";
import {
  buildAgentId,
  DEMO_PUBLIC_KEY_PLACEHOLDER,
  parseCapabilities,
  resolvePublicKey,
} from "@/lib/agent-onboarding";
import { Check, Copy } from "lucide-react";

type RegistrationResult = {
  id: string;
  did: string;
  spiffeId: string;
};

const AGENT_TYPES = ["Language Model", "Autonomous Agent", "Data Analysis"] as const;

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = value;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <Button variant="outline" size="sm" onClick={copy} aria-label={`Copy ${label}`}>
      {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

function ResultRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
      <div className="min-w-0">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="break-all font-mono text-sm">{value}</div>
      </div>
      <CopyButton value={value} label={label} />
    </div>
  );
}

export default function NewAgentPage() {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState("");
  const [type, setType] = useState<(typeof AGENT_TYPES)[number]>("Autonomous Agent");
  const [model, setModel] = useState("");
  const [version, setVersion] = useState("");
  const [capabilities, setCapabilities] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [agentId, setAgentId] = useState("");
  const [result, setResult] = useState<RegistrationResult | null>(null);
  const [usedDemoKey, setUsedDemoKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [sdkLang, setSdkLang] = useState<"typescript" | "python">("typescript");

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setIsSubmitting(true);
    const id = buildAgentId(name);
    const resolved = resolvePublicKey(publicKey);
    try {
      const response = await fetch("/api/ans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id,
          name: name.trim(),
          type,
          model: model.trim() || "unknown",
          version: version.trim() || "unknown",
          capabilities: parseCapabilities(capabilities),
          publicKey: resolved.publicKey,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload?.error ?? "Registration failed.");
      }
      setAgentId(id);
      setUsedDemoKey(resolved.isDemoPlaceholder);
      setResult({
        id,
        did: payload.record.identity.did,
        spiffeId: payload.record.identity.spiffeId,
      });
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const snippet = result
    ? JSON.stringify(
        { id: result.id, did: result.did, spiffeId: result.spiffeId },
        null,
        2
      )
    : "";

  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost:9002";
  const sdkSnippet =
    sdkLang === "typescript"
      ? `import { AagateClient } from "@aagate/agent-sdk";

const client = new AagateClient({ baseUrl: "${origin}", agentId: "${result?.id ?? ""}" });
const stopHeartbeat = client.startHeartbeat(); // every 60s
await client.reportToolCall({ tool: "summarize", target: "https://example.com/report", result: "ok" });
await client.reportEvent({ type: "anomaly", severity: "Low", message: "First run completed." });`
      : `from aagate_sdk import AagateClient

client = AagateClient("${origin}", agent_id="${result?.id ?? ""}")
stop_heartbeat = client.start_heartbeat()  # every 60s
client.report_tool_call(tool="summarize", target="https://example.com/report", result="ok")
client.report_event(event_type="anomaly", severity="Low", message="First run completed.")`;

  return (
    <>
      <PageHeader
        title="Add your first agent"
        description="Register an agent with AAGATE in three steps. No curl needed."
      />
      <div className="grid gap-6 max-w-2xl">
        <div className="flex gap-2 text-sm">
          {([1, 2, 3] as const).map((n) => (
            <span
              key={n}
              className={
                step === n
                  ? "rounded-full bg-primary px-3 py-1 text-primary-foreground"
                  : "rounded-full border px-3 py-1 text-muted-foreground"
              }
            >
              Step {n}
            </span>
          ))}
        </div>

        {step === 1 && (
          <Card>
            <CardHeader>
              <CardTitle>Step 1 — Agent details</CardTitle>
              <CardDescription>
                Tell AAGATE about the agent you want to register.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={submit} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="agent-name">Name</Label>
                  <Input
                    id="agent-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="e.g. Report Summarizer"
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="agent-type">Type</Label>
                  <Select value={type} onValueChange={(value) => setType(value as typeof type)}>
                    <SelectTrigger id="agent-type">
                      <SelectValue placeholder="Select a type" />
                    </SelectTrigger>
                    <SelectContent>
                      {AGENT_TYPES.map((option) => (
                        <SelectItem key={option} value={option}>
                          {option}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="agent-model">Model</Label>
                    <Input
                      id="agent-model"
                      value={model}
                      onChange={(event) => setModel(event.target.value)}
                      placeholder="e.g. Gemini 2.0-Flash"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="agent-version">Version</Label>
                    <Input
                      id="agent-version"
                      value={version}
                      onChange={(event) => setVersion(event.target.value)}
                      placeholder="e.g. 1.0.0"
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="agent-capabilities">Capabilities (comma-separated)</Label>
                  <Input
                    id="agent-capabilities"
                    value={capabilities}
                    onChange={(event) => setCapabilities(event.target.value)}
                    placeholder="e.g. summarize, query, translate"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="agent-public-key">Public key (optional)</Label>
                  <Textarea
                    id="agent-public-key"
                    value={publicKey}
                    onChange={(event) => setPublicKey(event.target.value)}
                    placeholder="Paste the agent's public key, or leave blank to use a demo placeholder."
                    rows={3}
                  />
                  <p className="text-xs text-muted-foreground">
                    Leave this blank and AAGATE uses a clearly-labelled demo placeholder
                    ({DEMO_PUBLIC_KEY_PLACEHOLDER}). Real identity proofing is not built
                    yet — do not use a demo placeholder for a production agent.
                  </p>
                </div>
                {error && <p className="text-sm text-red-500">{error}</p>}
                <Button type="submit" disabled={isSubmitting || name.trim().length === 0}>
                  {isSubmitting ? "Registering…" : "Register agent"}
                </Button>
              </form>
            </CardContent>
          </Card>
        )}

        {step === 2 && result && (
          <Card>
            <CardHeader>
              <CardTitle>Step 2 — Registration complete</CardTitle>
              <CardDescription>
                AAGATE issued an identity for your agent. Copy the values you need.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <ResultRow label="Agent ID" value={result.id} />
              <ResultRow label="DID" value={result.did} />
              <ResultRow label="SPIFFE ID" value={result.spiffeId} />
              {usedDemoKey && (
                <p className="text-sm text-muted-foreground">
                  Public key: demo placeholder — no real key was supplied. Identity
                  proofing is deferred; this agent is not verified.
                </p>
              )}
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">Registration summary</div>
                <pre className="overflow-auto rounded-md bg-muted p-3 font-mono text-xs">{snippet}</pre>
                <CopyButton value={snippet} label="registration summary" />
              </div>
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  Connect with the SDK — copy, run, and this agent starts sending heartbeats and tool calls
                </div>
                <div className="flex gap-2">
                  <Button
                    variant={sdkLang === "typescript" ? "default" : "outline"}
                    size="sm"
                    onClick={() => setSdkLang("typescript")}
                  >
                    TypeScript
                  </Button>
                  <Button
                    variant={sdkLang === "python" ? "default" : "outline"}
                    size="sm"
                    onClick={() => setSdkLang("python")}
                  >
                    Python
                  </Button>
                </div>
                <pre className="overflow-auto rounded-md bg-muted p-3 font-mono text-xs">{sdkSnippet}</pre>
                <CopyButton value={sdkSnippet} label="SDK snippet" />
                <p className="text-xs text-muted-foreground">
                  Full SDK and a 20-line example: packages/agent-sdk/typescript and
                  packages/agent-sdk/python in the repo.
                </p>
              </div>
              <Button onClick={() => setStep(3)}>Continue to step 3</Button>
            </CardContent>
          </Card>
        )}

        {step === 3 && result && (
          <Card>
            <CardHeader>
              <CardTitle>Step 3 — See your agent</CardTitle>
              <CardDescription>
                Your agent is registered and appears on the overview in Live mode with
                status Online and a first risk score.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-3">
              <Button asChild>
                <Link href={`/agent/${agentId}`}>View agent page</Link>
              </Button>
              <Button asChild variant="outline">
                <Link href="/?mode=live">View overview (Live)</Link>
              </Button>
              <Button asChild variant="outline">
                <Link href="/agents/new">Register another agent</Link>
              </Button>
            </CardContent>
          </Card>
        )}
      </div>
    </>
  );
}
