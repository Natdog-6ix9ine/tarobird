import { createHash } from "node:crypto";
import path from "node:path";
import AdmZip from "adm-zip";
import { z } from "zod";
import { idSchema } from "../client-protocol/id.js";
import { PROJECT_FILE_LIMIT } from "../client-protocol/projects.js";
import { safeGeneratedSegment } from "../runtime/generated-file-policy.js";
import type { AuthSession } from "./auth.js";
import { HubError } from "./errors.js";
import { accessGenerated, launchGeneratedFile, openGeneratedAttachment, readGenerated, unavailable, type LaunchFile } from "./generated-file-access.js";
import { isLoopback } from "./network.js";
import type { HubServer } from "./server.js";

type Host = Pick<HubServer, "store" | "auth" | "attachments" | "projects">;
type Context = {
  session: Pick<AuthSession, "deviceId" | "userId">; instanceAllowed: boolean; edgeProxy: boolean;
  remoteAddress?: string; validate: () => Promise<void>;
};
const request = z.union([
  z.strictObject({ action: z.literal("open"), attachmentId: idSchema }),
  z.strictObject({ action: z.enum(["open", "download"]), projectId: z.string().regex(/^prj_[a-f0-9]{32}$/), runId: idSchema,
    revision: z.number().int().nonnegative().optional(), target: z.union([z.enum(["directory", "result", "record"]), z.number().int().min(0).max(PROJECT_FILE_LIMIT - 1)]) }),
]);
const resultName = "最终结果.md", recordName = "运行记录.json";
const downloadLimit = 16 * 1024 * 1024;

type LegacyFlow = {
  id: string;
  state: string;
  revision?: number;
  total: number;
  steps: string[];
  graph?: { nodes?: Array<{ title?: string }> };
  artifacts?: { dir: string; files: string[]; fileStatuses?: Array<"added" | "modified" | "deleted"> };
};

function legacyFlow(run: Record<string, unknown>): LegacyFlow | undefined {
  if (typeof run.id !== "string" || typeof run.state !== "string") return undefined;
  const config = run.config && typeof run.config === "object" ? run.config as Record<string, unknown> : {};
  const rawSteps = Array.isArray(config.steps) ? config.steps : [];
  const steps = rawSteps.map(step => {
    const record = step && typeof step === "object" ? step as Record<string, unknown> : {};
    return typeof record.instruction === "string" ? record.instruction : "";
  });
  const rawGraph = run.graph && typeof run.graph === "object" ? run.graph as Record<string, unknown> : undefined;
  const rawNodes = rawGraph && Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [];
  const graph = rawGraph
    ? { nodes: rawNodes.map(node => {
      const record = node && typeof node === "object" ? node as Record<string, unknown> : {};
      return { title: typeof record.title === "string" ? record.title : undefined };
    }) }
    : undefined;
  const rawArtifacts = run.artifacts && typeof run.artifacts === "object" ? run.artifacts as Record<string, unknown> : undefined;
  const artifacts = rawArtifacts && typeof rawArtifacts.dir === "string" && Array.isArray(rawArtifacts.files)
    && rawArtifacts.files.every(file => typeof file === "string")
    ? {
      dir: rawArtifacts.dir,
      files: rawArtifacts.files as string[],
      ...(Array.isArray(rawArtifacts.fileStatuses)
        ? { fileStatuses: rawArtifacts.fileStatuses.filter((status): status is "added" | "modified" | "deleted" =>
          status === "added" || status === "modified" || status === "deleted") }
        : {}),
    }
    : undefined;
  return {
    id: run.id,
    state: run.state,
    ...(typeof run.revision === "number" ? { revision: run.revision } : {}),
    total: steps.length,
    steps,
    ...(graph ? { graph } : {}),
    ...(artifacts ? { artifacts } : {}),
  };
}

function nodeTitle(flow: LegacyFlow, index: number) {
  return flow.graph?.nodes?.[index]?.title ?? (flow.steps?.[index]?.trim().split(/\r?\n/, 1)[0]?.slice(0, 60) || `步骤 ${index + 1}`);
}

function outputFiles(flow: LegacyFlow) {
  const names = [resultName, recordName];
  for (let index = 0; index < flow.total; index++) {
    const clean = Array.from(nodeTitle(flow, index).normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, "-").trim())
      .slice(0, 48).join("").replace(/[. ]+$/, "") || "未命名";
    const title = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(clean) ? "_" + clean : clean;
    names.push("节点/" + String(index + 1).padStart(2, "0") + "-" + title + ".md");
  }
  return names;
}

async function archive(root: string, output: string, flow: LegacyFlow, limit: number) {
  const zip = new AdmZip();
  let remaining = limit;
  for (const name of outputFiles(flow)) {
    const bytes = await readGenerated(root, output + "/" + name, remaining);
    remaining -= bytes.length;
    zip.addFile(name, bytes);
  }
  return zip.toBufferPromise();
}

function resolveTarget(root: string, flow: LegacyFlow, target: number | "directory" | "record" | "result") {
  if (typeof target === "number") {
    const file = flow.artifacts?.files[target];
    if (!file || flow.artifacts?.fileStatuses?.[target] === "deleted" || /^(?:workflow-outputs|node_modules)\//i.test(file)) throw unavailable();
    return file;
  }
  const directory = flow.artifacts?.dir;
  if (!directory || path.dirname(directory) !== path.join(root, "workflow-outputs") || !safeGeneratedSegment(path.basename(directory))) throw unavailable();
  const output = "workflow-outputs/" + path.basename(directory);
  return target === "directory" ? output : output + "/" + (target === "result" ? resultName : recordName);
}

export async function generatedFile(host: Host, context: Context, raw: unknown, launch: LaunchFile = launchGeneratedFile) {
  const parsed = request.safeParse(raw);
  if (!parsed.success) throw new HubError("invalid_generated_file", 400);
  const input = parsed.data;
  const { userId, deviceId } = context.session;
  const guard = async () => {
    await context.validate();
    await host.store.requireOwner(userId);
    if (input.action === "open" && (!context.instanceAllowed || context.edgeProxy || !isLoopback(context.remoteAddress ?? "")
      || !(await host.auth.localDesktopControllersInTransaction()).has(deviceId))) throw new HubError("local_controller_required", 403);
  };
  await host.store.db.serial(guard);
  try {
    if ("attachmentId" in input) {
      const { row } = await host.attachments.download({ userId }, input.attachmentId);
      const authorize = () => host.store.db.serial(async () => {
        await guard();
        await host.store.requireMember(userId, row.conversation_id);
        const visible = await host.store.db.get(
          "SELECT 1 FROM message_attachments ma JOIN messages m ON m.id=ma.message_id WHERE ma.attachment_id=? AND m.conversation_id=? " +
          "AND m.author_type='bot' AND m.status!='deleted' AND NOT EXISTS(SELECT 1 FROM retired_attachments WHERE attachment_id=ma.attachment_id) " +
          "AND NOT EXISTS(SELECT 1 FROM message_deletions WHERE message_id=m.id AND user_id=?) LIMIT 1", [row.id, row.conversation_id, userId]);
        if (!visible) throw new HubError("attachment_not_found", 404);
      });
      await authorize();
      await openGeneratedAttachment(host.attachments.directory, row, authorize, launch);
      return { opened: true };
    }

    const project = await host.projects.get(userId, input.projectId, guard);
    const root = project.folders[0];
    if (!root) throw unavailable();
    const current = async () => host.store.db.serial(async () => {
      await guard();
      const latest = await host.projects.getInTransaction(userId, project.id, async () => {});
      if (latest.conversationId !== project.conversationId || latest.folders[0] !== root) throw unavailable();
      const rows = await host.store.db.all<{ value: string }>(
        "SELECT value FROM meta WHERE key GLOB ? ORDER BY rowid DESC",
        [`agent-workflow:conversation:${project.conversationId}:*`],
      );
      let found: LegacyFlow | undefined;
      for (const row of rows) {
        let parsed: { run?: Record<string, unknown> };
        try {
          parsed = JSON.parse(row.value) as { run?: Record<string, unknown> };
        } catch {
          continue;
        }
        if (!parsed.run || parsed.run.ownerId !== userId || parsed.run.id !== input.runId) continue;
        found = legacyFlow(parsed.run);
        break;
      }
      const flow = found;
      if (!flow || !flow.artifacts || flow.revision !== input.revision || !["completed", "failed"].includes(flow.state)) throw unavailable();
      return flow;
    });
    const flow = await current();
    const relative = resolveTarget(root, flow, input.target);
    const authorize = async () => {
      if (resolveTarget(root, await current(), input.target) !== relative) throw unavailable();
    };
    const directory = input.target === "directory";
    if (input.action === "open") {
      await accessGenerated(root, relative, directory ? "directory" : "file", async (file, _stat, _handle, check) => {
        await authorize();
        await check();
        await launch(file, directory);
      });
      return { opened: true };
    }
    const limit = Math.min(downloadLimit, host.attachments.maxFileBytes);
    const bytes = directory ? await archive(root, relative, flow, limit) : await readGenerated(root, relative, limit);
    if (bytes.length > limit) throw new HubError("file_too_large", 413);
    await authorize();
    return { data: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw unavailable();
  }
}
