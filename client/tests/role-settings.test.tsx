import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubConnection } from "../src/connection.js";
import { HubHttpError } from "../src/http-error.js";
import { setLocale } from "../src/i18n.js";
import type { ProjectRoleSettings } from "../../src/client-protocol/project-role-settings.js";
import type { ProjectApproval, ProjectPost } from "../../src/client-protocol/project-roles.js";
import { ApprovalEditor } from "../src/teamwork/ApprovalEditor.js";
import { ProjectRolesSetup } from "../src/teamwork/ProjectRolesSetup.js";
import { RoleSettingsEditor } from "../src/teamwork/RoleSettingsEditor.js";
import type { ProjectRolesCenter } from "../src/teamwork/project-roles.js";

const noop = () => {};
let root: Root;
let container: HTMLElement;
let dom: ReturnType<typeof parseHTML>;

const catalog = {
  engines: [
    {
      id: "codex", available: true, catalogStatus: "ready", defaultModel: "gpt-5", defaultEffort: "medium",
      models: [{ id: "", efforts: [""] }, { id: "gpt-5", efforts: ["low", "medium", "high"] }],
    },
    {
      id: "claude", available: true, catalogStatus: "ready", defaultModel: "sonnet", defaultEffort: "high",
      models: [
        { id: "", efforts: [""] }, { id: "sonnet", efforts: ["low", "medium", "high"] },
        { id: "opus", efforts: ["high", "max"] }, { id: "haiku", efforts: ["low"] },
      ],
    },
    {
      id: "deepseek", available: true, catalogStatus: "ready", defaultModel: "", defaultEffort: "",
      models: [
        { id: "", efforts: [""] },
        { id: "natdog-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: ["", "high", "max"] },
        { id: "natdog-pro", provider: "natdog", modelId: "deepseek-v4.1-pro", efforts: ["", "high", "max"] },
      ],
    },
    { id: "pi", available: false, catalogStatus: "no-models", defaultModel: "", defaultEffort: "", models: [] },
  ],
};

const setupCatalog = {
  engines: [
    { id: "codex", available: true, catalogStatus: "ready", defaultModel: "gpt-5", defaultEffort: "medium", models: [{ id: "", efforts: [""] }] },
    { id: "claude", available: true, catalogStatus: "ready", defaultModel: "", defaultEffort: "", models: [{ id: "", efforts: [""] }, { id: "sonnet", efforts: ["low", "medium", "high"] }] },
    { id: "deepseek", available: true, catalogStatus: "ready", defaultModel: "", defaultEffort: "", models: [{ id: "natdog-flash", provider: "natdog", modelId: "deepseek-v4.1-flash", efforts: ["", "high"] }] },
  ],
};

beforeEach(() => {
  dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function connectionWith(http: ReturnType<typeof vi.fn>): HubConnection {
  return { http } as unknown as HubConnection;
}

const byLabel = <T extends Element = HTMLElement>(label: string) => container.querySelector(`[aria-label="${label}"]`) as unknown as T;

function reactProps(element: Element) {
  const key = Object.keys(element).find(name => name.startsWith("__reactProps$"));
  return key ? (element as unknown as Record<string, { onChange?: (event: unknown) => void }>)[key] : undefined;
}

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
    // linkedom does not trigger React's synthetic change event, so call the rendered handler directly.
    const props = reactProps(element);
    if (!props?.onChange) throw new Error("controlled control has no onChange");
    props.onChange({ target: element, currentTarget: element, preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
  });
}

async function chooseRadio(element: Element) {
  await act(async () => {
    (element as HTMLInputElement).checked = true;
    const props = reactProps(element);
    if (!props?.onChange) throw new Error("controlled radio has no onChange");
    props.onChange({ target: element, currentTarget: element, preventDefault() {}, stopPropagation() {}, nativeEvent: {} });
  });
}

function button(text: string) {
  return [...container.querySelectorAll("button")].find(node => node.textContent === text) as HTMLButtonElement | undefined;
}

function controlValue(element: Element): string | undefined {
  return (reactProps(element) as { value?: string } | undefined)?.value;
}

function fakeRoles(change: ProjectRolesCenter["change"], refresh: () => Promise<void> = async () => {}): ProjectRolesCenter {
  return { state: undefined, failed: false, refresh, change } as unknown as ProjectRolesCenter;
}

it("loads the catalogue once per connection for several editors and shows loading", async () => {
  const pending = deferred<unknown>();
  const http = vi.fn(() => pending.promise);
  const connection = connectionWith(http);
  const value: ProjectRoleSettings = { engine: "claude", model: "", effort: "" };
  await act(async () => root.render(createElement("div", null,
    createElement(RoleSettingsEditor, { key: "a", connection, posts: ["sa"], value, onChange: noop }),
    createElement(RoleSettingsEditor, { key: "b", connection, posts: ["sa"], value, onChange: noop }),
  )));
  await act(async () => { await Promise.resolve(); });
  expect(http).toHaveBeenCalledTimes(1);
  expect(http).toHaveBeenCalledWith("/api/bots/catalog?includePi=1&includeOmp=1");
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(2);
  expect(container.textContent).toContain("正在读取可用引擎…");
  expect(byLabel<HTMLSelectElement>("引擎").disabled).toBe(true);
  await act(async () => { pending.resolve(catalog); await pending.promise; });
  await flush();
  expect(http).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(0);
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("claude");
  expect(byLabel<HTMLSelectElement>("引擎").disabled).toBe(false);
});

it("disables engines that are not installed or cannot fill one of the posts", async () => {
  const unavailableCatalog = {
    engines: [
      catalog.engines[0],
      catalog.engines[1],
      { ...catalog.engines[2], available: false },
      catalog.engines[3],
    ],
  };
  const http = vi.fn(async () => unavailableCatalog);
  await act(async () => root.render(createElement(RoleSettingsEditor, {
    connection: connectionWith(http),
    posts: ["sa"] as readonly ProjectPost[],
    value: { engine: "claude", model: "", effort: "" },
    onChange: noop,
  })));
  await flush();
  const select = byLabel<HTMLSelectElement>("引擎");
  expect(select.value).toBe("claude");
  const option = (id: string) => [...select.options].find(item => item.value === id)!;
  const disabled = (option: Element) => option.hasAttribute("disabled");
  expect(disabled(option("claude"))).toBe(false);
  expect(disabled(option("codex"))).toBe(true);
  expect(option("codex").textContent).toContain("不能用于");
  expect(option("codex").textContent).toContain("SuperAgent");
  expect(disabled(option("deepseek"))).toBe(true);
  expect(option("deepseek").textContent).toContain("未检测到 CLI");
  expect(disabled(option("pi"))).toBe(true);
  expect(option("pi").textContent).toContain("未检测到 CLI");
  expect(option("pi").textContent).toContain("不能用于");
  // An engine allowed for the post is not disabled just because other posts cannot use it.
  const executorCatalog = { engines: catalog.engines.map(engine => ({ ...engine, available: true })) };
  const executorHttp = vi.fn(async () => executorCatalog);
  await act(async () => root.render(createElement(RoleSettingsEditor, {
    connection: connectionWith(executorHttp),
    posts: ["executor"] as readonly ProjectPost[],
    value: { engine: "claude", model: "", effort: "" },
    onChange: noop,
  })));
  await flush();
  const executorSelect = byLabel<HTMLSelectElement>("引擎");
  expect([...executorSelect.options].find(item => item.value === "codex")?.hasAttribute("disabled")).toBe(false);
});

it("offers only real models for dsh", async () => {
  const http = vi.fn(async () => catalog);
  await act(async () => root.render(createElement(RoleSettingsEditor, {
    connection: connectionWith(http),
    posts: ["sa"],
    value: { engine: "deepseek", model: "natdog-flash", effort: "" },
    onChange: noop,
  })));
  await flush();
  const model = byLabel<HTMLSelectElement>("模型");
  expect([...model.options].map(option => option.value)).toEqual(["natdog-flash", "natdog-pro"]);
  expect(model.value).toBe("natdog-flash");
});

it("resets model and effort to engine defaults when the engine changes", async () => {
  const http = vi.fn(async () => catalog);
  const connection = connectionWith(http);
  const changes: (ProjectRoleSettings | undefined)[] = [];
  function Host() {
    const [value, setValue] = useState<ProjectRoleSettings | undefined>({ engine: "claude", model: "sonnet", effort: "high" });
    return createElement(RoleSettingsEditor, {
      connection,
      posts: ["sa"],
      value,
      onChange: next => { changes.push(next); setValue(next); },
    });
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("sonnet");
  expect(byLabel<HTMLSelectElement>("思考强度").value).toBe("high");
  await setValue(byLabel("引擎"), "deepseek");
  await flush();
  expect(changes.at(-1)).toEqual({ engine: "deepseek", model: "", effort: "" });
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("deepseek");
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("");
  expect(byLabel<HTMLSelectElement>("思考强度").value).toBe("");
});

it("keeps a stored model that is no longer in the catalogue visible as unavailable and reports undefined", async () => {
  const http = vi.fn(async () => catalog);
  const connection = connectionWith(http);
  const changes: (ProjectRoleSettings | undefined)[] = [];
  function Host() {
    const [value, setValue] = useState<ProjectRoleSettings | undefined>({ engine: "claude", model: "retired-model", effort: "high" });
    return createElement(RoleSettingsEditor, {
      connection,
      posts: ["sa"],
      value,
      onChange: next => { changes.push(next); setValue(next); },
    });
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  const model = byLabel<HTMLSelectElement>("模型");
  expect(model.value).toBe("retired-model");
  const unavailable = [...model.options].find(option => option.value === "retired-model");
  expect(unavailable?.hasAttribute("disabled")).toBe(true);
  expect(unavailable?.textContent).toBe("retired-model（已不可用）");
  expect(changes).toEqual([undefined]);
  // The parent echoed undefined, but the stored unavailable model stays on screen.
  expect(model.value).toBe("retired-model");
  expect([...model.options].find(option => option.value === "retired-model")?.hasAttribute("disabled")).toBe(true);
});

it("drops an effort the newly chosen model does not support", async () => {
  const http = vi.fn(async () => catalog);
  const connection = connectionWith(http);
  const changes: (ProjectRoleSettings | undefined)[] = [];
  function Host() {
    const [value, setValue] = useState<ProjectRoleSettings | undefined>({ engine: "claude", model: "sonnet", effort: "high" });
    return createElement(RoleSettingsEditor, {
      connection,
      posts: ["sa"],
      value,
      onChange: next => { changes.push(next); setValue(next); },
    });
  }
  await act(async () => root.render(createElement(Host)));
  await flush();
  await setValue(byLabel("模型"), "opus");
  await flush();
  expect(changes.at(-1)).toEqual({ engine: "claude", model: "opus", effort: "high" });
  expect(byLabel<HTMLSelectElement>("思考强度").value).toBe("high");
  await setValue(byLabel("模型"), "haiku");
  await flush();
  expect(changes.at(-1)).toEqual({ engine: "claude", model: "haiku", effort: "" });
  expect(byLabel<HTMLSelectElement>("思考强度").value).toBe("");
});

it("shows the engine-without-models notice and keeps the engine default usable", async () => {
  const piCatalog = {
    engines: [{ id: "pi", available: true, catalogStatus: "no-models", defaultModel: "", defaultEffort: "", models: [] }],
  };
  const http = vi.fn(async () => piCatalog);
  const onChange = vi.fn();
  await act(async () => root.render(createElement(RoleSettingsEditor, {
    connection: connectionWith(http),
    posts: ["executor"],
    value: { engine: "pi", model: "", effort: "" },
    onChange,
  })));
  await flush();
  expect(container.textContent).toContain("Pi 已安装，但未提供可用模型");
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("pi");
  expect(byLabel<HTMLSelectElement>("引擎").disabled).toBe(false);
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("");
  expect(container.querySelector('[aria-label="模型"]')?.hasAttribute("disabled")).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
});

it("shows a failed catalogue, retries it, and keeps the stored value untouched", async () => {
  let attempt = 0;
  const second = deferred<unknown>();
  const http = vi.fn(() => {
    attempt++;
    return attempt === 1 ? Promise.reject(new Error("offline")) : second.promise;
  });
  const onChange = vi.fn();
  await act(async () => root.render(createElement(RoleSettingsEditor, {
    connection: connectionWith(http),
    posts: ["sa"],
    value: { engine: "claude", model: "", effort: "" },
    onChange,
  })));
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("暂时无法读取可用引擎");
  expect(button("重试")).toBeTruthy();
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => { button("重试")!.click(); await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  expect(http).toHaveBeenCalledTimes(2);
  expect(http).toHaveBeenLastCalledWith("/api/bots/catalog?includePi=1&includeOmp=1");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain("正在读取可用引擎…");
  await act(async () => { second.resolve(catalog); await second.promise; });
  await flush();
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("claude");
  expect(byLabel<HTMLSelectElement>("引擎").disabled).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
});

it("offers the three approval modes, hides extra rules for off, and keeps the policy text", async () => {
  function Host() {
    const [value, setValue] = useState<ProjectApproval>({ mode: "auto", policy: "" });
    return createElement(ApprovalEditor, { value, onChange: setValue });
  }
  await act(async () => root.render(createElement(Host)));
  expect(container.textContent).toContain("审批员决定");
  expect(container.textContent).toContain("低风险和中风险由审批员处理，高风险会来问你。");
  expect(container.textContent).toContain("审批员只给建议");
  expect(container.textContent).toContain("每次都由你决定，审批员先给出意见。");
  expect(container.textContent).toContain("全部由我决定");
  expect(container.textContent).toContain("审批员不参与。");
  expect(byLabel<HTMLInputElement>("审批员决定").checked).toBe(true);
  const policy = byLabel<HTMLTextAreaElement>("补充规则");
  expect(policy).toBeTruthy();
  expect((reactProps(policy) as { maxLength?: number } | undefined)?.maxLength).toBe(4000);
  await setValue(policy, "发布前先问我");
  await flush();
  expect(controlValue(byLabel("补充规则"))).toBe("发布前先问我");
  await chooseRadio(byLabel("审批员只给建议"));
  await flush();
  expect(byLabel<HTMLInputElement>("审批员只给建议").checked).toBe(true);
  expect(controlValue(byLabel("补充规则"))).toBe("发布前先问我");
  await chooseRadio(byLabel("全部由我决定"));
  await flush();
  expect(byLabel<HTMLInputElement>("全部由我决定").checked).toBe(true);
  expect(container.querySelector('[aria-label="补充规则"]')).toBeNull();
  await chooseRadio(byLabel("审批员决定"));
  await flush();
  expect(byLabel<HTMLInputElement>("审批员决定").checked).toBe(true);
  expect(controlValue(byLabel("补充规则"))).toBe("发布前先问我");
  const nearLimit = "x".repeat(3950);
  await setValue(byLabel("补充规则"), nearLimit);
  await flush();
  expect(container.textContent).toContain("3950 / 4000");
  expect(container.textContent).toContain("还可输入 50 个字符");
  await chooseRadio(byLabel("全部由我决定"));
  await flush();
  await chooseRadio(byLabel("审批员只给建议"));
  await flush();
  expect(controlValue(byLabel("补充规则"))).toBe(nearLimit);
});

it("preselects the first engine all five posts can use and saves the first choice", async () => {
  const pending = deferred<unknown>();
  const change = vi.fn(() => pending.promise as Promise<never>);
  const refresh = vi.fn(async () => {});
  const done = vi.fn();
  const http = vi.fn(async () => setupCatalog);
  await act(async () => root.render(createElement(ProjectRolesSetup, {
    connection: connectionWith(http),
    roles: fakeRoles(change as unknown as ProjectRolesCenter["change"], refresh),
    done,
  })));
  await flush();
  expect(container.querySelector("h3")?.textContent).toBe("先选一次引擎和模型");
  expect(container.textContent).toContain("五个工程岗位都先用这一套，之后可以逐个改。");
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("claude");
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("");
  expect(byLabel<HTMLSelectElement>("思考强度").value).toBe("");
  const start = button("开始使用")!;
  expect(start.disabled).toBe(false);
  await act(async () => { start.click(); await Promise.resolve(); });
  expect(change).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith({ action: "setup", settings: { engine: "claude", model: "", effort: "" } });
  const saving = button("正在保存…");
  expect(saving).toBeTruthy();
  expect(saving?.disabled).toBe(true);
  expect(byLabel<HTMLSelectElement>("引擎").disabled).toBe(true);
  await act(async () => { pending.resolve({}); await pending.promise; });
  await flush();
  expect(done).toHaveBeenCalledTimes(1);
});

it("shows setup errors with projectActionError, keeps the chosen settings, and lets the owner retry", async () => {
  const change = vi.fn(async () => { throw new Error("network"); });
  const refresh = vi.fn(async () => {});
  const done = vi.fn();
  const http = vi.fn(async () => setupCatalog);
  await act(async () => root.render(createElement(ProjectRolesSetup, {
    connection: connectionWith(http),
    roles: fakeRoles(change as unknown as ProjectRolesCenter["change"], refresh),
    done,
  })));
  await flush();
  await setValue(byLabel("模型"), "sonnet");
  await flush();
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("sonnet");
  await act(async () => { button("开始使用")!.click(); await Promise.resolve(); });
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("操作未确认。请检查连接，再重试原操作。");
  expect(done).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("claude");
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("sonnet");
  expect(byLabel<HTMLSelectElement>("引擎").disabled).toBe(false);
  expect(button("开始使用")?.disabled).toBe(false);
});

it("refreshes the roles and keeps the input when another device stored defaults first", async () => {
  const change = vi.fn(async () => { throw new HubHttpError(409, "project_roles_conflict"); });
  const refresh = vi.fn(async () => {});
  const done = vi.fn();
  const http = vi.fn(async () => setupCatalog);
  await act(async () => root.render(createElement(ProjectRolesSetup, {
    connection: connectionWith(http),
    roles: fakeRoles(change as unknown as ProjectRolesCenter["change"], refresh),
    done,
  })));
  await flush();
  await act(async () => { button("开始使用")!.click(); await Promise.resolve(); });
  await flush();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("设置刚刚在别处改过，已读取最新内容，请再确认一次。");
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(done).not.toHaveBeenCalled();
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("claude");
  expect(button("开始使用")?.disabled).toBe(false);
});

it("preselects deepseek with engine defaults when it is the only engine all five posts can use", async () => {
  const deepseekOnly = {
    engines: [
      { ...setupCatalog.engines[0] },
      { ...setupCatalog.engines[1], available: false },
      setupCatalog.engines[2],
    ],
  };
  const http = vi.fn(async () => deepseekOnly);
  const change = vi.fn(async () => ({}));
  await act(async () => root.render(createElement(ProjectRolesSetup, {
    connection: connectionWith(http),
    roles: fakeRoles(change as unknown as ProjectRolesCenter["change"]),
  })));
  await flush();
  expect(byLabel<HTMLSelectElement>("引擎").value).toBe("deepseek");
  expect(byLabel<HTMLSelectElement>("模型").value).toBe("");
  expect(byLabel<HTMLSelectElement>("思考强度").value).toBe("");
  expect(button("开始使用")?.disabled).toBe(false);
});

it("says plainly and names the missing engines when no engine can fill all five posts", async () => {
  const missingCatalog = {
    engines: [
      { id: "codex", available: true, catalogStatus: "ready", defaultModel: "", defaultEffort: "", models: [{ id: "", efforts: [""] }] },
      { id: "claude", available: false, catalogStatus: "ready", defaultModel: "", defaultEffort: "", models: [{ id: "", efforts: [""] }] },
      { id: "pi", available: true, catalogStatus: "no-models", defaultModel: "", defaultEffort: "", models: [] },
    ],
  };
  const http = vi.fn(async () => missingCatalog);
  const change = vi.fn(async () => ({}));
  await act(async () => root.render(createElement(ProjectRolesSetup, {
    connection: connectionWith(http),
    roles: fakeRoles(change as unknown as ProjectRolesCenter["change"]),
  })));
  await flush();
  expect(container.textContent).toContain("没有五个岗位都能用的可用引擎");
  expect(container.textContent).toContain("Claude Code");
  expect(container.textContent).toContain("DeepSeek");
  expect(button("开始使用")?.disabled).toBe(true);
});

it("reads the catalogue again on a later visit and keeps the old list if that fails", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    const http = vi.fn(async () => setupCatalog as unknown);
    const connection = connectionWith(http);
    const editor = () => createElement(RoleSettingsEditor, { connection, posts: ["sa"], value: undefined, onChange: noop });
    const visit = async () => {
      await act(async () => root.render(createElement("div")));
      await act(async () => root.render(editor()));
      await flush();
    };
    await visit();
    await visit();
    expect(http).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_060_000);
    http.mockRejectedValueOnce(new Error("offline"));
    await visit();
    expect(http).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Pi");
    http.mockResolvedValueOnce(catalog);
    await visit();
    expect(http).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("Pi");
  } finally { now.mockRestore(); }
});
