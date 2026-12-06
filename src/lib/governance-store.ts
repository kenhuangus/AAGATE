import type { GovernanceEventSummary } from "@/lib/event-schemas";
import { governanceEvents as seedEvents } from "@/lib/mock-events";

/**
 * Events live on globalThis, not in module scope. Next.js bundles each
 * route/page into its own server chunk, so a module-level `let` is a
 * separate instance per bundle: an event recorded by the quarantine server
 * action (bundled with the agent page) would never reach the overview page
 * bundle. All bundles run in the same Node process, so globalThis is the
 * one store they all share. State is still in-memory and lost on restart.
 */
const GLOBAL_KEY = "__aagate_governance_events";

type GovernanceGlobal = {
  [GLOBAL_KEY]?: GovernanceEventSummary[];
};

function getStore(): GovernanceEventSummary[] {
  const store = (globalThis as GovernanceGlobal)[GLOBAL_KEY];
  if (!store) {
    (globalThis as GovernanceGlobal)[GLOBAL_KEY] = [...seedEvents];
    return (globalThis as GovernanceGlobal)[GLOBAL_KEY] as GovernanceEventSummary[];
  }
  return store;
}

function setStore(next: GovernanceEventSummary[]): void {
  (globalThis as GovernanceGlobal)[GLOBAL_KEY] = next;
}

export async function getGovernanceEvents(): Promise<GovernanceEventSummary[]> {
  return getStore()
    .slice()
    .sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
}

export async function addGovernanceEvent(
  event: GovernanceEventSummary
): Promise<GovernanceEventSummary> {
  setStore([event, ...getStore()]);
  return event;
}

export async function resetGovernanceEvents(): Promise<void> {
  setStore([...seedEvents]);
}
