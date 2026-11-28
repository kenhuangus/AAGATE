type KillSwitchState = {
  agentId: string;
  reason: string;
  activatedAt: string;
};

/**
 * Quarantine state lives on globalThis, not in module scope.
 *
 * Next.js bundles each route/page (and the server actions it embeds) into
 * its own server chunk, so a module-level `let` is a *separate* instance in
 * the agent page bundle and in the tool-gateway route bundle: quarantining
 * from the UI wrote to one copy while the gateway read the other, and the
 * gateway never denied anything. All bundles run in the same Node process,
 * so globalThis is the one store they all share. State is still in-memory
 * and lost on restart, as before.
 */
const GLOBAL_KEY = "__aagate_killswitch_state";

type KillSwitchGlobal = {
  [GLOBAL_KEY]?: KillSwitchState[];
};

function getStore(): KillSwitchState[] {
  const store = (globalThis as KillSwitchGlobal)[GLOBAL_KEY];
  if (!store) {
    (globalThis as KillSwitchGlobal)[GLOBAL_KEY] = [];
    return (globalThis as KillSwitchGlobal)[GLOBAL_KEY] as KillSwitchState[];
  }
  return store;
}

function setStore(next: KillSwitchState[]): void {
  (globalThis as KillSwitchGlobal)[GLOBAL_KEY] = next;
}

export async function activateKillSwitch(agentId: string, reason: string) {
  const state: KillSwitchState = {
    agentId,
    reason,
    activatedAt: new Date().toISOString(),
  };
  setStore([state, ...getStore().filter(item => item.agentId !== agentId)]);
  return state;
}

export async function clearKillSwitch(agentId: string) {
  setStore(getStore().filter(item => item.agentId !== agentId));
}

export async function listKillSwitches() {
  return getStore().slice();
}

export async function getKillSwitch(agentId: string) {
  return getStore().find(item => item.agentId === agentId);
}

export async function isQuarantined(agentId: string) {
  return getStore().some(item => item.agentId === agentId);
}
