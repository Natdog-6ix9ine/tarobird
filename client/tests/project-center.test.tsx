import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";
import { projectBots, ProjectBotList } from "../src/teamwork/ProjectBots.js";
import { buildProjectTweaks, CreateProjectForm } from "../src/teamwork/ProjectCreateForm.js";
import { ProjectSettings, type ProjectSettingsProps } from "../src/teamwork/ProjectSettings.js";
import { ProjectDialog } from "../src/ProjectCenter.js";
import { projectActionError } from "../src/teamwork/project-errors.js";
import { HubHttpError } from "../src/http-error.js";
import type { Project } from "../../src/client-protocol/projects.js";
import {
  DEFAULT_PROJECT_APPROVAL, PROJECT_POSTS, type ProjectApproval, type ProjectPost, type ProjectRoleDefaults,
  type ProjectRolesProject, type ProjectRolesState,
} from "../../src/client-protocol/project-roles.js";
import type { ProjectRoleSettings } from "../../src/client-protocol/project-role-settings.js";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock("../src/workbench-library.js", () => ({ listWorkbenchLibrary: async () => ({ entries: [] }) }));
vi.mock("../src/CreationDialog.js", async () => {
  const { createElement } = await import("react");
  return { CreationDialog: (props: { title: string; children: unknown }) => createElement("div", { className: "prj-dialog" }, createElement("h2", null, props.title), props.children as never) };
});
vi.mock("../src/teamwork/RoleSettingsEditor.js", async () => {
  const { createElement } = await import("react");
  return {
    RoleSettingsEditor: (props: { value?: unknown; onChange: (value: unknown) => void; disabled?: boolean }) =>
      createElement("div", { "data-testid": "role-editor" },
        createElement("button", { type: "button", disabled: props.disabled, onClick: () => props.onChange({ engine: "claude", model: "sonnet", effort: "high" }) }, "role-apply"),
        createElement("button", { type: "button", disabled: props.disabled, onClick: () => props.onChange(props.value) }, "role-same"),
        createElement("button", { type: "button", disabled: props.disabled, onClick: () => props.onChange(undefined) }, "role-clear"),
      ),
  };
});
vi.mock("../src/teamwork/ApprovalEditor.js", async () => {
  const { createElement } = await import("react");
  return {
    ApprovalEditor: (props: { onChange: (value: unknown) => void; disabled?: boolean }) =>
      createElement("div", { "data-testid": "approval-editor" },
        createElement("button", { type: "button", disabled: props.disabled, onClick: () => props.onChange({ mode: "suggest", policy: "Ask me" }) }, "approval-apply"),
        createElement("button", { type: "button", disabled: props.disabled, onClick: () => props.onChange({ mode: "off", policy: "" }) }, "approval-off"),
      ),
  };
});
vi.mock("../src/teamwork/ProjectRolesSetup.js", async () => {
  const { createElement } = await import("react");
  return {
    ProjectRolesSetup: (props: { roles: { change: (command: unknown) => Promise<unknown> } }) =>
      createElement("div", { "data-testid": "roles-setup" },
        createElement("button", { type: "button", onClick: () => { void props.roles.change({ action: "setup", settings: { engine: "deepseek", model: "", effort: "" } }); } }, "setup-apply"),
      ),
  };
});

const noop = () => {};
const folder = "C:\\work\\lab";
let root: Root;
let container: HTMLElement;
let dom: ReturnType<typeof parseHTML>;

const defaultSettings: ProjectRoleSettings = { engine: "deepseek", model: "", effort: "" };
const roleSettings = (value: ProjectRoleSettings): ProjectRoleSettings => ({ ...value });
const makeDefaults = (settings: ProjectRoleSettings = defaultSettings): ProjectRoleDefaults => ({
  posts: Object.fromEntries(PROJECT_POSTS.map(post => [post, roleSettings(settings)])) as Record<ProjectPost, ProjectRoleSettings>,
  approval: { ...DEFAULT_PROJECT_APPROVAL },
});
const makePost = (post: ProjectPost, settings = defaultSettings, extra: Partial<ProjectRolesProject["posts"][ProjectPost]> = {}) => ({
  botId: `bot_${post}`, settings: roleSettings(settings), tweaked: false, waiting: false, ...extra,
});
const makeRolesProject = (overrides: Partial<ProjectRolesProject> = {}): ProjectRolesProject => ({
  id: "prj_lab", name: "Lab", archived: false,
  posts: {
    sa: makePost("sa"), planning: makePost("planning"), requirement: makePost("requirement"),
    executor: makePost("executor"), reviewer: makePost("reviewer"),
  },
  approval: { ...DEFAULT_PROJECT_APPROVAL }, approvalTweaked: false,
  ...overrides,
});
const makeRolesState = (overrides: Partial<ProjectRolesState> = {}): ProjectRolesState => ({
  revision: 1, defaults: makeDefaults(), projects: [makeRolesProject()], history: [], ...overrides,
});

const bot = (id: string, engine = "deepseek", online = 1): Bot => ({
  id, name: `Bot ${id}`, engine, model: engine === "kimi" ? "kimi-k2" : "deepseek-v4.1-flash", effort: "high", online,
}) as Bot;

const bots = [
  bot("bot_sa"), bot("bot_plan"), bot("bot_req"), bot("bot_exec"), bot("bot_create"), bot("bot_reviewer"),
  bot("bot_extra", "kimi", 1),
];

const projectBase = {
  id: "prj_lab", name: "Lab", engine: "deepseek", folders: [folder], botId: "bot_sa",
  conversationId: "conv_lab", memory: "C:\\work\\memory", pinned: false, archived: false, createdAt: 1,
};
const modernProject = {
  ...projectBase, tweaks: {}, framework: "source-v1",
  roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
  reviewerId: "bot_reviewer", approvalBotId: "bot_reviewer", approvalMode: "suggest",
  workers: [
    { id: "bot_reviewer", name: "审批员", approval: false },
    { id: "bot_extra", name: "交付评审", approval: false },
  ],
} as unknown as Project;
const legacyProject = {
  ...projectBase, executorId: "bot_exec", approvalBotId: "bot_reviewer", approvalMode: "suggest",
  workers: [
    { id: "bot_reviewer", name: "审批员", approval: false },
    { id: "bot_existing", name: "Existing", approval: false, shared: true },
  ],
} as unknown as Project;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
  dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  let id = 0;
  vi.stubGlobal("crypto", { randomUUID: () => `request_${++id}` });
  setLocale("zh");
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let index = 0; index < 8; index++) await act(async () => { await Promise.resolve(); });
};
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error("no element to click");
  await act(async () => { (element as HTMLElement).click(); });
};
const buttonWithText = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll("button")].find(button => button.textContent === text);
const byLabel = <T extends Element = HTMLElement>(label: string) => container.querySelector(`[aria-label="${label}"]`) as unknown as T;

async function setValue(element: Element, value: string) {
  await act(async () => {
    if (element.tagName === "SELECT") {
      const options = [...(element as HTMLSelectElement).options];
      for (const option of options) if (option.selected) option.selected = false;
      const target = options.find(option => option.value === value);
      if (!target) throw new Error(`no option ${value}`);
      target.selected = true;
    } else {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
      if (!descriptor?.set) throw new Error("no value setter");
      descriptor.set.call(element, value);
    }
    const propsKey = Object.keys(element).find(key => key.startsWith("__reactProps$"));
    const props = propsKey ? (element as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
    if (!props?.onChange) throw new Error("controlled control has no onChange");
    props.onChange({ target: element, currentTarget: element, preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
  });
}

type RequestRecord = { url: string; method: string; body: Record<string, any> | undefined };

function rolesBackend(initial: ProjectRolesState, options: {
  other?: (url: string, init: RequestInit | undefined, method: string, body: any) => unknown;
  conflictOnce?: boolean;
} = {}) {
  let state = structuredClone(initial);
  let conflictOnce = options.conflictOnce ?? false;
  const requests: RequestRecord[] = [];
  const http = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url === "/api/project-roles") {
      if (method === "GET") return structuredClone(state);
      if (method === "POST") {
        if (conflictOnce) {
          conflictOnce = false;
          state = { ...state, revision: state.revision + 1 };
          throw new HubHttpError(409, "project_roles_conflict");
        }
        if (body.revision !== state.revision) throw new HubHttpError(409, "project_roles_conflict");
        if (body.action === "setup") {
          state = {
            ...state, revision: state.revision + 1,
            defaults: { posts: Object.fromEntries(PROJECT_POSTS.map(post => [post, body.settings])) as Record<ProjectPost, ProjectRoleSettings>, approval: { ...DEFAULT_PROJECT_APPROVAL } },
          };
          return structuredClone(state);
        }
        const project = state.projects.find(item => item.id === body.projectId);
        if (!project) throw new Error("no project");
        if (body.action === "tweak") {
          const post = project.posts[body.post as ProjectPost];
          post.settings = body.settings ? { ...body.settings } : { ...state.defaults!.posts[body.post as ProjectPost] };
          post.tweaked = !!body.settings;
          post.waiting = !!body.settings;
        } else if (body.action === "tweak-approval") {
          project.approval = body.approval ? { ...body.approval } : { ...state.defaults!.approval };
          project.approvalTweaked = !!body.approval;
        } else {
          throw new Error(`unexpected role command ${body.action}`);
        }
        state = { ...state, revision: state.revision + 1 };
        return structuredClone(state);
      }
    }
    if (options.other) {
      const result = await options.other(url, init, method, body);
      if (result !== undefined) return result;
    }
    if (url === "/api/projects/prj_lab/bots" && method === "GET") return [];
    throw new Error(`unexpected ${method} ${url}`);
  });
  return { http, requests };
}

const connectionFor = (http: HubConnection["http"], online = true) => ({
  http, state: { status: online ? "online" : "offline", bots },
}) as unknown as HubConnection;

const settingsProps = (connection: HubConnection, project: Project, overrides: Partial<ProjectSettingsProps> = {}): ProjectSettingsProps => ({
  connection, live: true, project, bots, updateProject: noop, openBotSettings: noop, openBots: noop, createBot: noop, close: noop, ...overrides,
});

it("lists visible Bots in reading order and never lists the hidden creator", async () => {
  const configure = vi.fn();
  const sourceProject = {
    ...modernProject,
    workers: [
      { id: "bot_reviewer", name: "审批员", approval: false },
      { id: "bot_extra", name: "交付评审", approval: false, shared: true },
    ],
  } as unknown as Project;
  await act(async () => root.render(createElement(ProjectBotList, { project: sourceProject, bots, configure })));
  const rows = [...container.querySelectorAll(".prj-bot-row")];
  expect(rows.map(row => row.querySelector("strong")?.textContent)).toEqual([
    "SuperAgent", "规划", "需求", "通用执行", "审批员", "交付评审",
  ]);
  expect(rows.some(row => row.textContent?.includes("创建"))).toBe(false);
  expect(rows[0]?.querySelector(".prj-bot-model")?.textContent).toBe("deepseek · deepseek-v4.1-flash · high");
  await click(container.querySelector('[aria-label="设置 审批员"]'));
  expect(configure).toHaveBeenCalledWith("bot_reviewer");
  await click(container.querySelector('[aria-label="设置 交付评审"]'));
  expect(configure).toHaveBeenCalledWith("bot_extra");
  expect(projectBots(sourceProject, bots).map(entry => entry.role)).toEqual(["sa", "planning", "requirement", "executor", "reviewer", undefined]);
});

it("shows the Bots an old project without roles actually has", async () => {
  const legacy = {
    ...projectBase, executorId: "bot_exec", approvalBotId: "bot_reviewer",
    workers: [
      { id: "bot_reviewer", name: "审批员", approval: false },
      { id: "bot_existing", name: "Existing", approval: false, shared: true },
    ],
  } as unknown as Project;
  const oldBots = [bot("bot_sa"), bot("bot_exec"), bot("bot_reviewer"), bot("bot_existing", "codex", 0)];
  expect(projectBots(legacy, oldBots).map(entry => entry.role)).toEqual(["sa", "executor", "reviewer", undefined]);
  await act(async () => root.render(createElement(ProjectBotList, { project: legacy, bots: oldBots, configure: noop })));
  const rows = [...container.querySelectorAll(".prj-bot-row")];
  expect(rows.map(row => row.querySelector("strong")?.textContent)).toEqual(["SuperAgent", "通用执行", "审批员", "Existing"]);
  expect(rows[3]?.querySelector(".prj-bot-state")?.textContent).toBe("离线");
});

it("computes creation tweaks only for settings that differ from the defaults", () => {
  const defaults = makeDefaults();
  expect(buildProjectTweaks(defaults, {}, undefined)).toBeUndefined();
  expect(buildProjectTweaks(defaults, {
    planning: { engine: "claude", model: "sonnet", effort: "high" },
    executor: { ...defaults.posts.executor },
  }, { mode: "auto", policy: "  " })).toEqual({
    planning: { engine: "claude", model: "sonnet", effort: "high" },
  });
  expect(buildProjectTweaks(defaults, {}, { mode: "suggest", policy: "  Ask me  " })).toEqual({
    approval: { mode: "suggest", policy: "Ask me" },
  });
});

it("saves a post tweak, shows the waiting note, and restores the default", async () => {
  const backend = rolesBackend(makeRolesState());
  const connection = connectionFor(backend.http);
  await act(async () => root.render(createElement(ProjectSettings, settingsProps(connection, modernProject))));
  await flush();
  let row = container.querySelector('.prj-settings-row[data-post="sa"]')!;
  expect(row.querySelector(".prj-settings-tag")?.textContent).toBe("跟随默认");
  expect(row.textContent).toContain("deepseek · 引擎默认 · 引擎默认");
  await click(buttonWithText(row, "修改"));
  await click(buttonWithText(row, "role-apply"));
  await click(buttonWithText(row, "保存"));
  await flush();
  expect(backend.requests.find(request => request.method === "POST" && request.body?.action === "tweak")?.body).toEqual({
    revision: 1, action: "tweak", projectId: "prj_lab", post: "sa",
    settings: { engine: "claude", model: "sonnet", effort: "high" },
  });
  row = container.querySelector('.prj-settings-row[data-post="sa"]')!;
  expect(row.querySelector(".prj-settings-tag")?.textContent).toBe("微调");
  expect(row.textContent).toContain("等当前任务结束后生效");
  expect(row.textContent).toContain("claude · sonnet · high");
  await click(buttonWithText(row, "恢复默认"));
  await flush();
  const tweakPosts = backend.requests.filter(request => request.method === "POST" && request.body?.action === "tweak");
  expect(tweakPosts.at(-1)?.body).toMatchObject({ revision: 2, action: "tweak", projectId: "prj_lab", post: "sa", settings: null });
  row = container.querySelector('.prj-settings-row[data-post="sa"]')!;
  expect(row.querySelector(".prj-settings-tag")?.textContent).toBe("跟随默认");
  expect(row.textContent).not.toContain("等当前任务结束后生效");
});

it("saves an approval tweak and restores the approval default", async () => {
  const backend = rolesBackend(makeRolesState());
  const connection = connectionFor(backend.http);
  await act(async () => root.render(createElement(ProjectSettings, settingsProps(connection, modernProject))));
  await flush();
  const approvalRow = () => container.querySelector(".prj-settings-approval")!;
  expect(approvalRow().querySelector(".prj-settings-tag")?.textContent).toBe("跟随默认");
  expect(approvalRow().textContent).toContain("审批员决定");
  await click(buttonWithText(approvalRow(), "修改"));
  await click(buttonWithText(approvalRow(), "approval-apply"));
  await click(buttonWithText(approvalRow(), "保存"));
  await flush();
  expect(backend.requests.find(request => request.method === "POST" && request.body?.action === "tweak-approval")?.body).toEqual({
    revision: 1, action: "tweak-approval", projectId: "prj_lab", approval: { mode: "suggest", policy: "Ask me" },
  });
  expect(approvalRow().querySelector(".prj-settings-tag")?.textContent).toBe("微调");
  expect(approvalRow().textContent).toContain("审批员只给建议");
  expect(approvalRow().textContent).toContain("Ask me");
  await click(buttonWithText(approvalRow(), "恢复默认"));
  await flush();
  const approvalPosts = backend.requests.filter(request => request.method === "POST" && request.body?.action === "tweak-approval");
  expect(approvalPosts.at(-1)?.body).toMatchObject({ revision: 2, action: "tweak-approval", projectId: "prj_lab", approval: null });
  expect(approvalRow().querySelector(".prj-settings-tag")?.textContent).toBe("跟随默认");
});

it("refreshes on a settings conflict and keeps the editor open with the typed value", async () => {
  const backend = rolesBackend(makeRolesState(), { conflictOnce: true });
  const connection = connectionFor(backend.http);
  await act(async () => root.render(createElement(ProjectSettings, settingsProps(connection, modernProject))));
  await flush();
  const readsBefore = backend.requests.filter(request => request.url === "/api/project-roles" && request.method === "GET").length;
  await click(buttonWithText(container.querySelector('.prj-settings-row[data-post="sa"]')!, "修改"));
  await click(buttonWithText(container.querySelector('.prj-settings-row[data-post="sa"]')!, "role-apply"));
  await click(buttonWithText(container.querySelector('.prj-settings-row[data-post="sa"]')!, "保存"));
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(projectActionError(new HubHttpError(409, "project_roles_conflict")));
  expect(container.querySelector('[data-testid="role-editor"]')).not.toBeNull();
  expect(buttonWithText(container.querySelector('.prj-settings-row[data-post="sa"]')!, "保存")).not.toBeUndefined();
  const readsAfter = backend.requests.filter(request => request.url === "/api/project-roles" && request.method === "GET").length;
  expect(readsAfter).toBe(readsBefore + 1);
  await click(buttonWithText(container.querySelector('.prj-settings-row[data-post="sa"]')!, "保存"));
  await flush();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('.prj-settings-row[data-post="sa"] .prj-settings-tag')?.textContent).toBe("微调");
  expect(backend.requests.filter(request => request.method === "POST" && request.body?.action === "tweak").at(-1)?.body.revision).toBe(2);
});

it("keeps the older project page to its Bots and today's approval form, without defaults", async () => {
  const backend = rolesBackend(makeRolesState({ projects: [] }), {
    other: (url, _init, method) => {
      if (url === "/api/projects/prj_lab/bots" && method === "GET") return [];
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  const openBotSettings = vi.fn();
  const legacyBots = [bot("bot_sa"), bot("bot_exec"), bot("bot_reviewer"), bot("bot_existing", "codex", 0)];
  await act(async () => root.render(createElement(ProjectSettings, settingsProps(connection, legacyProject, { bots: legacyBots, openBotSettings }))));
  await flush();
  expect(container.querySelector('[aria-label="岗位"]')).toBeNull();
  expect(container.querySelector('[aria-label="加入的 Bot"]')).toBeNull();
  expect(container.textContent).not.toContain("修改所有工程的默认设置");
  expect(container.textContent).not.toContain("跟随默认");
  expect(container.querySelector('[aria-label="工程审批"]')).not.toBeNull();
  expect([...container.querySelectorAll(".prj-bot-row strong")].map(node => node.textContent)).toEqual(["SuperAgent", "通用执行", "审批员", "Existing"]);
  expect(container.querySelector('[aria-label="设置 审批员"]')).not.toBeNull();
  await click(container.querySelector('[aria-label="设置 Existing"]'));
  expect(openBotSettings).toHaveBeenCalledWith("bot_existing");
});

it("saves today's card policy from an older project", async () => {
  const legacyBots = [bot("bot_sa"), bot("bot_exec"), bot("bot_reviewer")];
  let project = { ...legacyProject, approvalMode: "auto" } as Project;
  const backend = rolesBackend(makeRolesState({ projects: [] }), {
    other: (url, _init, method, body) => {
      if (url === "/api/projects/prj_lab/bots" && method === "GET") return [];
      if (url === "/api/projects/prj_lab/bots" && method === "POST" && body.action === "reviewer") {
        return { ...project, approvalMode: body.mode, approvalPolicy: body.approvalPolicy };
      }
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  function Host() {
    const [current, setCurrent] = useState(project);
    return createElement(ProjectSettings, settingsProps(connection, current, {
      bots: legacyBots, updateProject: updated => { project = updated; setCurrent(updated); },
    }));
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  const panel = container.querySelector('[aria-label="工程审批"]')!;
  expect(panel).not.toBeNull();
  await setValue(byLabel("单次工具卡片策略"), "suggest");
  await click(buttonWithText(panel, "确认设置"));
  await flush();
  expect(backend.requests.filter(request => request.method === "POST").at(-1)?.body).toEqual({
    action: "reviewer", botId: "bot_reviewer", mode: "suggest",
  });
  expect(container.querySelector('[aria-label="工程审批"] [role="status"]')?.textContent).toContain("仅建议");
});

it("keeps an archived project readable but disables every change", async () => {
  const backend = rolesBackend(makeRolesState({
    projects: [makeRolesProject({ archived: true })],
  }));
  const connection = connectionFor(backend.http);
  const archivedProject = { ...modernProject, archived: true } as Project;
  await act(async () => root.render(createElement(ProjectSettings, settingsProps(connection, archivedProject))));
  await flush();
  expect(container.textContent).toContain("已归档，只读。");
  const buttons = [...container.querySelectorAll(".prj-settings button")];
  for (const button of buttons) {
    if (button.classList.contains("prj-settings-link")) continue;
    expect((button as HTMLButtonElement).disabled).toBe(true);
  }
  expect(container.querySelector('[data-testid="role-editor"]')).toBeNull();
  expect(container.textContent).toContain("文件夹");
});

it("keeps an offline project readable and disables saving with a reason", async () => {
  const backend = rolesBackend(makeRolesState());
  const connection = connectionFor(backend.http);
  await act(async () => root.render(createElement(ProjectSettings, settingsProps(connection, modernProject, { live: false }))));
  await flush();
  expect(container.textContent).toContain("当前未连接，连接恢复后才能修改。");
  expect(container.textContent).toContain("deepseek · 引擎默认 · 引擎默认");
  expect((buttonWithText(container.querySelector('.prj-settings-row[data-post="sa"]')!, "修改") as HTMLButtonElement).disabled).toBe(true);
  expect((container.querySelector('[aria-label="移出工程 交付评审"]') as HTMLButtonElement).disabled).toBe(true);
});

it("lists added Bots with settings and removal, and adds an owner's Bot", async () => {
  let project = modernProject;
  const backend = rolesBackend(makeRolesState(), {
    other: (url, _init, method, body) => {
      if (url !== "/api/projects/prj_lab/bots") return undefined;
      if (method === "GET") return [{ id: "bot_general", name: "通用助手" }];
      if (method === "POST" && body.action === "reuse") {
        return { ...project, workers: [...(project.workers ?? []), { id: body.botId, name: "通用助手", approval: false }] };
      }
      if (method === "POST" && body.action === "remove") {
        return { ...project, workers: (project.workers ?? []).filter(worker => worker.id !== body.botId) };
      }
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  const openBotSettings = vi.fn();
  const createBot = vi.fn();
  function Host() {
    const [current, setCurrent] = useState(modernProject);
    return createElement(ProjectSettings, settingsProps(connection, current, {
      openBotSettings, createBot,
      updateProject: updated => { project = updated; setCurrent(updated); },
    }));
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  const added = container.querySelector(".prj-settings-bot")!;
  expect(added.textContent).toContain("交付评审");
  expect(added.textContent).toContain("kimi · kimi-k2");
  expect(added.textContent).toContain("在线");
  await click(container.querySelector('[aria-label="设置 交付评审"]'));
  expect(openBotSettings).toHaveBeenCalledWith("bot_extra");
  await click(container.querySelector('[aria-label="移出工程 交付评审"]'));
  await flush();
  expect(backend.requests.filter(request => request.method === "POST").at(-1)?.body).toEqual({ action: "remove", botId: "bot_extra" });
  expect(container.querySelector(".prj-settings-bot strong")?.textContent).not.toBe("交付评审");
  expect(container.textContent).toContain("还没有添加 Bot。");
  const select = byLabel<HTMLSelectElement>("选择要添加的 Bot");
  await setValue(select, "bot_general");
  await click(buttonWithText(container.querySelector(".prj-settings-add-reuse")!, "添加"));
  await flush();
  expect(backend.requests.filter(request => request.method === "POST").at(-1)?.body).toEqual({ action: "reuse", botId: "bot_general", approval: false });
  expect(container.textContent).toContain("通用助手");
  await click(buttonWithText(container.querySelector(".prj-settings-add")!, "新建"));
  expect(createBot).toHaveBeenCalled();
});

it("creates with only the default settings when no tweaks were made", async () => {
  const created = {
    ...projectBase, tweaks: {}, framework: "source-v1",
    roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
    reviewerId: "bot_reviewer", approvalBotId: "bot_reviewer", approvalMode: "suggest", workers: [],
  };
  const projectBodies: Record<string, any>[] = [];
  const backend = rolesBackend(makeRolesState({ projects: [] }), {
    other: (url, _init, method, body) => {
      if (url.startsWith("/api/workspaces") && method === "GET") {
        return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
      }
      if (url === "/api/projects" && method === "POST") {
        projectBodies.push(body);
        return { ...created, name: body.name, folders: body.folders, tweaks: body.tweaks ?? {} };
      }
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  const opened = vi.fn();
  const updated = vi.fn();
  await act(async () => root.render(createElement(CreateProjectForm, {
    center: { connection, live: true, updateProject: updated, refresh: noop },
    open: opened, busy: false, perform: async operation => { await operation(); },
  })));
  await flush();
  const defaultsSection = container.querySelector('[aria-label="使用默认的 Bot 设置"]')!;
  expect(defaultsSection.textContent).toContain("使用默认的 Bot 设置");
  for (const title of ["SuperAgent", "规划", "需求", "通用执行", "审批员"]) expect(defaultsSection.textContent).toContain(title);
  expect(defaultsSection.textContent).not.toContain("创建");
  expect(container.querySelector("details.prj-create-tweaks")?.hasAttribute("open")).toBe(false);
  expect(container.textContent).toContain("为这个工程微调");
  expect(backend.requests.some(request => request.url.startsWith("/api/bots/catalog"))).toBe(false);
  await setValue(byLabel("工程名称"), "Lab");
  await setValue(byLabel("工作目录"), folder);
  await flush();
  await click(buttonWithText(container, "创建工程并打开对话"));
  await flush();
  expect(projectBodies).toHaveLength(1);
  expect(projectBodies[0]).toEqual({
    requestId: "request_1", name: "Lab", folders: [folder],
  });
  expect(opened).toHaveBeenCalledWith("conv_lab");
  expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id: "prj_lab" }));
});

it("sends only the posts that differ, plus an approval tweak", async () => {
  const created = {
    ...projectBase, tweaks: {}, framework: "source-v1",
    roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
    reviewerId: "bot_reviewer", approvalBotId: "bot_reviewer", approvalMode: "suggest", workers: [],
  };
  const projectBodies: Record<string, any>[] = [];
  const backend = rolesBackend(makeRolesState({ projects: [] }), {
    other: (url, _init, method, body) => {
      if (url.startsWith("/api/workspaces") && method === "GET") {
        return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
      }
      if (url === "/api/projects" && method === "POST") {
        projectBodies.push(body);
        return { ...created, name: body.name, folders: body.folders, tweaks: body.tweaks ?? {} };
      }
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  await act(async () => root.render(createElement(CreateProjectForm, {
    center: { connection, live: true, updateProject: noop, refresh: noop },
    open: noop, busy: false, perform: async operation => { await operation(); },
  })));
  await flush();
  const row = (post: string) => container.querySelector(`.prj-create-tweak-row[data-post="${post}"]`)!;
  await click(buttonWithText(row("planning"), "微调"));
  await click(buttonWithText(row("planning"), "role-apply"));
  await click(buttonWithText(row("executor"), "微调"));
  await click(buttonWithText(row("executor"), "role-same"));
  const approvalRow = () => container.querySelector('.prj-create-tweak-row[data-target="approval"]')!;
  await click(buttonWithText(approvalRow(), "微调"));
  await click(buttonWithText(approvalRow(), "approval-apply"));
  await setValue(byLabel("工程名称"), "Lab");
  await setValue(byLabel("工作目录"), folder);
  await flush();
  await click(buttonWithText(container, "创建工程并打开对话"));
  await flush();
  expect(projectBodies).toHaveLength(1);
  expect(projectBodies[0]).toEqual({
    requestId: "request_1", name: "Lab", folders: [folder],
    tweaks: {
      planning: { engine: "claude", model: "sonnet", effort: "high" },
      approval: { mode: "suggest", policy: "Ask me" },
    },
  });
});

it("shows ProjectRolesSetup first when there are no defaults and keeps what was typed", async () => {
  const backend = rolesBackend(makeRolesState({ defaults: null, projects: [] }), {
    other: (url, _init, method, body) => {
      if (url.startsWith("/api/workspaces") && method === "GET") {
        return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
      }
      if (url === "/api/projects" && method === "POST") {
        return {
          ...projectBase, name: body.name, folders: body.folders, tweaks: {}, framework: "source-v1",
          roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
          reviewerId: "bot_reviewer", approvalBotId: "bot_reviewer", approvalMode: "suggest", workers: [],
        };
      }
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  await act(async () => root.render(createElement(CreateProjectForm, {
    center: { connection, live: true, updateProject: noop, refresh: noop },
    open: noop, busy: false, perform: async operation => { await operation(); },
  })));
  await flush();
  expect(container.querySelector('[data-testid="roles-setup"]')).not.toBeNull();
  await setValue(byLabel("工程名称"), "Keep Me");
  await setValue(byLabel("工作目录"), folder);
  await flush();
  expect(byLabel<HTMLInputElement>("工程名称").value).toBe("Keep Me");
  await click(buttonWithText(container.querySelector('[data-testid="roles-setup"]')!, "setup-apply"));
  await flush();
  expect(container.querySelector('[data-testid="roles-setup"]')).toBeNull();
  expect(container.querySelector('[aria-label="使用默认的 Bot 设置"]')).not.toBeNull();
  expect(byLabel<HTMLInputElement>("工程名称").value).toBe("Keep Me");
  expect(container.textContent).toContain(folder);
});

it("keeps the creating progress line with seconds, keeps input on failure, and retries with the same requestId", async () => {
  const created = {
    ...projectBase, tweaks: {}, framework: "source-v1",
    roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
    reviewerId: "bot_reviewer", approvalBotId: "bot_reviewer", approvalMode: "suggest", workers: [],
  };
  const projectBodies: Record<string, any>[] = [];
  let rejectFirst!: (reason: unknown) => void;
  const first = new Promise((_resolve, reject) => { rejectFirst = reject; });
  let calls = 0;
  const backend = rolesBackend(makeRolesState({ projects: [] }), {
    other: (url, _init, method, body) => {
      if (url.startsWith("/api/workspaces") && method === "GET") {
        return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
      }
      if (url === "/api/projects" && method === "POST") {
        projectBodies.push(body);
        calls += 1;
        if (calls === 1) return first;
        return { ...created, name: body.name, folders: body.folders, tweaks: body.tweaks ?? {} };
      }
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  const opened = vi.fn();
  function Host() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    return createElement("div", null,
      createElement(CreateProjectForm, {
        center: { connection, live: true, updateProject: noop, refresh: noop },
        open: opened, busy,
        perform: async (operation: () => Promise<void>) => {
          setBusy(true); setError("");
          try { await operation(); } catch (reason) { setError(projectActionError(reason)); }
          finally { setBusy(false); }
        },
      }),
      error && createElement("p", { role: "alert" }, error),
    );
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  await setValue(byLabel("工程名称"), "Retry Lab");
  await setValue(byLabel("工作目录"), folder);
  await flush();
  const submit = () => buttonWithText(container, "创建工程并打开对话") ?? buttonWithText(container, "正在创建…") as HTMLButtonElement;
  await act(async () => { submit()?.click(); await Promise.resolve(); });
  await flush();
  expect(projectBodies).toHaveLength(1);
  expect((submit() as HTMLButtonElement).disabled).toBe(true);
  expect(submit()?.textContent).toBe("正在创建…");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("正在创建… 已用 0 秒");
  expect(container.textContent).not.toContain("Bot…");
  await act(async () => { await vi.advanceTimersByTimeAsync(3250); });
  expect(container.querySelector('[role="status"]')?.textContent).toBe("正在创建… 已用 3 秒");
  await act(async () => { rejectFirst(new HubHttpError(409, "project_role_engine_unsupported")); await Promise.resolve(); });
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(projectActionError(new HubHttpError(409, "project_role_engine_unsupported")));
  expect(byLabel<HTMLInputElement>("工程名称").value).toBe("Retry Lab");
  expect(container.textContent).toContain(folder);
  await act(async () => { submit()?.click(); await Promise.resolve(); });
  await flush();
  expect(projectBodies).toHaveLength(2);
  expect(projectBodies[1]!.requestId).toBe(projectBodies[0]!.requestId);
  expect(opened).toHaveBeenCalledWith("conv_lab");
});

it("shows ProjectSettings on the detail page and opens the Bots page from the defaults link", async () => {
  const backend = rolesBackend(makeRolesState());
  const connection = connectionFor(backend.http);
  const openBots = vi.fn();
  const setPage = vi.fn();
  const center = {
    page: "detail", setPage, current: modernProject, items: [modernProject], live: true, loaded: true, failed: false,
    connection, updateProject: noop, refresh: noop,
  } as unknown as Parameters<typeof ProjectDialog>[0]["center"];
  await act(async () => root.render(createElement(ProjectDialog, {
    center, open: noop, general: noop, configure: noop, openBots,
  })));
  await flush();
  expect(container.querySelector('[aria-label="岗位"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Bot 管理"]')).toBeNull();
  await click(buttonWithText(container, "修改所有工程的默认设置"));
  expect(openBots).toHaveBeenCalledTimes(1);
  expect(setPage).toHaveBeenCalledWith(undefined);
});

it("shows the creation form on the create page and chooses a project before adding a worker Bot", async () => {
  const backend = rolesBackend(makeRolesState({ projects: [] }), {
    other: (url, _init, method) => {
      if (url.startsWith("/api/workspaces") && method === "GET") return { items: [] };
      return undefined;
    },
  });
  const connection = connectionFor(backend.http);
  let page: "detail" | "create" | "worker" | undefined = "create";
  const setPage = vi.fn(value => { page = value; });
  const center = {
    page: "create", setPage, current: undefined, items: [modernProject], live: true, loaded: true, failed: false,
    connection, updateProject: noop, refresh: noop,
  } as unknown as Parameters<typeof ProjectDialog>[0]["center"];
  await act(async () => root.render(createElement(ProjectDialog, {
    center, open: noop, general: noop, configure: noop, openBots: noop,
  })));
  await flush();
  expect(container.querySelector('[aria-label="使用默认的 Bot 设置"]')).not.toBeNull();

  const workerCenter = { ...center, page: "worker", current: undefined, setPage } as unknown as typeof center;
  await act(async () => root.render(createElement(ProjectDialog, {
    center: workerCenter, open: noop, general: noop, configure: noop, openBots: noop,
  })));
  await flush();
  const chooser = byLabel<HTMLSelectElement>("所属工程");
  expect(chooser).not.toBeNull();
  expect(byLabel("Bot 名称")).toBeNull();
  await setValue(chooser, "prj_lab");
  await flush();
  expect(byLabel("Bot 名称")).not.toBeNull();
  expect(container.textContent).toContain(folder);
});

it("uses specific Chinese messages for project action failures", () => {
  expect(projectActionError(new HubHttpError(409, "project_role_engine_unsupported"))).toContain("Bot 角色");
  expect(projectActionError(new HubHttpError(409, "bot_engine_unavailable"))).toContain("引擎当前不可用");
  expect(projectActionError(new HubHttpError(400, "model_unavailable"))).toContain("模型不可用");
  expect(projectActionError(new HubHttpError(503, "model_catalog_unavailable"))).toContain("模型列表");
  expect(projectActionError(new HubHttpError(409, "project_roles_conflict"))).toContain("别处改过");
  expect(projectActionError(new Error("network"))).toBe("操作未确认。请检查连接，再重试原操作。");
});
