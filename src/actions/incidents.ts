"use server";

import { revalidatePath } from "next/cache";
import {
  addIncidentNote,
  assignIncident,
  transitionIncident,
  type IncidentStatus,
} from "@/lib/incidents";
import { quarantineAgentAction } from "@/actions/killswitch";

export async function acknowledgeIncidentAction(incidentId: string) {
  await transitionIncident(incidentId, "Acknowledged");
  revalidatePath("/incidents");
  revalidatePath(`/incidents/${incidentId}`);
}

export async function containIncidentAction(incidentId: string) {
  await transitionIncident(incidentId, "Contained");
  revalidatePath("/incidents");
  revalidatePath(`/incidents/${incidentId}`);
}

export async function resolveIncidentAction(
  incidentId: string,
  formData: FormData
) {
  const note = String(formData.get("note") ?? "").trim();
  if (!note) throw new Error("A resolution note is required.");
  await transitionIncident(incidentId, "Resolved", note);
  revalidatePath("/incidents");
  revalidatePath(`/incidents/${incidentId}`);
}

export async function assignIncidentAction(
  incidentId: string,
  formData: FormData
) {
  const assignee = String(formData.get("assignee") ?? "").trim();
  if (!assignee) throw new Error("Assign to a named person.");
  await assignIncident(incidentId, assignee);
  revalidatePath("/incidents");
  revalidatePath(`/incidents/${incidentId}`);
}

export async function addIncidentNoteAction(
  incidentId: string,
  formData: FormData
) {
  const text = String(formData.get("note") ?? "").trim();
  if (!text) throw new Error("Note text is required.");
  await addIncidentNote(incidentId, text);
  revalidatePath(`/incidents/${incidentId}`);
}

export async function quarantineIncidentAgentAction(
  incidentId: string,
  agentId: string,
  agentName: string,
  formData: FormData
) {
  const reason = String(formData.get("reason") ?? "").trim();
  if (!reason) throw new Error("A reason is required to quarantine an agent.");
  await quarantineAgentAction(agentId, agentName, reason);
  // Move the incident along the status flow (New -> Acknowledged -> Contained).
  for (const next of ["Acknowledged", "Contained"] as IncidentStatus[]) {
    try {
      await transitionIncident(
        incidentId,
        next,
        next === "Contained" ? `Agent quarantined. Reason: ${reason}` : undefined
      );
    } catch {
      break;
    }
  }
  revalidatePath("/incidents");
  revalidatePath(`/incidents/${incidentId}`);
  revalidatePath(`/agent/${agentId}`);
}
