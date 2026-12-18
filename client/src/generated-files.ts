import { useEffect, useState } from "react";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { decodeBase64 } from "../../src/client-protocol/base64.js";
import { safeGeneratedFile } from "../../src/runtime/generated-file-policy.js";
import type { HubConnection } from "./connection.js";
import { invoke, isDesktop } from "./desktop-bridge.js";
import { exportAttachment } from "./attachment-export.js";
import { t } from "./i18n.js";

type WorkflowFile = { projectId: string; runId: string; revision?: number; target: "result" | "record" | "directory" | number };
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

export async function openGeneratedFile(connection: HubConnection, target: WorkflowFile | { attachmentId: string }, signal?: AbortSignal) {
  const key = connection.identity.hubPublicKey;
  if (!key || !isDesktop() || await nativeKey() !== key || key !== connection.identity.hubPublicKey || !loopback(connection)
    || signal?.aborted || connection.isClosed) throw new Error(t("操作失败"));
  const receipt = await connection.http<{ opened: boolean }>(endpoint, { method: "POST", signal, body: JSON.stringify({ ...target, action: "open" }) });
  if (receipt.opened !== true) throw new Error(t("操作失败"));
}

export async function downloadGeneratedFile(connection: HubConnection, target: WorkflowFile, name: string, signal: AbortSignal) {
  if (!safeGeneratedFile(name)) throw new Error(t("附件不可用"));
  const receipt = await connection.http<{ data: string; sha256: string }>(endpoint, { method: "POST", signal, body: JSON.stringify({ ...target, action: "download" }) });
  if (signal.aborted || connection.isClosed || typeof receipt.data !== "string" || receipt.data.length > 22_369_624) throw new Error(t("附件下载失败"));
  const bytes = decodeBase64(receipt.data);
  if (bytesToHex(sha256(bytes)) !== receipt.sha256) throw new Error(t("附件下载校验失败，请重试。"));
  return exportAttachment(new Blob([bytes], { type: "application/octet-stream" }), name);
}
