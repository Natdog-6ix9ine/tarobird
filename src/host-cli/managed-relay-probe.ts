import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { z } from "zod";

const healthBody = z.object({ ok: z.literal(true), publicKey: z.string() });

/** Checks the public ingress, the local business certificate and the original
 * Hub identity through the same TLS path used by a paired device. */
export function probeManagedRelay(origin: URL, publicKey: string, fingerprint: string, ca?: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(8_000);
    const probe = request(new URL("/health", origin), {
      agent: false, ca, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { Accept: "application/json" },
      checkServerIdentity: (host, cert) => checkServerIdentity(host, cert) ??
        (cert.fingerprint256 === fingerprint ? undefined : new Error("managed_relay_probe_certificate_mismatch")),
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error("managed_relay_probe_unavailable"));
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > 4096) response.destroy(new Error("managed_relay_probe_response_too_large"));
        else chunks.push(chunk);
      });
      response.once("end", () => {
        try {
          const result = healthBody.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          if (result.publicKey !== publicKey) throw new Error("managed_relay_probe_identity_mismatch");
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    probe.once("error", reject);
    probe.end();
  });
}
