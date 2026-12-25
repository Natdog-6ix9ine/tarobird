import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "../src/connection.js";
import type { HubConnection } from "../src/connection.js";
import { setLocale } from "../src/i18n.js";
import { projectBots, ProjectBotList } from "../src/teamwork/ProjectBots.js";
import { buildProjectBots, CreateProjectForm } from "../src/teamwork/ProjectCreateForm.js";
import type { Project } from "../../src/client-protocol/projects.js";
import { projectActionError } from "../src/teamwork/project-errors.js";
import { HubHttpError } from "../src/http-error.js";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock("../src/workbench-library.js", () => ({ listWorkbenchLibrary: async () => ({ entries: [] }) }));

const noop = () => {};
const folder = "C:\\work\\lab";
let root: Root;
let container: HTMLElement;
let storage: Map<string, string>;
let dom: ReturnType<typeof parseHTML>;

const catalog = {
  engines: [
    { id: "codex", available: true, catalogStatus: "ready", models: [
      { id: "", efforts: [""] }, { id: "gpt-5", efforts: ["low", "medium", "high"] }, { id: "gpt-5-mini", efforts: ["low", "medium"] },
    ], defaultModel: "gpt-5", defaultEffort: "medium" },
    { id: "claude", available: true, catalogStatus: "ready", models: [
      { id: "", efforts: [""] }, { id: "sonnet", efforts: ["low", "medium", "high"] },
    ], defaultModel: "sonnet", defaultEffort: "high" },
    { id: "deepseek", available: true, catalogStatus: "ready", models: [
      { id: "", efforts: [""] }, { id: "natdog-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: ["", "high", "max"] },
      { id: "natdog-pro", provider: "natdog", modelId: "deepseek-v4.1-pro", efforts: ["", "high", "max"] },
    ], defaultModel: "", defaultEffort: "" },
  ],
};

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
  storage = new Map();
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
  for (let index = 0; index < 6; index++) await act(async () => { await Promise.resolve(); });
};

async function setValue(element: Element, value: string) {
  await act(async () => {
    if (element.tagName === "SELECT") {
      const options = [...(element as HTMLSelectElement).options];
      for (const option of options) if (option.selected) option.selected = false;
      const target = options.find(option => option.value === value);
      if (!target) throw new Error(`no option ${value}`);
      // linkedom clears the selection when a later option is set to false, so set the chosen option last.
      target.selected = true;
    } else {
      const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
      if (!descriptor?.set) throw new Error("no value setter");
      descriptor.set.call(element, value);
    }
    // React DOM's input event polyfill does not detect linkedom's INPUT element, so call the
    // rendered control's own onChange handler with the updated element, as a browser would.
    const propsKey = Object.keys(element).find(key => key.startsWith("__reactProps$"));
    const props = propsKey ? (element as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
    if (!props?.onChange) throw new Error("controlled control has no onChange");
    props.onChange({ target: element, currentTarget: element, preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
  });
}

const byLabel = <T extends Element = HTMLElement>(label: string) => container.querySelector(`[aria-label="${label}"]`) as unknown as T;

const bot = (id: string, engine = "deepseek", online = 1): Bot => ({
  id, name: `Bot ${id}`, engine, model: "deepseek-v4.1-flash", effort: "high", online,
}) as Bot;

const projectBase = {
  id: "prj_lab", name: "Lab", engine: "deepseek", folders: [folder], botId: "bot_sa",
  conversationId: "conv_lab", memory: "C:\\work\\memory", pinned: false, archived: false, createdAt: 1,
};

const sourceProject = {
  ...projectBase,
  framework: "source-v1",
  roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
  approvalBotId: "bot_reviewer", approvalMode: "suggest",
  workers: [
    { id: "bot_reviewer", name: "审批员", approval: false },
    { id: "bot_extra", name: "交付评审", approval: false, shared: true },
  ],
} as unknown as Project;

const legacyProject = {
  ...projectBase, executorId: "bot_exec", approvalBotId: "bot_reviewer",
  workers: [
    { id: "bot_reviewer", name: "审批员", approval: false },
    { id: "bot_existing", name: "Existing", approval: false, shared: true },
  ],
} as unknown as Project;

it("lists built-in Bots in reading order for a source-v1 project, then Bots added later", async () => {
  const configure = vi.fn();
  const bots = [
    bot("bot_sa"), bot("bot_plan", "deepseek", 0), bot("bot_req"), bot("bot_exec", "claude"),
    bot("bot_create", "codex"), bot("bot_reviewer", "deepseek", 0), bot("bot_extra", "kimi", 1),
  ];
  await act(async () => root.render(createElement(ProjectBotList, { project: sourceProject, bots, configure })));
  const rows = [...container.querySelectorAll(".prj-bot-row")];
  expect(rows.map(row => row.querySelector("strong")?.textContent)).toEqual([
    "SuperAgent", "规划", "需求", "通用执行", "创建", "审批员", "交付评审",
  ]);
  expect(rows.map(row => row.querySelector(".prj-bot-text small:not(.prj-bot-model)")?.textContent)).toEqual([
    "与你对话", "拆分和派发任务", "逐个澄清问题", "写代码、跑测试", "起草新 Bot", "审核执行 Bot 的权限请求", "通用 Bot",
  ]);
  expect(rows[0]?.querySelector(".prj-bot-model")?.textContent).toBe("deepseek · deepseek-v4.1-flash · high");
  expect(rows[0]?.querySelector(".prj-bot-state")?.textContent).toBe("在线");
  expect(rows[1]?.querySelector(".prj-bot-state")?.textContent).toBe("离线");
  (container.querySelector('[aria-label="设置 审批员"]') as HTMLButtonElement).click();
  expect(configure).toHaveBeenCalledWith("bot_reviewer");
  (container.querySelector('[aria-label="设置 交付评审"]') as HTMLButtonElement).click();
  expect(configure).toHaveBeenCalledWith("bot_extra");
});

it("shows the Bots an old project without roles actually has", async () => {
  const entries = projectBots(legacyProject, [
    bot("bot_sa"), bot("bot_exec"), bot("bot_reviewer"), bot("bot_existing", "codex", 0),
  ]);
  expect(entries.map(entry => entry.role)).toEqual(["sa", "executor", "reviewer", undefined]);
  await act(async () => root.render(createElement(ProjectBotList, {
    project: legacyProject,
    bots: [bot("bot_sa"), bot("bot_exec"), bot("bot_reviewer"), bot("bot_existing", "codex", 0)],
    configure: noop,
  })));
  const rows = [...container.querySelectorAll(".prj-bot-row")];
  expect(rows.map(row => row.querySelector("strong")?.textContent)).toEqual(["SuperAgent", "通用执行", "审批员", "Existing"]);
  expect(rows.map(row => row.getAttribute("data-role"))).toEqual(["sa", "executor", "reviewer", null]);
  expect(rows[3]?.querySelector(".prj-bot-text small")?.textContent).toBe("通用 Bot");
  expect(rows[3]?.querySelector(".prj-bot-state")?.textContent).toBe("离线");
});

const roles = ["sa", "reviewer", "planning", "requirement", "executor", "creator"];

it("sends every model and effort shown in the form, and nothing for pure engine defaults", () => {
  expect(buildProjectBots({ engine: "claude", model: "", effort: "" }, {}, catalog.engines as never)).toEqual({});
  // Even the catalogue's own default is explicit: the installed CLI may be set up for another model.
  expect(buildProjectBots({ engine: "claude", model: "sonnet", effort: "high" }, {}, catalog.engines as never))
    .toEqual(Object.fromEntries(roles.map(role => [role, { engine: "claude", model: "sonnet", effort: "high" }])));
  expect(buildProjectBots({ engine: "claude", model: "", effort: "" }, {
    planning: { engine: "deepseek", model: "natdog-pro", effort: "" },
    executor: { engine: "codex", model: "", effort: "" },
  }, catalog.engines as never)).toEqual({
    planning: { engine: "deepseek", model: "natdog-pro", effort: "" },
    executor: { engine: "codex", model: "", effort: "" },
  });
});

it("keeps request bodies stable and shows the creating state while the Host works", async () => {
  storage.set("tarobird.project-create-engine.v1", "deepseek");
  const requests: { method: string; url: string; body: Record<string, unknown> | undefined }[] = [];
  const created = {
    ...projectBase, executorId: undefined, workers: [], approvalBotId: "bot_reviewer",
    approvalMode: "suggest", framework: "source-v1",
    roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
  };
  let provide!: (value: unknown) => void;
  const pending = new Promise(resolve => { provide = resolve; });
  const http = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url, body });
    if (url.startsWith("/api/bots/catalog")) return catalog;
    if (url.startsWith("/api/workspaces")) return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
    if (url === "/api/projects" && method === "POST") return pending;
    throw new Error(`unexpected ${method} ${url}`);
  });
  const opened = vi.fn();
  const updated = vi.fn();
  function Host() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    return createElement("div", null,
      createElement(CreateProjectForm, {
        center: { connection: { http } as unknown as HubConnection, live: true, updateProject: updated, refresh: noop },
        open: opened,
        busy,
        perform: async (operation: () => Promise<void>) => {
          setBusy(true); setError("");
          try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
          finally { setBusy(false); }
        },
      }),
      error && createElement("p", { role: "alert" }, error),
    );
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  expect(byLabel<HTMLSelectElement>("默认引擎").value).toBe("deepseek");
  // dsh offers real models only: the Host's own choice would not be visible here.
  expect([...byLabel<HTMLSelectElement>("默认模型").options].map(option => option.value)).toEqual(["natdog-flash", "natdog-pro"]);
  await setValue(byLabel("工程名称"), "Lab");
  await setValue(byLabel("工作目录"), folder);
  await flush();
  const submit = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("创建工程并打开对话")) as HTMLButtonElement;
  await act(async () => { submit.click(); await Promise.resolve(); });
  expect(requests.filter(request => request.method === "POST" && request.url === "/api/projects")).toHaveLength(1);
  expect(submit.textContent).toContain("正在创建…");
  expect(submit.disabled).toBe(true);
  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toContain("正在设置 6 个 Bot… 已用 0 秒");
  await act(async () => { await vi.advanceTimersByTimeAsync(3250); });
  expect(container.querySelector('[role="status"]')?.textContent).toContain("正在设置 6 个 Bot… 已用 3 秒");
  await act(async () => {
    const { requestId: _requestId, bots: _bots, ...rest } = requests.find(request => request.url === "/api/projects")!.body!;
    provide({ ...created, ...rest });
    await pending;
  });
  await flush();
  expect(opened).toHaveBeenCalledWith("conv_lab");
  expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id: "prj_lab" }));
  const body = requests.find(request => request.url === "/api/projects")!.body!;
  expect(body).toMatchObject({ name: "Lab", folders: [folder], engine: "deepseek" });
  expect(body.bots).toEqual(Object.fromEntries(roles.map(role => [role, { engine: "deepseek", model: "natdog-flash", effort: "" }])));
  expect(submit.textContent).toContain("创建工程并打开对话");
});

it("keeps the form and requestId after a refused creation so retry is idempotent", async () => {
  storage.set("tarobird.project-create-engine.v1", "deepseek");
  const posts: Record<string, unknown>[] = [];
  let fail = true;
  const created = {
    ...projectBase, executorId: undefined, workers: [], approvalBotId: "bot_reviewer", approvalMode: "suggest",
    framework: "source-v1", roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
  };
  const http = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/bots/catalog")) return catalog;
    if (url.startsWith("/api/workspaces")) return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
    if (url === "/api/projects" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posts.push(body);
      if (fail) { fail = false; throw new Error("project_role_engine_unsupported"); }
      const { requestId: _requestId, bots: _bots, ...rest } = body;
      return { ...created, ...rest };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  const opened = vi.fn();
  function Host() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    return createElement("div", null,
      createElement(CreateProjectForm, {
        center: { connection: { http } as unknown as HubConnection, live: true, updateProject: noop, refresh: noop },
        open: opened, busy,
        perform: async (operation: () => Promise<void>) => {
          setBusy(true); setError("");
          try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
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
  const submit = () => [...container.querySelectorAll("button")].find(button => button.textContent?.includes("创建工程并打开对话") || button.textContent?.includes("正在创建…")) as HTMLButtonElement;
  await act(async () => { submit().click(); await Promise.resolve(); });
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("project_role_engine_unsupported");
  expect(byLabel<HTMLInputElement>("工程名称").value).toBe("Retry Lab");
  expect(container.textContent).toContain(folder);
  expect(posts).toHaveLength(1);
  await act(async () => { submit().click(); await Promise.resolve(); });
  await flush();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.requestId).toBe(posts[0]!.requestId);
  expect(opened).toHaveBeenCalledWith("conv_lab");
});

it("uses specific Chinese messages for creation failures", () => {
  expect(projectActionError(new HubHttpError(409, "project_role_engine_unsupported"))).toContain("Bot 角色");
  expect(projectActionError(new HubHttpError(409, "bot_engine_unavailable"))).toContain("引擎当前不可用");
  expect(projectActionError(new HubHttpError(400, "model_unavailable"))).toContain("模型不可用");
  expect(projectActionError(new HubHttpError(503, "model_catalog_unavailable"))).toContain("模型列表");
  expect(projectActionError(new Error("network"))).toBe("操作未确认。请检查连接，再重试原操作。");
});

it("requires explicit engines when the default engine is not allowed for a role", async () => {
  storage.set("tarobird.project-create-engine.v1", "codex");
  const bodies: Record<string, any>[] = [];
  const created = {
    ...projectBase, engine: "codex", executorId: undefined, workers: [], approvalBotId: "bot_reviewer", approvalMode: "suggest",
    framework: "source-v1", roles: { planning: "bot_plan", requirement: "bot_req", executor: "bot_exec", creator: "bot_create" },
  };
  const http = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/bots/catalog")) return catalog;
    if (url.startsWith("/api/workspaces")) return { items: [{ id: "lab", name: "Lab", path: folder, exists: true, createdAt: 1, lastUsedAt: 1 }] };
    if (url === "/api/projects" && method === "POST") {
      const body = JSON.parse(String(init?.body)); bodies.push(body);
      const { requestId: _requestId, bots: _bots, ...rest } = body;
      return { ...created, ...rest };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  await act(async () => root.render(createElement(CreateProjectForm, {
    center: { connection: { http } as unknown as HubConnection, live: true, updateProject: noop, refresh: noop },
    open: noop, busy: false, perform: async operation => { await operation(); },
  })));
  await flush();
  expect(byLabel<HTMLSelectElement>("默认引擎").value).toBe("codex");
  await setValue(byLabel("工程名称"), "Mixed Lab");
  await setValue(byLabel("工作目录"), folder);
  await flush();
  const submit = () => [...container.querySelectorAll("button")].find(button => button.textContent?.includes("创建工程并打开对话")) as HTMLButtonElement;
  expect(submit().disabled).toBe(true);
  const warnings = [...container.querySelectorAll(".prj-role-warning")].map(node => node.textContent);
  expect(warnings).toHaveLength(4);
  expect(warnings.every(text => text?.includes("默认引擎 Codex 不能用于"))).toBe(true);
  const planningEngineOptions = [...byLabel<HTMLSelectElement>("规划 · 引擎").options].map(option => option.value);
  expect(planningEngineOptions).toEqual(["", "claude", "deepseek"]);
  await setValue(byLabel("规划 · 引擎"), "claude");
  await flush();
  await setValue(byLabel("规划 · 模型"), "sonnet");
  await flush();
  await setValue(byLabel("规划 · 推理强度（effort）"), "low");
  await flush();
  await setValue(byLabel("SuperAgent · 引擎"), "deepseek");
  await setValue(byLabel("需求 · 引擎"), "deepseek");
  await setValue(byLabel("审批员 · 引擎"), "claude");
  await flush();
  expect(container.querySelectorAll(".prj-role-warning")).toHaveLength(0);
  expect(submit().disabled).toBe(false);
  await act(async () => { submit().click(); await Promise.resolve(); });
  await flush();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]!.bots).toEqual({
    sa: { engine: "deepseek", model: "natdog-flash", effort: "" },
    reviewer: { engine: "claude", model: "sonnet", effort: "high" },
    planning: { engine: "claude", model: "sonnet", effort: "low" },
    requirement: { engine: "deepseek", model: "natdog-flash", effort: "" },
    executor: { engine: "codex", model: "gpt-5", effort: "medium" },
    creator: { engine: "codex", model: "gpt-5", effort: "medium" },
  });
});

it("offers another try when the engines could not be read", async () => {
  let reads = 0;
  const http = vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots/catalog")) { if (!reads++) throw new Error("offline"); return catalog; }
    return { items: [] };
  });
  await act(async () => root.render(createElement(CreateProjectForm, {
    center: { connection: { http } as unknown as HubConnection, live: true, updateProject: noop, refresh: noop },
    open: noop, busy: false, perform: async operation => { await operation(); },
  })));
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("暂时无法读取可用引擎");
  await act(async () => { ([...container.querySelectorAll("button")].find(button => button.textContent === "重新读取") as HTMLButtonElement).click(); });
  await flush();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  // Nothing remembered: the first engine every role can use, not simply the first one.
  expect(byLabel<HTMLSelectElement>("默认引擎").value).toBe("claude");
});
