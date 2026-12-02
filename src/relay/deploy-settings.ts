import { createHash } from "node:crypto";

export const settingsRoot = "/etc/tarocub-relay";
export const settingsPath = `${settingsRoot}/@deployment@`;

// A code-only upgrade can reuse settings, while rollback retains the exact
// previous credentials. Only the root installer writes these directories.
export function relaySettings(service: "relay" | "ntfy", inputs: Record<string, string | Buffer>) {
  const digest = createHash("sha256");
  for (const [name, value] of Object.entries(inputs)) {
    digest.update(JSON.stringify([name, createHash("sha256").update(value).digest("hex")]));
  }
  const directory = `${settingsRoot}/${service}/${digest.digest("hex").slice(0, 24)}`;
  const files = Object.fromEntries(Object.entries(inputs).map(([name, value]) => [
    name, typeof value === "string" ? value.replaceAll(settingsPath, directory) : value,
  ]));
  return { directory, files, install: `stage_settings ${directory} tarocub-${service} ${Object.keys(files).join(" ")}` };
}
