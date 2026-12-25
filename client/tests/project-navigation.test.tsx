import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useSyncExternalStore: <T,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) => actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot),
  };
});
vi.mock("../src/mobile-screen-viewer-transport.js", () => ({ hasScreenViewer: () => false }));

import type { HubConnection } from "../src/connection.js";
import type { Project } from "../../src/client-protocol/projects.js";
import type { Conversation } from "../../src/client-protocol/index.js";
import { setLocale } from "../src/i18n.js";
import { ProjectList } from "../src/ProjectCenter.js";
import { ProjectNav, ProjectTabsSkeleton, type ProjectView } from "../src/ProjectViews.js";
import { MobileHome } from "../src/MobileHome.js";

const project = (id: string, name: string, overrides: Partial<Project> = {}): Project => ({
  id, name, botId: `bot-${id}`, conversationId: `conv-${id}`, engine: "codex",
  folders: [`C:\\work\\${id}`], memory: "memory", pinned: false, archived: false, createdAt: 1,
  ...overrides,
} as Project);

const center = (items: Project[], overrides: Record<string, unknown> = {}) => ({
  enabled: true, live: true, items, current: undefined, page: undefined,
  setPage: vi.fn(), failed: false, loaded: true, refresh: vi.fn(), updateProject: vi.fn(),
  connection: {
    state: { bots: [] },
    http: vi.fn(async () => ({})),
  } as unknown as HubConnection,
  ...overrides,
}) as unknown as Parameters<typeof ProjectList>[0]["center"];

let root: Root | undefined;
let container: HTMLElement;
let dom: ReturnType<typeof parseHTML>;
let storage: Map<string, string>;

beforeEach(() => {
  dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  dom.window.HTMLElement.prototype.focus = function () {
    Object.defineProperty(dom.document, "activeElement", { value: this, configurable: true });
  };
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  let id = 0;
  vi.stubGlobal("crypto", { randomUUID: () => `request_${++id}` });
  setLocale("zh");
  container = document.getElementById("root") as HTMLElement;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  setLocale("zh");
});

async function render(node: ReactNode) {
  await act(async () => {
    root = createRoot(container);
    root.render(node);
  });
}

const button = (name: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll("button")].find(item => item.getAttribute("aria-label") === name || item.textContent?.trim() === name) as HTMLButtonElement | undefined;

async function click(element: Element) {
  await act(async () => { (element as HTMLElement).click(); });
}

async function keydown(element: Element, key: string) {
  await act(async () => {
    const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "key", { value: key });
    element.dispatchEvent(event);
  });
}

describe("project list", () => {
  it("shows full names, grouped order and an archive group closed by default without totals or refresh", async () => {
    const longName = "这是一个非常长的工程名称用来验证两行显示后截断但仍然保留完整名称";
    const items = [
      project("a", "置顶工程", { pinned: true, folders: ["C:\\work\\alpha", "C:\\work\\shared"] }),
      project("b", longName, { folders: ["C:\\work\\long"] }),
      project("c", "旧工程", { archived: true }),
    ];
    await render(<ProjectList center={center(items)} open={() => {}}/>);
    const groups = [...container.querySelectorAll<HTMLButtonElement>(".prj-section")].map(item => item.textContent);
    expect(groups).toEqual(["置顶1", "普通1", "归档1"]);
    expect(container.querySelector(".prj-item .prj-title")?.getAttribute("title")).toContain("置顶工程\nC:\\work\\alpha\nC:\\work\\shared");
    expect(container.querySelector(".prj-name")?.textContent).toBe("置顶工程");
    expect(container.querySelectorAll(".prj-item .prj-title")[1]?.textContent).toBe(longName);
    expect(container.textContent).not.toContain("C:\\work\\alpha");
    expect(container.textContent).not.toContain("个工程");
    expect(container.textContent).not.toContain("刷新");
    expect(container.textContent).not.toContain("管理 Bot");
    expect(container.querySelectorAll(".prj-item")).toHaveLength(2);

    await click(container.querySelectorAll(".prj-section")[2]!);
    const rows = container.querySelectorAll(".prj-item");
    expect(rows).toHaveLength(3);
    expect(rows[2]?.querySelector(".prj-title")?.hasAttribute("disabled")).toBe(true);
  });

  it("puts settings, pin and archive in the row menu with Escape returning focus", async () => {
    const item = project("a", "核心服务");
    const value = center([item]);
    const open = vi.fn();
    await render(<ProjectList center={value} open={open}/>);
    const trigger = container.querySelector<HTMLButtonElement>(".prj-more")!;
    expect(trigger.getAttribute("aria-label")).toBe("工程操作：核心服务");
    await click(trigger);
    const menu = dom.document.querySelector<HTMLElement>('[role="group"][aria-label="工程操作"]')!;
    expect(menu).not.toBeNull();
    expect([...menu.querySelectorAll("button")].map(item => item.textContent)).toEqual(["工程设置", "置顶", "归档"]);

    menu.querySelector<HTMLButtonElement>("button")!.focus();
    await keydown(menu.querySelector<HTMLButtonElement>("button")!, "Escape");
    expect(dom.document.querySelector('[role="group"][aria-label="工程操作"]')).toBeNull();
    expect(dom.document.activeElement).toBe(trigger);

    await click(trigger);
    const settings = button("工程设置", dom.document.querySelector('[role="group"][aria-label="工程操作"]')!)!;
    await click(settings);
    expect(open).toHaveBeenCalledWith("conv-a");
    expect(value.setPage).toHaveBeenCalledWith("detail");
    expect(dom.document.querySelector('[role="group"][aria-label="工程操作"]')).toBeNull();
  });

  it("pins through the API, disables writes offline and reports failures with retry", async () => {
    const item = project("a", "核心服务");
    const value = center([item]);
    await render(<ProjectList center={value} open={() => {}}/>);
    await click(container.querySelector(".prj-more")!);
    await click(button("置顶", dom.document.querySelector('[role="group"][aria-label="工程操作"]')!)!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(value.connection.http).toHaveBeenCalledWith("/api/projects/a", { method: "POST", body: JSON.stringify({ pinned: true }) });
    expect(value.refresh).toHaveBeenCalled();

    value.connection.http.mockRejectedValueOnce(new Error("offline"));
    await click(container.querySelector(".prj-more")!);
    await click(button("归档", dom.document.querySelector('[role="group"][aria-label="工程操作"]')!)!);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(container.querySelector(".prj-error")?.textContent).toContain("未能更新工程");
    expect(dom.document.querySelector('[role="group"][aria-label="工程操作"]')).toBeNull();

    await act(async () => { root!.unmount(); root = undefined; });
    const offline = center([item], { live: false });
    await render(<ProjectList center={offline} open={() => {}}/>);
    await click(container.querySelector(".prj-more")!);
    const menu = dom.document.querySelector('[role="group"][aria-label="工程操作"]')!;
    expect(button("置顶", menu)?.hasAttribute("disabled")).toBe(true);
    expect(button("归档", menu)?.hasAttribute("disabled")).toBe(true);
  });

  it("shows retry only after the directory failed", async () => {
    const value = center([project("a", "核心服务")], { failed: true });
    await render(<ProjectList center={value} open={() => {}}/>);
    const alert = container.querySelector<HTMLElement>(".prj-error")!;
    expect(alert.textContent).toContain("暂时无法读取工程。");
    await click(button("重试", alert)!);
    expect(value.refresh).toHaveBeenCalled();
  });
});

describe("project sidebar navigation", () => {
  const props = (active: ProjectView = "projects") => ({
    active, onBots: vi.fn(), onProjects: vi.fn(), onNewProject: vi.fn(),
    onHistory: vi.fn(), onOverview: vi.fn(), onAdhd: vi.fn(),
  });

  it("orders Bot, 工程 with +, the list, then a remembered 更多 section", async () => {
    const callbacks = props();
    await render(<ProjectNav {...callbacks} adhd overview><div className="test-list">project list</div></ProjectNav>);
    const nav = container.querySelector<HTMLElement>('[role="group"][aria-label="切换视图"]')!;
    const top = [...nav.children];
    expect(top[0]?.textContent).toBe("Bot");
    expect(top[1]?.querySelector(".prj-projects-button")?.textContent).toBe("工程");
    expect(top[1]?.querySelector(".prj-add")?.getAttribute("aria-label")).toBe("新建工程");
    expect(top[2]?.className).toBe("test-list");
    expect(top[3]?.className).toBe("prj-more-toggle");
    expect(top[3]?.textContent).toBe("更多");
    expect(top[4]?.className).toBe("prj-more-list");
    expect(nav.querySelector(".test-list")).not.toBeNull();

    const more = nav.querySelector<HTMLButtonElement>(".prj-more-toggle")!;
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(nav.querySelector(".prj-more-list")?.hasAttribute("hidden")).toBe(true);
    await click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(nav.querySelector(".prj-more-list")?.hasAttribute("hidden")).toBe(false);
    expect(storage.get("tarobird.project-more.v1")).toBe("open");
    await click(button("历史对话", nav)!);
    expect(callbacks.onHistory).toHaveBeenCalledTimes(1);

    await act(async () => { root!.unmount(); root = undefined; });
    await render(<ProjectNav {...props()} adhd overview>{null}</ProjectNav>);
    expect(container.querySelector(".prj-more-toggle")?.getAttribute("aria-expanded")).toBe("true");
    await click(container.querySelector(".prj-more-toggle")!);
    expect(storage.get("tarobird.project-more.v1")).toBe("closed");
  });

  it("closes 更多 with Escape and gives focus back to its toggle", async () => {
    await render(<ProjectNav {...props()} adhd overview>{null}</ProjectNav>);
    const more = container.querySelector<HTMLButtonElement>(".prj-more-toggle")!;
    await click(more);
    const history = button("历史对话", container)!;
    history.focus();
    await keydown(history, "Escape");
    expect(container.querySelector(".prj-more-list")?.hasAttribute("hidden")).toBe(true);
    expect(dom.document.activeElement).toBe(more);
    expect(storage.get("tarobird.project-more.v1")).toBe("closed");
  });

  it("uses today's disable reasons for unavailable or guarded views", async () => {
    const callbacks = props("projects");
    await render(<ProjectNav {...callbacks} reason="当前不可切换"><div/></ProjectNav>);
    await click(container.querySelector(".prj-more-toggle")!);
    expect(button("全览", container)?.hasAttribute("disabled")).toBe(true);
    expect(button("全览", container)?.getAttribute("title")).toBe("当前不可切换");
    expect(button("ADHD", container)?.hasAttribute("disabled")).toBe(true);
    expect(button("ADHD", container)?.getAttribute("title")).toBe("当前不可切换");

    await act(async () => { root!.unmount(); root = undefined; });
    const guarded = props("adhd");
    await render(<ProjectNav {...guarded} blocked reason="请先完成保存"><div/></ProjectNav>);
    expect(button("Bot", container)?.hasAttribute("disabled")).toBe(true);
    expect(button("工程", container)?.hasAttribute("disabled")).toBe(true);
    expect(button("新建工程", container)?.hasAttribute("disabled")).toBe(true);
    await click(container.querySelector(".prj-more-toggle")!);
    expect(button("历史对话", container)?.hasAttribute("disabled")).toBe(true);
    expect(button("历史对话", container)?.getAttribute("title")).toBe("请先完成保存");
  });

  it("keeps a neutral skeleton while the mode is unknown", () => {
    const html = renderToStaticMarkup(<ProjectTabsSkeleton/>);
    expect(html).toContain("prj-tabs-pending");
    expect(html.match(/<button/g)).toHaveLength(4);
    expect(html).toContain("aria-busy=\"true\"");
  });
});

describe("phone tabs", () => {
  const chat = (id: string, title: string): Conversation => ({ id, type: "direct", title, ownerId: "owner", botIds: ["bot"], archived: false, createdAt: 1 });
  const connection = {
    state: { status: "online", bots: [{ id: "bot", name: "助手", engine: "codex", model: "", effort: "", online: 1 }], avatars: [], outbox: 0, cacheRevision: 1 },
    identity: { deviceId: "d1", name: "d1", platform: "ios", publicKey: "pk", hubPublicKey: "hub", routes: [] },
    cache: { subscribeDrafts: () => () => {}, draftPreview: async () => "", draftPreviews: async () => new Map() },
    isReadOnly: false, isClosed: false, subscribe: () => () => {},
  } as unknown as HubConnection;
  const host = {
    id: "h1", name: "macmini", connection, conversations: [chat("c1", "对话")], bots: connection.state.bots,
    activity: {}, pins: [], globalPins: [],
  };
  const props = (extra: Record<string, unknown> = {}) => ({
    hosts: [host], registeredHostCount: 1, activeHostId: "h1", tab: "messages",
    setTab: () => {}, select: () => {}, newChat: () => {}, settingsBot: () => {}, create: () => {},
    selectHost: () => {}, open: () => {}, searchHistory: () => {}, ...extra,
  });

  it("shows four tabs with 工程 and Bot pages only when projects are available", () => {
    const projectMode = renderToStaticMarkup(<MobileHome {...props({
      projectsPage: <div id="mobile-projects">工程列表</div>,
      botsPage: <div id="mobile-bots">Bot 页面</div>,
    })}/>);
    const nav = projectMode.match(/<nav[^>]*class="mh-tabbar"[\s\S]*?<\/nav>/)![0];
    expect(nav).toContain('data-count="4"');
    expect([...nav.matchAll(/class="mh-tab-label"[^>]*>([^<]+)</g)].map(match => match[1])).toEqual(["消息", "工程", "Bot", "我的"]);
    expect(projectMode).not.toContain("prj-status");
    expect(renderToStaticMarkup(<MobileHome {...props({ tab: "projects", projectsPage: <div id="mobile-projects">工程列表</div>, botsPage: <div id="mobile-bots">Bot 页面</div> })}/>)).toContain("工程列表");
    expect(renderToStaticMarkup(<MobileHome {...props({ tab: "bots", projectsPage: <div id="mobile-projects">工程列表</div>, botsPage: <div id="mobile-bots">Bot 页面</div> })}/>)).toContain("Bot 页面");

    const legacy = renderToStaticMarkup(<MobileHome {...props({ tab: "messages" })}/>);
    const legacyNav = legacy.match(/<nav[^>]*class="mh-tabbar"[\s\S]*?<\/nav>/)![0];
    expect(legacyNav).toContain('data-count="3"');
    expect([...legacyNav.matchAll(/class="mh-tab-label"[^>]*>([^<]+)</g)].map(match => match[1])).toEqual(["消息", "Bot", "我的"]);
    expect(legacy).not.toContain(">工程<");
  });

  it("offers 新建工程 in the phone create menu for project hosts", async () => {
    const create = vi.fn();
    await render(<MobileHome {...props({ create, projectsPage: <div id="mobile-projects">工程列表</div>, botsPage: <div id="mobile-bots">Bot 页面</div>, tab: "messages" })}/>);
    await click(button("新建")!);
    const menu = container.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).not.toBeNull();
    expect([...menu.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(["新建工程", "新建 Bot", "新建群聊", "新建定时任务"]);
    await click(menu.querySelectorAll('[role="menuitem"]')[0]!);
    expect(create).toHaveBeenCalledWith("project");
  });
});
