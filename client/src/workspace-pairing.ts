import {
  WORKSPACE_PAIRING_ENVELOPE_KIND, WORKSPACE_PAIRING_PROOF_PATH, workspacePairingProofSchema, workspacePairingProofText,
  type WorkspacePairingEnvelope,
} from "../../src/client-protocol/workspace-pairing-transport.js";
import { isEdgeTlsRoute, type Route } from "../../src/client-protocol/routes.js";
import { verifyEdgeIdentity } from "../../src/client-protocol/tls-identity.js";
import { anySignal, timeoutSignal } from "./abort-signals.js";
import { connectionVerificationFailure, preferredVerificationFailure } from "./connection-verification.js";
import { base64, randomNonce, unbase64 } from "./identity.js";
import { verifyEd25519 } from "./native.js";
import { hubFetch, usesPinnedTransport } from "./transport.js";

type VerifiedWorkspaceRoute = { route: Route; encryptionKey?: CryptoKey; networkId?: string };
const browserCurve = { name: "ECDH", namedCurve: "P-256" } as const;

/** Race only credential-free probes. A route can win only after verifying
 * the expected coordinator identity and the workspace route capability. */
export async function raceWorkspaceRoutes(routes: readonly Route[], hubKey: string, outer: AbortSignal, needsRejoin = false, networkId?: string): Promise<VerifiedWorkspaceRoute> {
  return tryWorkspaceRoutes(routes, hubKey, outer, async verified => verified, () => false, needsRejoin, networkId);
}

/** Probe without credentials in parallel, then submit through one verified
 * route at a time. Retain other probes in case submission loses the receipt. */
export async function tryWorkspaceRoutes<T>(routes: readonly Route[], hubKey: string, outer: AbortSignal,
  submit: (verified: VerifiedWorkspaceRoute) => Promise<T>, retry: (error: unknown) => boolean, needsRejoin = false, networkId?: string): Promise<T> {
  const race = new AbortController();
  try {
    const candidates = new Map(routes.map((route, index) => [index, (async () => {
      const signal = anySignal([outer, race.signal, timeoutSignal(usesPinnedTransport() ? 6000 : 2500)]);
      const response = await hubFetch(route.url, "/health", hubKey, { signal, cache: "no-store" });
      const health = await response.json() as { ok?: boolean; publicKey?: string; pairingInvites?: number; workspaceInvitations?: number; workspaceRoutes?: number; workspaceRejoin?: number };
      if (!response.ok || health.ok !== true || typeof health.publicKey !== "string") throw new Error("workspace_route_unavailable");
      if (health.publicKey !== hubKey) throw new Error("tls_identity_mismatch");
      if (health.pairingInvites !== 1 || health.workspaceInvitations !== 1 || health.workspaceRoutes !== 1) throw new Error("workspace_routes_upgrade_required");
      // The native transport proves the certificate on its own connection and
      // pins it again before each request. A browser cannot observe the leaf.
      const pinned = usesPinnedTransport();
      const proof = !pinned || networkId ? await verifyWorkspaceRouteProof(route, hubKey, signal, networkId) : undefined;
      const encryptionKey = !pinned && proof ? await importWorkspaceEncryptionKey(proof.encryptionKey) : undefined;
      if (needsRejoin && health.workspaceRejoin !== 1) throw new Error("workspace_sharing_upgrade_required");
      return { index, route, encryptionKey, networkId: proof?.networkId };
    })()]));
    let lastSubmissionFailure: unknown;
    while (candidates.size) {
      const candidate = await Promise.any(candidates.values()).catch(error => { throw lastSubmissionFailure ?? error; });
      candidates.delete(candidate.index);
      if (outer.aborted) throw outer.reason;
      try { return await submit(candidate); }
      catch (error) { if (outer.aborted || !retry(error)) throw error; lastSubmissionFailure = error; }
    }
    throw lastSubmissionFailure ?? new Error("workspace_route_unavailable");
  } catch (error) {
    if (outer.aborted) throw outer.reason;
    if (!(error instanceof AggregateError)) throw error;
    const failures = error.errors as unknown[];
    if (failures.some(item => item instanceof Error && item.message === "workspace_routes_upgrade_required")) throw new Error("workspace_routes_upgrade_required");
    if (failures.some(item => item instanceof Error && item.message === "workspace_sharing_upgrade_required")) throw new Error("workspace_sharing_upgrade_required");
    const verification = preferredVerificationFailure(failures.map(connectionVerificationFailure));
    if (verification === "identity-mismatch") throw new Error("tls_identity_mismatch");
    if (verification === "verification-unavailable") throw new Error("hub_tls_identity_required");
    if (verification === "invalid-key") throw new Error("invalid_hub_key");
    throw new Error("workspace_route_unavailable");
  } finally {
    race.abort();
  }
}

const importWorkspaceEncryptionKey = (key: string) => crypto.subtle.importKey("spki", unbase64(key), browserCurve, false, []);
export async function verifyWorkspaceRouteIdentity(route: Route, hubKey: string, signal: AbortSignal): Promise<CryptoKey> {
  return importWorkspaceEncryptionKey((await verifyWorkspaceRouteProof(route, hubKey, signal)).encryptionKey);
}
async function verifyWorkspaceRouteProof(route: Route, hubKey: string, signal: AbortSignal, networkId?: string) {
  const nonce = randomNonce();
  if (isEdgeTlsRoute(route)) {
    const query = new URLSearchParams({ nonce, origin: route.url });
    const edge = await hubFetch(route.url, "/api/edge-identity?" + query, hubKey, { signal, cache: "no-store" });
    if (!edge.ok) throw new Error("hub_tls_identity_required");
    verifyEdgeIdentity(await edge.json(), { publicKey: hubKey, nonce, origin: route.url }, verifyEd25519);
  }
  const query = new URLSearchParams({ nonce, ...(networkId ? { networkId } : {}) });
  const response = await hubFetch(route.url, WORKSPACE_PAIRING_PROOF_PATH + "?" + query, hubKey, { signal, cache: "no-store" });
  if (!response.ok || !crypto.subtle) throw new Error("hub_tls_identity_required");
  try {
    const proof = workspacePairingProofSchema.parse(await response.json());
    if (proof.hubPublicKey !== hubKey || proof.nonce !== nonce || proof.networkId && proof.networkId !== networkId
      || !verifyEd25519(hubKey, proof.signature, new TextEncoder().encode(workspacePairingProofText(proof)))) throw new Error("tls_identity_mismatch");
    return proof;
  } catch {
    if (signal.aborted) throw signal.reason;
    throw new Error("tls_identity_mismatch");
  }
}

/** Even an intermediary forwarding the coordinator's valid proof only
 * receives an authenticated ciphertext bound to the original request. */
export async function sealWorkspacePairingRequest(payload: unknown, recipient: CryptoKey): Promise<WorkspacePairingEnvelope> {
  const ephemeral = await crypto.subtle.generateKey(browserCurve, false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: recipient }, ephemeral.privateKey, 256);
  const secret = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const context = new TextEncoder().encode(WORKSPACE_PAIRING_ENVELOPE_KIND);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: nonce, info: context },
    secret, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: context }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return { kind: WORKSPACE_PAIRING_ENVELOPE_KIND, senderKey: base64(await crypto.subtle.exportKey("spki", ephemeral.publicKey)),
    nonce: base64(nonce.buffer), ciphertext: base64(ciphertext) };
}
