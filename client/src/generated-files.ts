import { useEffect, useState } from "react";
import type { HubConnection } from "./connection.js";
import { invoke, isDesktop } from "./desktop-bridge.js";
import { t } from "./i18n.js";

type Mode = "open" | "download";
const endpoint = "/api/generated-files";
let pending: Promise<string | undefined> | undefined;

function nativeKey() {
  return pending ??= invoke<{ publicKey?: string }>("desktop_host", { action: "status" })
    .then(value => value?.publicKey).catch(() => undefined).finally(() => { pending = undefined; });
}

function loopback(connection: HubConnection) {
  try {
    const url = new URL(connection.state.route?.url ?? "");
    return !url.username && !url.password && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch { return false; }
}

export function useGeneratedFileMode(connection?: HubConnection): Mode | undefined {
  const key = connection?.identity.hubPublicKey;
  const check = !!connection && isDesktop() && loopback(connection);
  const [status, setStatus] = useState<{ key: string; mode: Mode }>();
  useEffect(() => {
    if (!check || !key) return;
    let active = true;
    void nativeKey().then(value => { if (active) setStatus({ key, mode: value === key ? "open" : "download" }); });
    return () => { active = false; };
  }, [check, key]);
  if (!connection) return;
  return !check ? "download" : status?.key === key ? status?.mode : undefined;
}

export async function openGeneratedFile(connection: HubConnection, target: { attachmentId: string }, signal?: AbortSignal) {
  const key = connection.identity.hubPublicKey;
  if (!key || !isDesktop() || await nativeKey() !== key || key !== connection.identity.hubPublicKey || !loopback(connection)
    || signal?.aborted || connection.isClosed) throw new Error(t("操作失败"));
  const receipt = await connection.http<{ opened: boolean }>(endpoint, { method: "POST", signal, body: JSON.stringify({ ...target, action: "open" }) });
  if (receipt.opened !== true) throw new Error(t("操作失败"));
}
