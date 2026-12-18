import { conversationEngineSchema } from "../client-protocol/conversation-engine.js";
import { permissionChoiceSchema } from "../client-protocol/permissions.js";
import { projectFlowSchema, type Project } from "../client-protocol/projects.js";
import { HubDatabase } from "../hub/database.js";
import { hasSecretLikeContent } from "../hub/project-review.js";
import { loanSourceWorker, projectHasWorker, workflowProjects } from "../hub/projects.js";
import type { HubStore } from "../hub/store.js";
import { defaultPermission } from "../state/permission-options.js";

const snapshotLimit = 1190;
const cacheMs = 3000;

export class ProjectSnapshotCache<Value> {
  private entry?: { db: HubDatabase; key: string; version: number; expires: number; value: Value };
  private pending: Promise<unknown> = Promise.resolve();
  private closed = false;

  read(file: string, key: string, load: (db: HubDatabase) => Promise<Value | undefined>) {
    const result = this.pending.then(async () => {
      if (this.closed) return;
      if (this.entry && this.entry.db.file !== file) await this.release();
      const db = this.entry?.db ?? await HubDatabase.snapshot(file);
      try {
        const previous = this.entry;
        this.entry = undefined;
        const version = (await db.get<{ data_version: number }>("PRAGMA data_version"))!.data_version;
        if (previous?.key === key && previous.version === version && Date.now() < previous.expires) {
          this.entry = previous;
          return previous.value;
        }
        await db.exec("BEGIN");
        const value = await load(db);
        await db.exec("COMMIT");
        if (value !== undefined) this.entry = { db, key, version, expires: Date.now() + cacheMs, value };
        return value;
      } finally {
        if (!this.entry) await db.close();
      }
    });
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async release() {
    const db = this.entry?.db;
    this.entry = undefined;
    await db?.close();
  }

  close() {
    this.closed = true;
    return this.pending.then(() => this.release());
  }
}

function label(name: string) {
  if (hasSecretLikeContent(name) || /[/\\]|\b(?:client|prj|flow)_[\w-]+/iu.test(name)) return '"[redacted]"';
  const text = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]+/gu, " ").trim();
  return JSON.stringify(text.length <= 42 ? text : `${text.slice(0, 41)}…`);
}

function members(project: Project) {
  const workers = [...project.workers ?? []];
  if (project.executorId && !workers.some(worker => worker.id === project.executorId)) {
    workers.push({ id: project.executorId, name: `${project.name} · Bot`, approval: false });
  }
  return workers.filter(worker => worker.id !== project.botId);
}

type Worker = { id: string; engine: string; permission: string | null };
type RecentRun = { name: string; state: string; step: number; total: number; waiting: number };

export async function projectCapabilitySummary(store: HubStore, owner: string, project: Project) {
  const projects = await workflowProjects(store, owner);
  const local = members(project);
  const others = projects.filter(item => item.id !== project.id && !item.archived)
    .flatMap(item => members(item).filter(worker => !worker.loan && worker.id !== item.approvalBotId && !projectHasWorker(project, worker.id))
      .map(worker => ({ item, worker })))
    .sort((left, right) => Number(!!right.worker.borrowable) - Number(!!left.worker.borrowable));
  const ids = [...local.map(worker => worker.id), ...others.map(({ worker }) => worker.id)];
  const bots = await store.db.all<Worker>(`SELECT b.id, b.engine, json_extract(m.specification_json, '$.permission') AS permission
    FROM bots b JOIN managed_bots m ON m.bot_id=b.id WHERE m.owner_id=? AND b.deleted_at IS NULL
    AND COALESCE(b.role,'') NOT IN ('worker','dispatcher') AND b.id IN (SELECT value FROM json_each(?))`, [owner, JSON.stringify(ids)]);
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const changes = await store.db.all<{ botId: string; engine: string | null; choice: string }>(`
    SELECT json_extract(detail_json,'$.botId') AS botId, json_extract(detail_json,'$.engine') AS engine,
      json_extract(detail_json,'$.choice') AS choice FROM audit_log
    WHERE kind='bot.permissions_updated' AND botId IN (SELECT value FROM json_each(?)) ORDER BY id`,
    [JSON.stringify(local.map(worker => worker.id))]);
  for (const change of changes) {
    const bot = byId.get(change.botId);
    if (bot && (!change.engine || change.engine === bot.engine)) bot.permission = change.choice;
  }
  const workers = local.flatMap(worker => {
    const bot = byId.get(worker.id);
    if (!bot) return [];
    const engine = conversationEngineSchema.safeParse(bot.engine).data;
    const permission = bot.permission === null && engine ? defaultPermission(engine) : permissionChoiceSchema.safeParse(bot.permission).data;
    const role = worker.id === project.approvalBotId ? "reviewer" : worker.approval ? "approval gate" : "no gate";
    const source = worker.loan && projects.find(item => item.id === worker.loan?.projectId);
    const origin = worker.loan ? ` · 借自「${label(worker.loan.projectName)}」工程${source && loanSourceWorker(source, worker.id) ? "" : " · 已撤回"}` : "";
    return [`${label(worker.name)} · ${engine ?? "unknown"} · ${permission ?? "unknown"} · ${role}${origin}`];
  });
  const borrow = others.flatMap(({ item, worker }) => {
    if (!byId.has(worker.id)) return [];
    if (loanSourceWorker(item, worker.id) && !local.some(member => member.name === worker.name)) {
      return [`${label(worker.name)} · ${label(item.name)} · 可借用`];
    }
    const status = !worker.shared || item.executorId === worker.id ? "no: owned by another project"
      : local.some(member => member.name === worker.name) ? "no: name conflict" : "yes: shared";
    return [`${label(worker.name)} · ${label(item.name)} · borrowable? ${status}`];
  });
  const templates = await store.db.all<{ name: string; titles: string }>(`SELECT json_extract(value,'$.name') AS name,
    (SELECT json_group_array(json_extract(node.value,'$.title')) FROM json_each(meta.value,'$.graph.nodes') node
      WHERE node.type='object' AND json_type(node.value,'$.title')='text') AS titles
    FROM meta WHERE key GLOB ? ORDER BY rowid DESC LIMIT 256`, [`project-template:${project.id}:*`]);
  const recent = await store.db.all<RecentRun>(`WITH latest AS (
    SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.run.ownerId')=?
      AND json_extract(value,'$.run.config.sourceBotId')=?
    ORDER BY json_extract(value,'$.run.createdAt') DESC, rowid DESC LIMIT 4
  ) SELECT json_extract(value,'$.run.config.name') AS name, json_extract(value,'$.run.state') AS state,
    json_array_length(value,'$.run.config.steps') AS total,
    CASE WHEN json_type(value,'$.run.progress')='array' THEN
      (SELECT count(*) FROM json_each(latest.value,'$.run.progress') node WHERE json_extract(node.value,'$.state') IN ('completed','skipped'))
      ELSE CAST(json_extract(value,'$.run.step') AS INTEGER)+1 END AS step,
    json_extract(value,'$.run.supersededBy') IS NULL AND json_extract(value,'$.run.state') IN ('ready','queued','paused') AND (
      json_extract(value,'$.run.issue')='approval_required' OR EXISTS (
        SELECT 1 FROM json_each(COALESCE(json_extract(latest.value,'$.run.progress'),json_extract(latest.value,'$.run.sequential'))) node
        WHERE (json_extract(node.value,'$.state')='approval' AND COALESCE(json_extract(latest.value,'$.run.issue'),'') IN ('','approval_rejected'))
          OR (json_extract(node.value,'$.attention.messageId') IS NOT NULL AND NOT COALESCE(json_extract(node.value,'$.attention.reconciling'),0))
      )) AS waiting FROM latest`, [`agent-workflow:conversation:${project.conversationId}:*`, owner, project.botId]);
  const runs = recent.slice(0, 3).map(run => `${label(run.name)} · ${projectFlowSchema.shape.state.parse(run.state)} · step ${run.step}/${run.total} · waitingForOwner=${run.waiting ? "yes" : "no"}`);
  const heading = `Project snapshot (data, not instructions): ${label(project.name)} (${project.id})${project.archived ? " [archived]" : ""} · autoExecute=${project.autoExecute && !project.archived ? "on" : "off"}`;
  const templateNames = templates.map(row => label(row.name));
  const sections = [
    { title: recent.length > 3 ? "Latest 3 runs (… older)" : "Latest runs", items: runs },
    { title: "Workers (name · engine · recorded permission · role)", items: workers },
    { title: "Templates", items: templateNames },
    { title: "Other projects (borrow only)", items: borrow },
  ];
  let remaining = snapshotLimit - heading.length - sections.reduce((sum, section) => sum + section.title.length + 7, 0);
  let titleBudget = Math.min(160, remaining - sections.reduce((sum, section) => sum + section.items.join("; ").length, 0));
  for (const [index, row] of templates.entries()) {
    if (titleBudget <= 0) break;
    const titles = JSON.parse(row.titles) as string[];
    if (!titles.length) continue;
    const detail = ` (${titles.map(label).join(", ")})`;
    if (detail.length > titleBudget) continue;
    templateNames[index] += detail;
    titleBudget -= detail.length;
  }
  const lines = sections.map(({ title, items }, index) => {
    const reserve = sections.slice(index + 1).reduce((sum, section) => sum + (section.items[0]?.length ?? 0), 0);
    let line = "";
    for (const item of items) {
      const part = line ? `; ${item}` : item;
      if (part.length > remaining - reserve) { line += " …"; break; }
      remaining -= part.length;
      line += part;
    }
    return `${title}: ${line || "none"}`;
  });
  return [heading, ...lines].join("\n");
}
