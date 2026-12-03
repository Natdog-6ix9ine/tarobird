import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import {
  MAX_WORKSPACE_PAIRING_REQUEST_BYTES, WORKSPACE_PAIRING_ENVELOPE_KIND, workspacePairingEnvelopeSchema, workspacePairingNetworkIdSchema,
} from "../client-protocol/workspace-pairing-transport.js";
import { pairRequestSchema, pairingRequestIdSchema } from "../client-protocol/pairing-invites.js";
import type { HubAuth } from "./auth.js";
import { HubError } from "./store.js";

export class WorkspacePairingTransport {
  // Stable for the process, so independent routes can serve a single Hub.
  // Re-probe after restart to obtain its fresh encryption key.
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  private readonly encryptionKey = this.keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");

  constructor(private readonly auth: HubAuth) {}

  proof(rawNonce: unknown, source: string, rawNetwork: string | null, currentWorkspaceId: () => Promise<string | undefined>) {
    const nonce = pairingRequestIdSchema.parse(rawNonce);
    const expected = rawNetwork === null ? undefined : workspacePairingNetworkIdSchema.parse(rawNetwork);
    return this.auth.workspacePairingProof(nonce, this.encryptionKey, source, expected
      ? async () => await currentWorkspaceId() === expected ? expected : undefined : undefined);
  }

  async request(input: unknown, source: string) {
    const envelope = workspacePairingEnvelopeSchema.parse(input);
    let raw: unknown;
    try {
      const sender = createPublicKey({ key: Buffer.from(envelope.senderKey, "base64"), format: "der", type: "spki" });
      if (sender.asymmetricKeyType !== "ec" || sender.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("pairing_encryption_key_invalid");
      const bytes = Buffer.from(envelope.ciphertext, "base64");
      if (bytes.length <= 16 || bytes.length > MAX_WORKSPACE_PAIRING_REQUEST_BYTES + 16) throw new Error("pairing_ciphertext_invalid");
      const secret = diffieHellman({ privateKey: this.keys.privateKey, publicKey: sender });
      const nonce = Buffer.from(envelope.nonce, "base64"), context = Buffer.from(WORKSPACE_PAIRING_ENVELOPE_KIND);
      const key = Buffer.from(hkdfSync("sha256", secret, nonce, context, 32));
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(context);
      decipher.setAuthTag(bytes.subarray(-16));
      raw = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8"));
      if (pairRequestSchema.parse(raw).workspace?.authorityKey !== this.auth.publicKey) throw new Error("workspace_invitation_mismatch");
    } catch {
      throw new HubError("workspace_pairing_transport_invalid", 400);
    }
    return this.auth.pairInvited(raw, source);
  }
}
