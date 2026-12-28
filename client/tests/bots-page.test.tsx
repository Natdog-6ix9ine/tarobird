import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectRoleSettings } from "../../src/client-protocol/project-role-settings.js";
import {
  PROJECT_POSTS, type ProjectApproval, type ProjectPost, type ProjectRolesProject, type ProjectRolesState,
} from "../../src/client-protocol/project-roles.js";
import type { AssistantState } from "../../src/client-protocol/assistant.js";
import type { Project } from "../../src/client-protocol/projects.js";
import type { Bot, HubConnection } from "../src/connection.js";
import { HubHttpError } from "../src/http-error.js";
import { setLocale } from "../src/i18n.js";
import { BotsPage, type BotsPageHost } from "../src/teamwork/BotsPage.js";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock("../src/teamwork/RoleSettingsEditor.js", () => ({
  RoleSettingsEditor: (props: {
    value?: { engine: string; model: string; effort: string };
    onChange: (value: { engine: string; model: string; effort: string } | undefined) => void;
    disabled?: boolean;
  }) => createElement("div", { "data-testid": "role-editor", "data-disabled": String(!!props.disabled) },
    createElement("output", { "data-testid": "role-value" }, props.value ? `${props.value.engine}/${props.value.model}/${props.value.effort}` : "invalid"),
    createElement("button", { type: "button", "data-testid": "role-set", disabled: !!props.disabled,
      onClick: () => props.onChange({ engine: "claude", model: "sonnet", effort: "high" }) }, "set-role")),
}));
vi.mock("../src/teamwork/ApprovalEditor.js", () => ({
  ApprovalEditor: (props: {
    value: { mode: string; policy: string };
    onChange: (value: { mode: string; policy: string }) => void;
    disabled?: boolean;
  }) => createElement("div", { "data-testid": "approval-editor", "data-disabled": String(!!props.disabled) },
    createElement("output", { "data-testid": "approval-value" }, `${props.value.mode}/${props.value.policy}`),
    createElement("button", { type: "button", "data-testid": "approval-set", disabled: !!props.disabled,
      onClick: () => props.onChange({ mode: "off", policy: "custom rule" }) }, "set-approval")),
}));
vi.mock("../src/teamwork/ProjectRolesSetup.js", () => ({
  ProjectRolesSetup: () => createElement("div", { "data-testid": "roles-setup" }, "setup"),
}));

let root: Root;
let container: HTMLElement;
let dom: ReturnType<typeof parseHTML>;

beforeEach(() => {
  dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  setLocale("zh");
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let index = 0; index < 10; index++) await act(async () => { await Promise.resolve(); });
};

async function setSelect(element: Element, value: string) {
  await act(async () => {
    const options = [...(element as HTMLSelectElement).options];
    for (const option of options) if (option.selected) option.selected = false;
    const target = options.find(option => option.value === value);
    if (!target) throw new Error(`no option ${value}`);
    target.selected = true;
    const propsKey = Object.keys(element).find(key => key.startsWith("__reactProps$"));
    const props = propsKey ? (element as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
    if (!props?.onChange) throw new Error("select has no onChange");
    props.onChange({ target: element, currentTarget: element, preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
  });
}

const settings = (engine = "deepseek", model = "flash", effort = "high") =>
  ({ engine, model, effort }) as ProjectRoleSettings;
const approval = (mode: ProjectApproval["mode"] = "auto", policy = ""): ProjectApproval => ({ mode, policy });

function makeDefaults() {
  return {
    posts: {
      sa: settings(), planning: settings(), requirement: settings(), executor: settings(),
      reviewer: settings("claude", "sonnet", "medium"),
    },
    approval: approval(),
  };
}

function roleProject(id: string, name: string, options: {
  archived?: boolean;
  tweaks?: Partial<Record<ProjectPost, ProjectRoleSettings>>;
  waiting?: ProjectPost[];
  approvalTweaked?: boolean;
} = {}): ProjectRolesProject {
  const defaults = makeDefaults();
  const posts = Object.fromEntries(PROJECT_POSTS.map(post => [post, {
    botId: `${id}_${post}`,
    settings: options.tweaks?.[post] ?? defaults.posts[post],
    tweaked: !!options.tweaks?.[post],
    waiting: !!options.waiting?.includes(post),
  }]));
  return {
    id, name, archived: !!options.archived,
    posts: posts as ProjectRolesProject["posts"],
    approval: approval(), approvalTweaked: !!options.approvalTweaked,
  };
}

function directoryProject(id: string, name: string, options: { archived?: boolean; shared?: string[] } = {}): Project {
  return {
    id, name, engine: "deepseek", folders: ["C:\\work\\lab"], botId: `${id}_sa`,
    conversationId: `${id}_conv`, memory: "C:\\work\\memory", pinned: false, archived: !!options.archived, createdAt: 1,
    roles: { planning: `${id}_planning`, requirement: `${id}_requirement`, executor: `${id}_executor`, creator: `${id}_creator` },
    reviewerId: `${id}_reviewer`,
    workers: [
      { id: `${id}_reviewer`, name: "审批员", approval: false },
      ...(options.shared ?? []).map(botId => ({ id: botId, name: botId, approval: false, shared: true as const })),
    ],
  } as unknown as Project;
}

function bot(id: string, options: { name?: string; online?: boolean; engine?: string; model?: string; role?: string } = {}): Bot {
  return {
    id, name: options.name ?? id, engine: options.engine ?? "deepseek", model: options.model ?? "flash",
    effort: "high", online: options.online === false ? 0 : 1,
    ...(options.role ? { role: options.role } : {}),
  } as Bot;
}

type RolesHandler = (command: Record<string, unknown>, state: ProjectRolesState) => ProjectRolesState | Promise<ProjectRolesState>;

function applyCommand(state: ProjectRolesState, command: Record<string, unknown>): ProjectRolesState {
  const at = 1_800_000_000_000 + state.revision * 1000;
  const id = `chg_${state.revision + 1}`;
  if (command.action === "default") {
    const post = command.post as ProjectPost;
    const after = command.settings as ProjectRoleSettings;
    const before = state.defaults!.posts[post];
    const projects = state.projects.map(project => {
      if (project.archived || project.posts[post].tweaked) return project;
      return {
        ...project,
        posts: {
          ...project.posts,
          [post]: { ...project.posts[post], settings: after, waiting: true },
        },
      };
    });
    return {
      ...state, revision: state.revision + 1, projects,
      defaults: { ...state.defaults!, posts: { ...state.defaults!.posts, [post]: after } },
      history: [{ id, at, target: post, before, after }, ...state.history],
    };
  }
  if (command.action === "default-approval") {
    const after = command.approval as ProjectApproval;
    const before = state.defaults!.approval;
    return {
      ...state, revision: state.revision + 1,
      defaults: { ...state.defaults!, approval: after },
      history: [{ id, at, target: "approval", before, after }, ...state.history],
    };
  }
  if (command.action === "revert") {
    const target = state.history.find(change => change.id === command.changeId)!;
    const defaults = state.defaults!;
    const nextDefaults = target.target === "approval"
      ? { ...defaults, approval: target.before as ProjectApproval }
      : { ...defaults, posts: { ...defaults.posts, [target.target]: target.before as ProjectRoleSettings } };
    return {
      ...state, revision: state.revision + 1, defaults: nextDefaults,
      history: [{ id, at, target: target.target, before: target.after, after: target.before, revertOf: target.id }, ...state.history],
    };
  }
  throw new Error(`unexpected command ${String(command.action)}`);
}

function makeHub(options: {
  online?: boolean;
  bots?: Bot[];
  projects?: Project[];
  projectsEnabled?: boolean;
  roles?: ProjectRolesState;
  assistant?: AssistantState;
  onCommand?: RolesHandler;
} = {}) {
  let roles = options.roles;
  let assistant: AssistantState = options.assistant ?? { botId: null, conversationId: null, settings: null, waiting: false };
  const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  const http = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (url === "/api/projects") return { items: options.projects ?? [] };
    if (url === "/api/assistant") {
      if (method === "GET") return assistant;
      const command = JSON.parse(init!.body!) as Record<string, unknown>;
      calls.push({ url, method, body: command });
      return assistant = { ...assistant, settings: command.settings as ProjectRoleSettings, waiting: true };
    }
    if (url === "/api/project-roles" && method === "GET") {
      if (!roles) throw new Error("no roles state");
      return roles;
    }
    if (url === "/api/project-roles" && method === "POST") {
      const command = JSON.parse(init!.body!) as Record<string, unknown>;
      calls.push({ url, method, body: command });
      if (options.onCommand) roles = await options.onCommand(command, roles!);
      else roles = applyCommand(roles!, command);
      return roles;
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  const state = {
    status: options.online === false ? "offline" : "online",
    user: { id: "owner", role: "owner" },
  };
  const connection = { state, http } as unknown as HubConnection;
  const host: BotsPageHost = {
    id: "hostA", name: "Host A", online: options.online !== false, connection,
    bots: options.bots ?? [], projects: options.projectsEnabled !== false,
  };
  return { host, connection, calls, http };
}

const render = async (hosts: BotsPageHost[], actions: Partial<{
  openBotSettings: (hostId: string, botId: string) => void;
  openProjectSettings: (hostId: string, projectId: string) => void;
  createBot: (hostId: string) => void;
  openAssistant: (hostId: string) => void;
  close: () => void;
}> = {}) => {
  const props = {
    hosts,
    openBotSettings: actions.openBotSettings ?? vi.fn(),
    openProjectSettings: actions.openProjectSettings ?? vi.fn(),
    createBot: actions.createBot ?? vi.fn(),
    openAssistant: actions.openAssistant ?? vi.fn(),
    close: actions.close ?? vi.fn(),
  };
  await act(async () => root.render(createElement(BotsPage, props)));
  await flush();
  return props;
};

const buttonByText = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll("button")].find(button => button.textContent === text) as HTMLButtonElement | undefined;

it("lists the assistant once, above the posts, and changes only its engine and model", async () => {
  const hub = makeHub({
    bots: [bot("bot_assistant", { name: "助理" }), bot("bot_solo", { name: "Solo" })],
    roles: { revision: 1, defaults: makeDefaults(), projects: [], history: [] },
    assistant: { botId: "bot_assistant", conversationId: "chat", settings: settings(), waiting: false },
  });
  const { openAssistant } = await render([hub.host]);
  expect(container.querySelector(".bots-page-totals")?.textContent).toBe("1 台设备 · 7 个 Bot · 2 在线");
  expect([...container.querySelectorAll(".bots-personal-name")].map(node => node.textContent)).toEqual(["Solo"]);
  expect([...container.querySelectorAll(".bots-group")][0]?.getAttribute("aria-label")).toBe("助理");
  const group = container.querySelector(".bots-assistant")!;
  await act(async () => buttonByText(group, "打开对话")!.click());
  expect(openAssistant).toHaveBeenCalledWith("hostA");

  await act(async () => (group.querySelector(".bots-post-toggle") as HTMLButtonElement).click());
  expect(buttonByText(group, "保存")!.hasAttribute("disabled")).toBe(true);
  await act(async () => (group.querySelector('[data-testid="role-set"]') as HTMLButtonElement).click());
  await act(async () => buttonByText(group, "保存")!.click());
  await flush();
  expect(hub.calls).toEqual([{ url: "/api/assistant", method: "POST", body: { action: "settings", settings: settings("claude", "sonnet", "high") } }]);
  expect(group.querySelector(".bots-post-panel")).toBeNull();
  expect(group.textContent).toContain("等当前任务结束后生效");
});

it("shows totals, device filter, posts once and hides background Bots", async () => {
  const directory = directoryProject("prj_lab", "Lab", { shared: ["bot_helper"] });
  const roles: ProjectRolesState = {
    revision: 1, defaults: makeDefaults(),
    projects: [
      roleProject("prj_lab", "Lab", { tweaks: { planning: settings("claude", "sonnet", "high") } }),
      roleProject("prj_old", "Old", { archived: true, tweaks: { planning: settings("claude", "opus", "high") } }),
    ],
    history: [],
  };
  const onlineBots = [
    bot("prj_lab_sa"), bot("prj_lab_planning"), bot("prj_lab_requirement"), bot("prj_lab_executor"),
    bot("prj_lab_creator"), bot("prj_lab_reviewer"),
    bot("bot_helper", { name: "Helper" }), bot("bot_solo", { name: "Solo" }),
  ];
  const hubA = makeHub({ bots: onlineBots, projects: [directory], roles });
  const hubB = makeHub({ online: false, bots: [bot("bot_old", { name: "Old" })] });
  const hostB: BotsPageHost = {
    id: "hostB", name: "Host B", online: false, connection: hubB.connection,
    bots: [bot("bot_old", { name: "Old" })], projects: true,
  };
  await render([hubA.host, hostB]);

  expect(container.querySelector(".bots-page-totals")?.textContent).toBe("2 台设备 · 13 个 Bot · 7 在线");
  const select = container.querySelector('select[aria-label="设备"]') as HTMLSelectElement;
  expect([...select.options].map(option => option.textContent)).toEqual([
    "全部设备（13 个 Bot）", "Host A（7 个 Bot）", "Host B（6 个 Bot）",
  ]);

  expect(container.querySelectorAll(".bots-post").length).toBe(5);
  expect([...container.querySelectorAll(".bots-post-name")].map(node => node.textContent)).toEqual([
    "SuperAgent", "规划", "需求", "通用执行", "审批员",
  ]);
  const planningRow = container.querySelector('.bots-post[data-post="planning"]')!;
  expect(planningRow.querySelector(".bots-post-counts")?.textContent).toBe("1 个工程使用 · 1 个有微调");
  const saRow = container.querySelector('.bots-post[data-post="sa"]')!;
  expect(saRow.querySelector(".bots-post-counts")?.textContent).toBe("1 个工程使用 · 0 个有微调");

  const personalNames = [...container.querySelectorAll(".bots-personal-name")].map(node => node.textContent);
  expect(personalNames).toEqual(["Helper", "Solo", "Old"]);
  const rows = [...container.querySelectorAll(".bots-personal-row")];
  expect(rows[0]?.textContent).toContain("工程：Lab");
  expect(rows[1]?.textContent).toContain("未加入工程");
  expect(rows[2]?.textContent).toContain("离线");

  const devices = [...container.querySelectorAll(".bots-device")];
  expect(devices[0]?.hasAttribute("hidden")).toBe(false);
  await setSelect(select, "hostB");
  expect(devices[0]?.hasAttribute("hidden")).toBe(true);
  expect(devices[1]?.hasAttribute("hidden")).toBe(false);
  await setSelect(select, "all");
  expect(devices[0]?.hasAttribute("hidden")).toBe(false);
  expect(devices[1]?.hasAttribute("hidden")).toBe(false);
});

it("opens a post, saves a default and shows the waiting projects", async () => {
  const roles: ProjectRolesState = {
    revision: 1, defaults: makeDefaults(),
    projects: [roleProject("prj_lab", "Lab")],
    history: [],
  };
  const hub = makeHub({
    bots: [bot("prj_lab_sa"), bot("prj_lab_planning"), bot("prj_lab_requirement"), bot("prj_lab_executor"), bot("prj_lab_reviewer"), bot("prj_lab_creator")],
    projects: [directoryProject("prj_lab", "Lab")], roles,
  });
  const openProjectSettings = vi.fn();
  await render([hub.host], { openProjectSettings });
  expect(container.querySelector('select[aria-label="设备"]')).toBeNull();
  expect(container.querySelector(".bots-host-header")).toBeNull();

  const saRow = container.querySelector('.bots-post[data-post="sa"]') as HTMLElement;
  await act(async () => { (saRow.querySelector(".bots-post-toggle") as HTMLButtonElement).click(); });
  expect(container.querySelector('[data-testid="role-value"]')?.textContent).toBe("deepseek/flash/high");
  expect(container.textContent).toContain("会用于 1 个没有微调的工程，正在进行的任务不受影响。");
  expect(container.querySelector('[data-testid="approval-editor"]')).toBeNull();
  expect(container.querySelector(".bots-project-row")?.textContent).toContain("Lab");
  expect(container.querySelector(".bots-project-setting")?.textContent).toBe("跟随默认");
  await act(async () => { (container.querySelector(".bots-project-open") as HTMLButtonElement).click(); });
  expect(openProjectSettings).toHaveBeenCalledWith("hostA", "prj_lab");

  await act(async () => { (container.querySelector('[data-testid="role-set"]') as HTMLButtonElement).click(); });
  expect(container.querySelector('[data-testid="role-value"]')?.textContent).toBe("claude/sonnet/high");
  const save = buttonByText(container.querySelector(".bots-post-actions")!, "保存")!;
  await act(async () => { save.click(); await Promise.resolve(); });
  await flush();
  expect(hub.calls.at(-1)?.body).toEqual({
    action: "default", post: "sa", settings: { engine: "claude", model: "sonnet", effort: "high" }, revision: 1,
  });
  expect(saRow.querySelector(".bots-post-summary")?.textContent).toBe("Claude Code · sonnet · high");
  expect(saRow.querySelector(".bots-post-notice")?.textContent).toContain("已保存：Claude Code · sonnet · high");
  expect(saRow.querySelector(".bots-post-notice")?.textContent).toContain("1 个工程等当前任务结束后生效：Lab");
  expect(saRow.querySelector(".bots-post-panel")).toBeNull();

  await act(async () => { (saRow.querySelector(".bots-post-toggle") as HTMLButtonElement).click(); });
  expect(saRow.querySelector(".bots-project-waiting")?.textContent).toBe("等当前任务结束后生效");

  const reviewerRow = container.querySelector('.bots-post[data-post="reviewer"]') as HTMLElement;
  await act(async () => { (reviewerRow.querySelector(".bots-post-toggle") as HTMLButtonElement).click(); });
  expect(container.querySelector('[data-testid="approval-value"]')?.textContent).toBe("auto/");
  await act(async () => { (container.querySelector('[data-testid="approval-set"]') as HTMLButtonElement).click(); });
  await act(async () => { buttonByText(reviewerRow.querySelector(".bots-post-actions")!, "保存")!.click(); await Promise.resolve(); });
  await flush();
  expect(hub.calls.at(-1)?.body).toEqual({
    action: "default-approval", approval: { mode: "off", policy: "custom rule" }, revision: 2,
  });
  expect(reviewerRow.querySelector(".bots-post-notice")?.textContent).toContain("已保存：全部由我决定 · custom rule");
});

it("keeps the input on a conflict and saves again with the new revision", async () => {
  let conflict = true;
  let current: ProjectRolesState = {
    revision: 1, defaults: makeDefaults(),
    projects: [roleProject("prj_lab", "Lab")], history: [],
  };
  const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  const http = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (url === "/api/projects") return { items: [directoryProject("prj_lab", "Lab")] };
    if (url === "/api/project-roles" && method === "GET") return current;
    if (url === "/api/project-roles" && method === "POST") {
      const command = JSON.parse(init!.body!) as Record<string, unknown>;
      calls.push({ url, method, body: command });
      if (conflict) {
        conflict = false;
        current = {
          ...current, revision: 2,
          defaults: { ...current.defaults!, posts: { ...current.defaults!.posts, sa: settings("deepseek", "pro", "medium") } },
        };
        throw new HubHttpError(409, "project_roles_conflict");
      }
      current = applyCommand(current, command);
      return current;
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  const connection = {
    state: { status: "online", user: { id: "owner", role: "owner" } },
    http,
  } as unknown as HubConnection;
  const host: BotsPageHost = {
    id: "hostA", name: "Host A", online: true, connection,
    bots: [bot("prj_lab_sa")], projects: true,
  };
  await render([host]);
  const saRow = container.querySelector('.bots-post[data-post="sa"]') as HTMLElement;
  await act(async () => { (saRow.querySelector(".bots-post-toggle") as HTMLButtonElement).click(); });
  await act(async () => { (container.querySelector('[data-testid="role-set"]') as HTMLButtonElement).click(); });
  await act(async () => { buttonByText(container.querySelector(".bots-post-actions")!, "保存")!.click(); await Promise.resolve(); });
  await flush();

  expect(container.querySelector('[data-testid="role-value"]')?.textContent).toBe("claude/sonnet/high");
  expect(saRow.querySelector('[role="alert"]')?.textContent).toBe("设置刚刚在别处改过，已读取最新内容，请再确认一次。");
  expect(saRow.querySelector(".bots-post-panel")).toBeTruthy();
  expect(saRow.querySelector(".bots-post-summary")?.textContent).toBe("DeepSeek · pro · medium");
  expect(calls[0]?.body).toMatchObject({ action: "default", post: "sa", revision: 1 });
  const reads = http.mock.calls.filter(call => call[0] === "/api/project-roles" && (call[1]?.method ?? "GET") === "GET");
  expect(reads.length).toBeGreaterThanOrEqual(2);

  await act(async () => { buttonByText(container.querySelector(".bots-post-actions")!, "保存")!.click(); await Promise.resolve(); });
  await flush();
  expect(calls[1]?.body).toEqual({
    action: "default", post: "sa", settings: { engine: "claude", model: "sonnet", effort: "high" }, revision: 2,
  });
  expect(saRow.querySelector('[role="alert"]')).toBeNull();
  expect(saRow.querySelector(".bots-post-summary")?.textContent).toBe("Claude Code · sonnet · high");
});

it("shows history newest first and asks once before taking a change back", async () => {
  const history = [
    { id: "c3", at: 3000, target: "executor" as const, before: settings(), after: settings("claude", "sonnet", "high") },
    { id: "c2", at: 2000, target: "sa" as const, before: settings(), after: settings("deepseek", "pro", "high"), revertOf: "c1" },
    { id: "c1", at: 1000, target: "sa" as const, project: { id: "prj_lab", name: "Lab" }, before: null, after: settings("deepseek", "pro", "high") },
  ];
  const hub = makeHub({
    bots: [bot("prj_lab_sa")], projects: [directoryProject("prj_lab", "Lab")],
    roles: { revision: 1, defaults: makeDefaults(), projects: [roleProject("prj_lab", "Lab")], history },
  });
  await render([hub.host]);
  const details = container.querySelector(".bots-history") as HTMLDetailsElement;
  expect(details.hasAttribute("open")).toBe(false);
  const rows = [...container.querySelectorAll(".bots-history-row")];
  expect(rows.length).toBe(3);
  expect(rows[0]?.textContent).toContain("默认");
  expect(rows[0]?.textContent).toContain("通用执行");
  expect(rows[0]?.textContent).toContain("DeepSeek · flash · high → Claude Code · sonnet · high");
  expect(rows[1]?.textContent).toContain("撤回");
  expect(rows[2]?.textContent).toContain("Lab");
  expect(rows[2]?.textContent).toContain("跟随默认 → DeepSeek · pro · high");
  expect(rows[2]?.textContent).toContain("已撤回");
  expect(buttonByText(rows[0]!, "撤回")).toBeTruthy();
  expect(buttonByText(rows[1]!, "撤回")).toBeTruthy();
  expect(buttonByText(rows[2]!, "撤回")).toBeUndefined();

  await act(async () => { buttonByText(rows[0]!, "撤回")!.click(); });
  expect(rows[0]?.textContent).toContain("要撤回这次修改吗？");
  expect(hub.calls.length).toBe(0);
  await act(async () => { buttonByText(rows[0]!, "确认")!.click(); await Promise.resolve(); });
  await flush();
  expect(hub.calls[0]?.body).toEqual({ action: "revert", changeId: "c3", revision: 1 });
  const after = [...container.querySelectorAll(".bots-history-row")];
  expect(after.length).toBe(4);
  expect(after[1]?.textContent).toContain("已撤回");
  expect(after[1]?.textContent).not.toContain("要撤回这次修改吗？");
  expect(after[0]?.textContent).toContain("撤回");
});

it("shows the setup when the device has no defaults", async () => {
  const hub = makeHub({
    bots: [bot("bot_solo", { name: "Solo" })],
    roles: { revision: 0, defaults: null, projects: [], history: [] },
  });
  await render([hub.host]);
  expect(container.querySelector('[data-testid="roles-setup"]')).toBeTruthy();
  expect(container.querySelectorAll(".bots-post").length).toBe(0);
  expect(container.querySelector(".bots-page-totals")?.textContent).toBe("1 台设备 · 6 个 Bot · 1 在线");
  expect(container.querySelector(".bots-personal-name")?.textContent).toBe("Solo");
});

it("shows only My Bots when the device has no projects", async () => {
  const hub = makeHub({ bots: [bot("bot_solo", { name: "Solo" })], projectsEnabled: false });
  const createBot = vi.fn();
  const openBotSettings = vi.fn();
  await render([hub.host], { createBot, openBotSettings });
  expect(container.querySelector('section[aria-label="工程岗位"]')).toBeNull();
  expect(container.querySelector('[data-testid="roles-setup"]')).toBeNull();
  expect(container.querySelector(".bots-history")).toBeNull();
  expect(container.querySelector(".bots-page-totals")?.textContent).toBe("1 台设备 · 1 个 Bot · 1 在线");
  expect(hub.http.mock.calls.some(call => call[0] === "/api/project-roles" || call[0] === "/api/projects")).toBe(false);
  await act(async () => { buttonByText(container, "新建 Bot")!.click(); });
  expect(createBot).toHaveBeenCalledWith("hostA");
  await act(async () => { (container.querySelector(".bots-personal-row button") as HTMLButtonElement).click(); });
  expect(openBotSettings).toHaveBeenCalledWith("hostA", "bot_solo");
});

it("shows offline devices read-only with their last known Bots", async () => {
  const hub = makeHub({ online: false, bots: [bot("bot_old", { name: "Old" })], projects: [], roles: undefined });
  const host: BotsPageHost = {
    id: "hostA", name: "Host A", online: false, connection: hub.connection,
    bots: [bot("bot_old", { name: "Old" })], projects: true,
  };
  await render([host]);
  expect(container.textContent).toContain("离线，无法读取岗位设置。");
  expect(container.querySelector(".bots-personal-name")?.textContent).toBe("Old");
  expect(container.querySelector(".bots-personal-state")?.textContent).toBe("离线");
  expect(buttonByText(container, "新建 Bot")?.disabled).toBe(true);
  expect(container.querySelector(".bots-personal-row button")?.hasAttribute("disabled")).toBe(true);
});
