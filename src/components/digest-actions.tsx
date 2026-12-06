"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

/** Copy-as-text + Send actions for the digest page. Client-only: clipboard and POST. */
export function DigestActions({ text, week }: { text: string; week?: string }) {
  const [copied, setCopied] = useState(false);
  const [sendResult, setSendResult] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const copyAsText = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // Clipboard unavailable (e.g. non-secure context): fall back to a
      // selectable textarea the user can copy from manually.
      const textarea = document.createElement("textarea");
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopied(true);
    }
  };

  const sendDigest = async () => {
    setSending(true);
    setSendResult(null);
    try {
      const url = week ? `/api/digest?week=${encodeURIComponent(week)}` : "/api/digest";
      const response = await fetch(url, { method: "POST" });
      const payload = await response.json();
      if (payload.sent) {
        setSendResult(
          `Digest sent via: ${payload.deliveries.map((d: { channel: string; status: string }) => `${d.channel} (${d.status})`).join(", ")}.`
        );
      } else {
        setSendResult(
          payload.message ??
            "Digest was not sent. Delivery is not configured — set a webhook, Slack, or email channel under Alert settings."
        );
      }
    } catch {
      setSendResult("Send failed: could not reach the server.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" onClick={copyAsText}>
        {copied ? "Copied" : "Copy as text"}
      </Button>
      <Button variant="outline" onClick={sendDigest} disabled={sending}>
        {sending ? "Sending…" : "Send digest"}
      </Button>
      {sendResult && <span className="text-sm text-muted-foreground">{sendResult}</span>}
    </div>
  );
}
