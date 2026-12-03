import { isLoopbackOrUnspecified } from "../../src/client-protocol/loopback-address.js";
import type { WorkspacePairingPayload } from "../../src/client-protocol/pairing-invites.js";
import { pairingLink, parsePairingLink } from "./pairing-link.js";

const prefix = "#workspace-invite=";
const browserRoute = (route: WorkspacePairingPayload["routes"][number]) => {
  const url = new URL(route.url);
  return url.protocol === "https:" && !route.certificateAuthority && !isLoopbackOrUnspecified(url.hostname);
};
export const hasBrowserWorkspaceInvite = (hash: string) => hash.startsWith(prefix);

export function browserWorkspaceInviteLink(payload: WorkspacePairingPayload, invite: string): string | undefined {
  const route = payload.routes.find(browserRoute);
  if (!route) return;
  const link = pairingLink({ ...payload, deployment: undefined, routes: [route], invite });
  return `${route.url}/${prefix}${encodeURIComponent(link)}`;
}

export function readBrowserWorkspaceInvite(hash: string, origin: string) {
  const payload = parsePairingLink(decodeURIComponent(hash.slice(prefix.length)));
  if (!hasBrowserWorkspaceInvite(hash) || payload.v !== 2 || payload.routes.length !== 1
    || !payload.invite || payload.routes[0]!.url !== origin || !browserRoute(payload.routes[0]!))
    throw new Error("browser_workspace_invite_invalid");
  return payload;
}
