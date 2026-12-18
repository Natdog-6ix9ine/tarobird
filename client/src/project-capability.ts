/** Last `ready`-confirmed project navigation capability per Host registration.
 * It lets a cold start pick the right sidebar before the first `ready`
 * instead of flashing the plain conversation list. Display-only: every
 * write action still requires a live session. */
type Identity = { hubPublicKey?: string; deviceId: string };
export type KnownProjectNavigation = { projects: boolean; owner: boolean };
const KEY = "tarobird.project-navigation.v1";
const LIMIT = 32;
const id = (identity: Identity) => identity.hubPublicKey ? `${identity.hubPublicKey}:${identity.deviceId}` : undefined;

function read(): [string, KnownProjectNavigation][] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is [string, KnownProjectNavigation] => Array.isArray(entry) && typeof entry[0] === "string"
      && !!entry[1] && typeof entry[1] === "object" && typeof entry[1].projects === "boolean" && typeof entry[1].owner === "boolean");
  } catch { return []; }
}

export function knownProjectNavigation(identity: Identity): KnownProjectNavigation | undefined {
  const key = id(identity);
  return key ? read().find(([entry]) => entry === key)?.[1] : undefined;
}

export function rememberProjectNavigation(identity: Identity, known: KnownProjectNavigation): void {
  const key = id(identity); if (!key) return; // a pending pairing has no Host key yet
  const entries = read(), current = entries.find(([entry]) => entry === key)?.[1];
  if (current?.projects === known.projects && current.owner === known.owner) return;
  try { localStorage.setItem(KEY, JSON.stringify([[key, known], ...entries.filter(([entry]) => entry !== key)].slice(0, LIMIT))); }
  catch { /* memory-only: the next ready confirms again */ }
}
