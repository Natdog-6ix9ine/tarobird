import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { projectSchema, type Project } from "../src/client-protocol/projects.js";
import {
  PROJECT_ROLE_HISTORY_LIMIT, projectRolesStateSchema,
  type ProjectApproval, type ProjectRolesCommand, type ProjectRolesState, type ProjectTweaks,
} from "../src/client-protocol/project-roles.js";
import type { ProjectRoleSettings } from "../src/client-protocol/project-role-settings.js";
import { defaultPermission } from "../src/state/permission-options.js";
import { writeDeviceCapabilitiesInTransaction } from "../src/hub/local-controller.js";
import type { DesiredBotSettings, ProjectRoleApplier } from "../src/hub/project-role-applier.js";
import type { CheckRoleSettings, RoleSettingsRequest } from "../src/hub/project-role-check.js";
import { ProjectRoles, readProjectRoleDefaults, type OwnerAction } from "../src/hub/project-roles.js";
import { HubStore } from "../src/hub/store.js";

const OWNER = "owner";
const DEVICE = "owner_device";
const guard = async () => undefined;
const human: OwnerAction = { deviceId: DEVICE, botProvenance: false };
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const projectKey = (id: string) => `projects:v1:${sha256(OWNER)}:${id}`;

class FakeApplier implements ProjectRoleApplier {
  readonly calls: { botId: string; desired: DesiredBotSettings }[] = [];
  readonly waiting = new Set<string>();
  readonly fail = new Set<string>();
  async applySettings(botId: string, desired: DesiredBotSettings): Promise<void> {
    this.calls.push({ botId, desired });
    if (this.fail.has(botId)) throw new Error("apply failed");
    this.waiting.delete(botId);
  }
  async settingsWaiting(botId: string): Promise<boolean> { return this.waiting.has(botId); }
  callsFor(botId: string) { return this.calls.filter(call => call.botId === botId); }
}

let root: string;
let store: HubStore;
let applier: FakeApplier;
let checkCalls: (readonly RoleSettingsRequest[])[];
let checkImpl: (requests: readonly RoleSettingsRequest[]) => Promise<ProjectRoleSettings[]>;
let check: CheckRoleSettings;
let roles: ProjectRoles;
let clock: number;
let projectSeq = 0;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "project-roles-"));
  store = await HubStore.open(root);
  await store.db.run("INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES(?,?,?,?,?,0,?,?)",
    [DEVICE, OWNER, "Desktop", "desktop", "owner-key", 100, 100]);
  await writeDeviceCapabilitiesInTransaction(store.db, {
    id: DEVICE, publicKey: "owner-key", pairing: true, controller: true, interactiveDecision: true, source: "native-desktop",
  });
  applier = new FakeApplier();
  checkCalls = [];
  checkImpl = async requests => requests.map(({ settings }) => ({ ...settings }));
  check = async requests => { checkCalls.push(requests); return checkImpl(requests); };
  clock = 10_000;
  roles = new ProjectRoles({ store, check, applier, now: () => clock });
  projectSeq = 0;
});

afterEach(async () => {
  await store.db.close();
  await rm(root, { recursive: true, force: true });
});

const ds = (model: string, effort: ProjectRoleSettings["effort"] = ""): ProjectRoleSettings => ({ engine: "deepseek", model, effort });
const claude = (model = "claude-model", effort: ProjectRoleSettings["effort"] = "high"): ProjectRoleSettings => ({ engine: "claude", model, effort });
const approval = (mode: ProjectApproval["mode"], policy = ""): ProjectApproval => ({ mode, policy });
const botOf = (id: string, role: string) => `${role}_${id}`;

async function seedProject(id: string, options: { tweaks?: ProjectTweaks; archived?: boolean; engine?: Project["engine"]; incomplete?: boolean } = {}) {
  const bot = (role: string) => botOf(id, role);
  const input: Record<string, unknown> = {
    id, name: `Project ${id}`, engine: options.engine ?? "deepseek",
    folders: [`C:/workspaces/${id}`], memory: `C:/state/projects/${id}/memory`,
    botId: bot("sa"), conversationId: `chat_${id}`, createdAt: 1000 + ++projectSeq, pinned: false, archived: options.archived ?? false,
  };
  if (!options.incomplete) {
    Object.assign(input, {
      workers: [{ id: bot("reviewer"), name: "审批员", approval: false }],
      approvalBotId: bot("reviewer"), approvalMode: "auto", gateApprovalMode: "auto", policyGeneration: 1,
      roles: { planning: bot("planning"), requirement: bot("requirement"), executor: bot("executor"), creator: bot("creator") },
      reviewerId: bot("reviewer"),
    });
  }
  if (options.tweaks !== undefined) input.tweaks = options.tweaks;
  const project = projectSchema.parse(input);
  await store.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [projectKey(id), JSON.stringify(project)]);
  return project;
}

async function storedProject(id: string): Promise<Project> {
  const row = await store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [projectKey(id)]);
  return projectSchema.parse(JSON.parse(row!.value));
}

async function state(): Promise<ProjectRolesState> {
  return projectRolesStateSchema.parse(await roles.state(OWNER, guard));
}

async function run(command: ProjectRolesCommand, action: OwnerAction = human): Promise<ProjectRolesState> {
  return projectRolesStateSchema.parse(await roles.command(OWNER, command, guard, action));
}

async function setup(settings = ds("base")): Promise<ProjectRolesState> {
  return run({ action: "setup", revision: 0, settings });
}

async function expectHubError(promise: Promise<unknown>, code: string, status: number) {
  await expect(promise).rejects.toMatchObject({ code, status });
}

it("starts empty, sets up once and refuses commands before setup", async () => {
  expect(await state()).toEqual({ revision: 0, defaults: null, projects: [], history: [] });
  expect(await readProjectRoleDefaults(store, OWNER)).toBeNull();
  await expectHubError(run({ action: "default", revision: 0, post: "sa", settings: ds("x") }), "project_roles_not_set", 409);
  await expectHubError(run({ action: "default-approval", revision: 0, approval: approval("suggest") }), "project_roles_not_set", 409);

  const result = await setup(ds("deepseek-v4.1"));
  expect(result.revision).toBe(1);
  expect(result.defaults).toEqual({
    posts: { sa: ds("deepseek-v4.1"), planning: ds("deepseek-v4.1"), requirement: ds("deepseek-v4.1"), executor: ds("deepseek-v4.1"), reviewer: ds("deepseek-v4.1") },
    approval: { mode: "auto", policy: "" },
  });
  expect(result.projects).toEqual([]);
  expect(result.history).toHaveLength(5);
  expect(result.history.map(entry => entry.target).sort()).toEqual(["executor", "planning", "requirement", "reviewer", "sa"]);
  expect(result.history.every(entry => entry.before === null && entry.project === undefined && entry.revertOf === undefined)).toBe(true);
  expect(checkCalls).toHaveLength(1);
  expect(checkCalls[0]!.map(request => request.role)).toEqual(["sa", "planning", "requirement", "executor", "reviewer", "creator"]);
  expect(await readProjectRoleDefaults(store, OWNER)).toEqual(result.defaults);
  await expectHubError(setup(ds("other")), "project_roles_conflict", 409);
  expect((await state()).revision).toBe(1);
});

it("a default change reaches only untweaked projects, including archived ones", async () => {
  await setup(ds("base"));
  await seedProject("plain", { tweaks: {} });
  await seedProject("tweaked", { tweaks: { planning: ds("mine", "high") } });
  await seedProject("archived", { tweaks: {}, archived: true });
  await seedProject("legacy");

  const next = await run({ action: "default", revision: 1, post: "planning", settings: ds("new", "high") });
  expect(next.revision).toBe(2);
  expect(next.defaults!.posts.planning).toEqual(ds("new", "high"));
  expect(next.history[0]).toMatchObject({ target: "planning", before: ds("base"), after: ds("new", "high") });
  expect(next.history[0]!.project).toBeUndefined();
  expect(next.history).toHaveLength(6);

  const plain = next.projects.find(project => project.id === "plain")!;
  expect(plain.posts.planning).toEqual({ botId: botOf("plain", "planning"), settings: ds("new", "high"), tweaked: false, waiting: false });
  const tweaked = next.projects.find(project => project.id === "tweaked")!;
  expect(tweaked.posts.planning).toEqual({ botId: botOf("tweaked", "planning"), settings: ds("mine", "high"), tweaked: true, waiting: false });
  const archived = next.projects.find(project => project.id === "archived")!;
  expect(archived.archived).toBe(true);
  expect(archived.posts.planning.settings).toEqual(ds("new", "high"));
  expect(next.projects.map(project => project.id).sort()).toEqual(["archived", "plain", "tweaked"]);

  expect(applier.callsFor(botOf("plain", "planning"))).toHaveLength(1);
  expect(applier.callsFor(botOf("plain", "planning"))[0]!.desired).toEqual({ ...ds("new", "high"), permission: "normal" });
  expect(applier.callsFor(botOf("archived", "planning"))).toHaveLength(1);
  expect(applier.callsFor(botOf("tweaked", "planning"))).toHaveLength(0);
  expect(applier.callsFor(botOf("legacy", "planning"))).toHaveLength(0);
  expect(applier.calls).toHaveLength(2);
});

it("updates the SA engine and conversation, and hands executor settings to the creator Bot", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });

  const saNext = claude("sa-model");
  const afterSa = await run({ action: "default", revision: 1, post: "sa", settings: saNext });
  expect((await storedProject("p")).engine).toBe("claude");
  expect(applier.callsFor(botOf("p", "sa"))[0]!.desired).toEqual({
    ...saNext, permission: "bypass", conversationId: "chat_p",
  });
  expect(afterSa.projects[0]!.posts.sa.settings).toEqual(saNext);
  expect(afterSa.projects[0]!.posts.sa.botId).toBe(botOf("p", "sa"));

  checkCalls = [];
  const executorNext = claude("executor-model", "high");
  const afterExecutor = await run({ action: "default", revision: 2, post: "executor", settings: executorNext });
  expect(checkCalls).toHaveLength(1);
  expect(checkCalls[0]!.map(request => request.role)).toEqual(["executor", "creator"]);
  const executorDesired = { ...executorNext, permission: "claude-accept-edits" };
  expect(applier.callsFor(botOf("p", "executor")).at(-1)!.desired).toEqual(executorDesired);
  expect(applier.callsFor(botOf("p", "creator")).at(-1)!.desired).toEqual(executorDesired);
  expect(afterExecutor.projects[0]!.posts.executor.settings).toEqual(executorNext);
  expect(JSON.stringify(afterExecutor.projects)).not.toContain(botOf("p", "creator"));
});

it("keeps a tweak and drops it back to the default", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });

  const tweak1 = ds("tweak-one", "high");
  const first = await run({ action: "tweak", revision: 1, projectId: "p", post: "planning", settings: tweak1 });
  expect(first.revision).toBe(2);
  expect(first.history[0]).toMatchObject({ target: "planning", project: { id: "p", name: "Project p" }, before: null, after: tweak1 });
  expect(first.projects[0]!.posts.planning).toEqual({ botId: botOf("p", "planning"), settings: tweak1, tweaked: true, waiting: false });
  expect((await storedProject("p")).tweaks).toEqual({ planning: tweak1 });
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired).toEqual({ ...tweak1, permission: "normal" });

  const tweak2 = ds("tweak-two");
  const second = await run({ action: "tweak", revision: 2, projectId: "p", post: "planning", settings: tweak2 });
  expect(second.revision).toBe(3);
  expect(second.history[0]).toMatchObject({ target: "planning", project: { id: "p", name: "Project p" }, before: tweak1, after: tweak2 });
  expect(second.projects[0]!.posts.planning.settings).toEqual(tweak2);

  const dropped = await run({ action: "tweak", revision: 3, projectId: "p", post: "planning", settings: null });
  expect(dropped.revision).toBe(4);
  expect(dropped.history[0]).toMatchObject({ target: "planning", project: { id: "p", name: "Project p" }, before: tweak2, after: null });
  expect(dropped.projects[0]!.posts.planning).toEqual({ botId: botOf("p", "planning"), settings: ds("base"), tweaked: false, waiting: false });
  expect((await storedProject("p")).tweaks).toEqual({});
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired).toEqual({ ...ds("base"), permission: "normal" });
});

it("keeps approval defaults and project tweaks, including mode off", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  await seedProject("q", { tweaks: {} });

  const defaultApproval = approval("suggest", "  ask before risky  ");
  const afterDefault = await run({ action: "default-approval", revision: 1, approval: defaultApproval });
  expect(afterDefault.revision).toBe(2);
  expect(afterDefault.defaults!.approval).toEqual(approval("suggest", "ask before risky"));
  expect(afterDefault.history[0]).toMatchObject({ target: "approval", before: approval("auto"), after: approval("suggest", "ask before risky") });
  expect(afterDefault.history[0]!.project).toBeUndefined();
  expect(afterDefault.projects.every(project => !project.approvalTweaked && project.approval.mode === "suggest")).toBe(true);
  let stored = await storedProject("p");
  expect(stored).toMatchObject({ approvalBotId: botOf("p", "reviewer"), approvalMode: "suggest", gateApprovalMode: "suggest", approvalPolicy: "ask before risky", policyGeneration: 2 });

  const off = approval("off", "");
  const afterTweak = await run({ action: "tweak-approval", revision: 2, projectId: "p", approval: off });
  expect(afterTweak.revision).toBe(3);
  expect(afterTweak.history[0]).toMatchObject({ target: "approval", project: { id: "p", name: "Project p" }, before: null, after: off });
  expect(afterTweak.projects.find(project => project.id === "p")!.approval).toEqual(off);
  expect(afterTweak.projects.find(project => project.id === "p")!.approvalTweaked).toBe(true);
  stored = await storedProject("p");
  expect(stored.approvalBotId).toBeUndefined();
  expect(stored.approvalMode).toBeUndefined();
  expect(stored.gateApprovalMode).toBeUndefined();
  expect(stored.approvalPolicy).toBeUndefined();
  expect(stored.policyGeneration).toBe(3);
  expect((await storedProject("q")).approvalMode).toBe("suggest");

  const manual = approval("auto", "only tests");
  const afterAuto = await run({ action: "tweak-approval", revision: 3, projectId: "p", approval: manual });
  expect(afterAuto.history[0]).toMatchObject({ target: "approval", project: { id: "p", name: "Project p" }, before: off, after: manual });
  stored = await storedProject("p");
  expect(stored).toMatchObject({ approvalBotId: botOf("p", "reviewer"), approvalMode: "auto", gateApprovalMode: "auto", approvalPolicy: "only tests", policyGeneration: 4 });

  const dropped = await run({ action: "tweak-approval", revision: 4, projectId: "p", approval: null });
  expect(dropped.revision).toBe(5);
  expect(dropped.history[0]).toMatchObject({ target: "approval", project: { id: "p", name: "Project p" }, before: manual, after: null });
  expect(dropped.projects.find(project => project.id === "p")!).toMatchObject({ approvalTweaked: false, approval: approval("suggest", "ask before risky") });
  stored = await storedProject("p");
  expect(stored).toMatchObject({ approvalBotId: botOf("p", "reviewer"), approvalMode: "suggest", gateApprovalMode: "suggest", approvalPolicy: "ask before risky", policyGeneration: 5 });

  await run({ action: "tweak-approval", revision: 5, projectId: "p", approval: off });
  const afterDefaultOff = await run({ action: "default-approval", revision: 6, approval: off });
  expect(afterDefaultOff.projects.find(project => project.id === "q")!.approval).toEqual(off);
  expect((await storedProject("q")).approvalBotId).toBeUndefined();
  expect(afterDefaultOff.projects.find(project => project.id === "p")!.approval).toEqual(off);
});

it("refuses a stale revision and keeps the revision for a no-op", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });

  const noop = await run({ action: "default", revision: 1, post: "sa", settings: ds("base") });
  expect(noop.revision).toBe(1);
  expect(noop.history).toHaveLength(5);
  expect(applier.calls).toHaveLength(0);

  const noopTweak = await run({ action: "tweak", revision: 1, projectId: "p", post: "planning", settings: null });
  expect(noopTweak.revision).toBe(1);
  expect(noopTweak.history).toHaveLength(5);
  const noopApproval = await run({ action: "tweak-approval", revision: 1, projectId: "p", approval: null });
  expect(noopApproval.revision).toBe(1);
  expect(noopApproval.history).toHaveLength(5);

  await expectHubError(run({ action: "default", revision: 0, post: "planning", settings: ds("new") }), "project_roles_conflict", 409);
  const changed = await run({ action: "default", revision: 1, post: "planning", settings: ds("new") });
  expect(changed.revision).toBe(2);
  await expectHubError(run({ action: "default", revision: 1, post: "sa", settings: ds("later") }), "project_roles_conflict", 409);
  const final = await state();
  expect(final.revision).toBe(2);
  expect(final.defaults!.posts.planning).toEqual(ds("new"));
  expect(final.defaults!.posts.sa).toEqual(ds("base"));
  expect(final.history).toHaveLength(6);
});

it("reverts default and project changes, refusing missing entries and rechecking old settings", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });

  const defaultChange = await run({ action: "default", revision: 1, post: "planning", settings: ds("first", "high") });
  const defaultChangeId = defaultChange.history[0]!.id;
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired.model).toBe("first");

  const revertedDefault = await run({ action: "revert", revision: 2, changeId: defaultChangeId });
  expect(revertedDefault.revision).toBe(3);
  expect(revertedDefault.history[0]).toMatchObject({
    target: "planning", before: ds("first", "high"), after: ds("base"), revertOf: defaultChangeId,
  });
  expect(revertedDefault.history[0]!.project).toBeUndefined();
  expect(revertedDefault.defaults!.posts.planning).toEqual(ds("base"));
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired.model).toBe("base");

  const sameAgain = await run({ action: "revert", revision: 3, changeId: defaultChangeId });
  expect(sameAgain.revision).toBe(3);
  expect(sameAgain.history).toHaveLength(7);

  const tweakChange = await run({ action: "tweak", revision: 3, projectId: "p", post: "planning", settings: ds("tw") });
  const tweakChangeId = tweakChange.history[0]!.id;
  await run({ action: "default", revision: 4, post: "planning", settings: ds("moved") });
  const revertedTweak = await run({ action: "revert", revision: 5, changeId: tweakChangeId });
  expect(revertedTweak.revision).toBe(6);
  expect(revertedTweak.history[0]).toMatchObject({
    target: "planning", project: { id: "p", name: "Project p" }, before: ds("tw"), after: null, revertOf: tweakChangeId,
  });
  expect(revertedTweak.projects[0]!.posts.planning).toMatchObject({ tweaked: false, settings: ds("moved") });
  expect((await storedProject("p")).tweaks).toEqual({});
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired.model).toBe("moved");

  const setupEntry = revertedTweak.history.find(entry => entry.target === "sa" && entry.before === null)!;
  await expectHubError(run({ action: "revert", revision: 6, changeId: setupEntry.id }), "project_roles_conflict", 409);

  const goneTweak = await run({ action: "tweak", revision: 6, projectId: "p", post: "requirement", settings: ds("gone") });
  const goneChangeId = goneTweak.history[0]!.id;
  await store.db.run("DELETE FROM meta WHERE key=?", [projectKey("p")]);
  await expectHubError(run({ action: "revert", revision: 7, changeId: goneChangeId }), "project_roles_conflict", 409);

  await seedProject("r", { tweaks: {} });
  const oldDefault = await run({ action: "default", revision: 7, post: "requirement", settings: ds("old-model") });
  const oldChangeId = oldDefault.history[0]!.id;
  checkImpl = async () => { throw Object.assign(new Error("model_unavailable"), { code: "model_unavailable", status: 409 }); };
  await expectHubError(run({ action: "revert", revision: 8, changeId: oldChangeId }), "model_unavailable", 409);
  expect((await state()).defaults!.posts.requirement).toEqual(ds("old-model"));
});

it("brings a project up to defaults that changed while it was being created", async () => {
  await setup(ds("base"));
  const used = (await readProjectRoleDefaults(store, OWNER))!;
  await run({ action: "default", revision: 1, post: "sa", settings: claude() });
  await run({ action: "default", revision: 2, post: "executor", settings: ds("newer") });
  await run({ action: "default", revision: 3, post: "planning", settings: ds("newer") });
  await run({ action: "default-approval", revision: 4, approval: approval("off") });
  await seedProject("late", { tweaks: { planning: ds("own") } });
  applier.calls.length = 0;

  await roles.projectCreated(OWNER, "late", used);

  expect(applier.calls.map(call => call.botId).sort()).toEqual(["creator", "executor", "sa"].map(role => botOf("late", role)));
  expect(applier.callsFor(botOf("late", "sa"))[0]!.desired).toMatchObject({ ...claude(), conversationId: "chat_late" });
  expect(applier.callsFor(botOf("late", "executor"))[0]!.desired).toMatchObject(ds("newer"));
  const stored = await storedProject("late");
  expect(stored.engine).toBe("claude");
  expect(stored.approvalBotId).toBeUndefined();
  expect((await state()).revision).toBe(5);

  applier.calls.length = 0;
  await roles.projectCreated(OWNER, "late", (await readProjectRoleDefaults(store, OWNER))!);
  expect(applier.calls).toEqual([]);
});

it("keeps a failed hand-over pending, shows it waiting, and retries on the next command and resume", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  applier.waiting.add(botOf("p", "executor"));
  expect((await state()).projects[0]!.posts.executor.waiting).toBe(true);
  applier.waiting.delete(botOf("p", "executor"));

  applier.fail.add(botOf("p", "planning"));
  const failed = await run({ action: "default", revision: 1, post: "planning", settings: ds("one") });
  expect(failed.revision).toBe(2);
  expect(failed.projects[0]!.posts.planning.waiting).toBe(true);
  expect(applier.callsFor(botOf("p", "planning"))).toHaveLength(1);

  await roles.resume();
  expect((await state()).projects[0]!.posts.planning.waiting).toBe(true);

  applier.fail.delete(botOf("p", "planning"));
  const next = await run({ action: "default", revision: 2, post: "requirement", settings: ds("two") });
  expect(next.projects[0]!.posts.planning.waiting).toBe(false);
  expect(next.projects[0]!.posts.requirement.waiting).toBe(false);
  expect(applier.callsFor(botOf("p", "planning"))).toHaveLength(3);
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired.model).toBe("one");

  applier.fail.add(botOf("p", "sa"));
  await run({ action: "default", revision: 3, post: "sa", settings: ds("sa-new") });
  expect((await state()).projects[0]!.posts.sa.waiting).toBe(true);
  await roles.resume();
  expect((await state()).projects[0]!.posts.sa.waiting).toBe(true);
  applier.fail.delete(botOf("p", "sa"));
  await roles.resume();
  expect((await state()).projects[0]!.posts.sa.waiting).toBe(false);
});

it("refuses Bot provenance and devices that are not interactive owners", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  const before = checkCalls.length;
  const command: ProjectRolesCommand = { action: "default", revision: 1, post: "planning", settings: ds("new") };
  await expectHubError(run(command, { deviceId: DEVICE, botProvenance: true }), "project_human_decision_required", 403);
  await expectHubError(run(command, { botProvenance: false }), "project_human_decision_required", 403);
  await expectHubError(run(command, { deviceId: "unknown_device", botProvenance: false }), "project_human_decision_required", 403);
  expect(checkCalls.length).toBe(before);
  expect((await state()).revision).toBe(1);
});

it("does not list or change a project without tweaks", async () => {
  await setup(ds("base"));
  const legacy = await seedProject("legacy");
  await seedProject("managed", { tweaks: {} });

  expect((await state()).projects.map(project => project.id)).toEqual(["managed"]);
  const changed = await run({ action: "default", revision: 1, post: "planning", settings: ds("new") });
  expect(changed.projects.map(project => project.id)).toEqual(["managed"]);
  expect(await storedProject("legacy")).toEqual(legacy);
  expect(applier.callsFor(botOf("legacy", "planning"))).toHaveLength(0);
  expect(applier.callsFor(botOf("managed", "planning"))).toHaveLength(1);

  await expectHubError(run({ action: "tweak", revision: 2, projectId: "legacy", post: "planning", settings: ds("x") }), "project_roles_conflict", 409);
  await expectHubError(run({ action: "tweak-approval", revision: 2, projectId: "legacy", approval: approval("off") }), "project_roles_conflict", 409);
  expect(await storedProject("legacy")).toEqual(legacy);
  expect(await roles.recordBotSettings(OWNER, botOf("legacy", "planning"), ds("x"))).toBe(false);
});

it("skips listed projects whose Bot ids are incomplete", async () => {
  await setup(ds("base"));
  await seedProject("incomplete", { tweaks: {}, incomplete: true });
  await seedProject("complete", { tweaks: {} });

  const current = await state();
  expect(current.projects.map(project => project.id)).toEqual(["complete"]);
  await run({ action: "default", revision: 1, post: "planning", settings: ds("new") });
  expect(applier.callsFor(botOf("incomplete", "planning"))).toHaveLength(0);
  expect(applier.callsFor(botOf("complete", "planning"))).toHaveLength(1);
});

it("records settings edited on a Bot page as a tweak, and returns false for other Bots", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  const checksBefore = checkCalls.length;

  expect(await roles.recordBotSettings(OWNER, botOf("p", "planning"), ds("edited", "high"))).toBe(true);
  let current = await state();
  expect(current.revision).toBe(2);
  expect(current.history[0]).toMatchObject({ target: "planning", project: { id: "p", name: "Project p" }, before: null, after: ds("edited", "high") });
  expect(current.projects[0]!.posts.planning).toMatchObject({ tweaked: true, settings: ds("edited", "high") });
  expect((await storedProject("p")).tweaks).toEqual({ planning: ds("edited", "high") });
  expect(applier.callsFor(botOf("p", "planning")).at(-1)!.desired).toEqual({ ...ds("edited", "high"), permission: "normal" });

  expect(await roles.recordBotSettings(OWNER, botOf("p", "planning"), ds("base"))).toBe(true);
  current = await state();
  expect(current.revision).toBe(3);
  expect(current.history[0]).toMatchObject({ target: "planning", project: { id: "p", name: "Project p" }, before: ds("edited", "high"), after: null });
  expect(current.projects[0]!.posts.planning).toMatchObject({ tweaked: false, settings: ds("base") });
  expect((await storedProject("p")).tweaks).toEqual({});

  expect(await roles.recordBotSettings(OWNER, "some_other_bot", ds("x"))).toBe(false);
  expect((await state()).revision).toBe(3);

  const executorSettings = claude("edited-executor");
  expect(await roles.recordBotSettings(OWNER, botOf("p", "executor"), executorSettings)).toBe(true);
  expect(applier.callsFor(botOf("p", "executor")).at(-1)!.desired).toEqual({ ...executorSettings, permission: "claude-accept-edits" });
  expect(applier.callsFor(botOf("p", "creator")).at(-1)!.desired).toEqual({ ...executorSettings, permission: "claude-accept-edits" });
  expect(checkCalls.length).toBe(checksBefore);
});

it("keeps at most the newest history entries", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  let current = await state();
  const ids: string[] = [];
  for (let index = 0; index < PROJECT_ROLE_HISTORY_LIMIT + 5; index++) {
    const settings = ds(`model-${index}`);
    current = await run({ action: "default", revision: current.revision, post: "planning", settings });
    ids.push(current.history[0]!.id);
  }
  expect(current.history).toHaveLength(PROJECT_ROLE_HISTORY_LIMIT);
  expect(current.history.map(entry => entry.id)).toEqual(ids.slice(-PROJECT_ROLE_HISTORY_LIMIT).reverse());
  expect(current.history[0]!.after).toEqual(ds(`model-${PROJECT_ROLE_HISTORY_LIMIT + 4}`));
  expect(current.history.at(-1)!.after).toEqual(ds(`model-${5}`));
});

it("refuses an engine a locked post cannot use before consulting the catalogue", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  const callsBefore = checkCalls.length;
  await expectHubError(run({ action: "default", revision: 1, post: "planning", settings: { engine: "codex", model: "", effort: "" } }), "project_role_engine_unsupported", 409);
  await expectHubError(run({ action: "tweak", revision: 1, projectId: "p", post: "reviewer", settings: { engine: "kimi", model: "", effort: "" } }), "project_role_engine_unsupported", 409);
  expect(checkCalls.length).toBe(callsBefore);
  await expectHubError(roles.recordBotSettings(OWNER, botOf("p", "planning"), { engine: "codex", model: "", effort: "" }), "project_role_engine_unsupported", 409);
  expect((await state()).revision).toBe(1);
});

it("serializes two commands with the same revision and lets the other conflict", async () => {
  await setup(ds("base"));
  await seedProject("p", { tweaks: {} });
  let waiting = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  checkImpl = async requests => {
    waiting += 1;
    if (waiting === 2) release();
    await gate;
    return requests.map(({ settings }) => ({ ...settings }));
  };
  const first = run({ action: "default", revision: 1, post: "planning", settings: ds("one") });
  const second = run({ action: "default", revision: 1, post: "requirement", settings: ds("two") });
  const settled = await Promise.allSettled([first, second]);
  const fulfilled = settled.filter((result): result is PromiseFulfilledResult<ProjectRolesState> => result.status === "fulfilled");
  const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(rejected[0]!.reason).toMatchObject({ code: "project_roles_conflict", status: 409 });
  const final = await state();
  expect(final.revision).toBe(2);
  expect(final.history).toHaveLength(6);
  const changed = final.defaults!.posts.planning.engine === "deepseek" && final.defaults!.posts.planning.model === "one"
    ? final.defaults!.posts.planning : final.defaults!.posts.requirement;
  expect([ds("one"), ds("two")]).toContainEqual(changed);
  expect(final.defaults!.posts.planning.model === "one" ? final.defaults!.posts.requirement.model : final.defaults!.posts.planning.model).toBe("base");
  expect(applier.calls).toHaveLength(1);
});
