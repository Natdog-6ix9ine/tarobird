import { z } from "zod";
import { pairingRequestIdSchema } from "./pairing-invites.js";

export const WORKSPACE_PAIRING_PROOF_PATH = "/api/network/workspace-pairing-proof";
export const WORKSPACE_PAIRING_SUBMIT_PATH = "/api/network/workspace-pair";
const encryptionKey = z.string().regex(/^[A-Za-z0-9+/]{122}==$/);
export const workspacePairingNetworkIdSchema = z.string().regex(/^net_[a-f0-9]{64}$/);
export const workspacePairingProofSchema = z.object({
  nonce: pairingRequestIdSchema,
  hubPublicKey: z.string().regex(/^[A-Za-z0-9+/]{59}=$/),
  encryptionKey,
  networkId: workspacePairingNetworkIdSchema.optional(),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
}).strict();
export type WorkspacePairingProof = z.infer<typeof workspacePairingProofSchema>;
export function workspacePairingProofText({ nonce, hubPublicKey, encryptionKey, networkId }: Omit<WorkspacePairingProof, "signature">): string {
  return JSON.stringify(["tarocub/workspace-pairing-proof/v1", nonce, hubPublicKey, encryptionKey, ...(networkId ? [networkId] : [])]);
}

// The existing pairing body remains inside the envelope. Cap the encoded
// request independently, including GCM's 16-byte tag and base64 expansion.
export const MAX_WORKSPACE_PAIRING_REQUEST_BYTES = 256 * 1024;
export const WORKSPACE_PAIRING_ENVELOPE_LIMIT = 4 * Math.ceil((MAX_WORKSPACE_PAIRING_REQUEST_BYTES + 16) / 3) + 300;
export const WORKSPACE_PAIRING_ENVELOPE_KIND = "workspace-pairing.v1";
export const workspacePairingEnvelopeSchema = z.object({
  kind: z.literal(WORKSPACE_PAIRING_ENVELOPE_KIND),
  senderKey: encryptionKey,
  nonce: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
  ciphertext: z.string().min(24).max(WORKSPACE_PAIRING_ENVELOPE_LIMIT).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();
export type WorkspacePairingEnvelope = z.infer<typeof workspacePairingEnvelopeSchema>;
