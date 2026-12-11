import { hasValidManifestDeviceProvenance, networkCanonical, networkGenesisText, networkManifestProof, networkMemberText, signedNetworkManifestSchema, type SignedNetworkManifest } from "../../src/client-protocol/private-network.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { verifyEd25519 } from "./native.js";

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};
const clientMemberId = (host: string, deviceId: string, generation = 1): string =>
  `pm_${base64Url(sha256(new TextEncoder().encode(networkMemberText(host, deviceId, generation))))}`;
const hashKey = (value: string): string => bytesToHex(sha256(new TextEncoder().encode(value)));
export function verifyNetworkMembership(raw: unknown, expectedHostKey?: string, pinned?: {id:string;authorityKey:string}): SignedNetworkManifest {
  const signed = signedNetworkManifestSchema.parse(raw), m = signed.manifest;

  if (networkCanonical(raw) !== networkCanonical(signed)
    || m.id !== `net_${bytesToHex(sha256(new TextEncoder().encode(networkGenesisText(m.authorityKey, m.genesisNonce))))}`
    || pinned && (m.id !== pinned.id || m.authorityKey !== pinned.authorityKey)
    || !verifyEd25519(m.authorityKey, signed.signature, new TextEncoder().encode(networkManifestProof(m)))
    || !hasValidManifestDeviceProvenance(m, clientMemberId, hashKey)
    || expectedHostKey && !m.hosts.some(host => host.publicKey === expectedHostKey)) throw new Error("network_membership_invalid");
  return signed;
}
