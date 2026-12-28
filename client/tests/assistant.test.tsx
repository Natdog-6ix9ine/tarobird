import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistantCommand, AssistantState } from "../../src/client-protocol/assistant.js";
import type { HubConnection } from "../src/connection.js";
import { DirectEmpty } from "../src/ChatEmpty.js";
import { HubHttpError } from "../src/http-error.js";
import { setLocale } from "../src/i18n.js";
import { ProjectNav } from "../src/ProjectViews.js";
import { AssistantDialog, assistantSuggestions } from "../src/teamwork/AssistantViews.js";
import { useAssistant } from "../src/teamwork/assistant.js";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock("../src/CreationDialog.js", () => ({
  CreationDialog: (props: { title: string; children: ReactNode }) => createElement("div", { role: "dialog", "aria-label": props.title }, props.children),
}));

let root: Root, container: HTMLElement, dom: ReturnType<typeof parseHTML>;
beforeEach(() => {
  dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  setLocale("zh");
  container = document.getElementById("root")!;
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

const none: AssistantState = { botId: null, conversationId: null, settings: null, waiting: false };
const ready: AssistantState = { botId: "bot", conversationId: "chat", settings: { engine: "deepseek", model: "flash", effort: "" }, waiting: false };
const engine = (id: string, available = true) => ({ id, available, defaultModel: "flash", models: [{ id: "flash", label: "Flash", efforts: ["low"] }] });

function hub(initial: AssistantState | Error, reply?: (command: AssistantCommand) => AssistantState) {
  const commands: AssistantCommand[] = [];
  const http = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (url.startsWith("/api/bots/catalog")) return { engines: [engine("codex"), engine("deepseek"), engine("claude", false)] };
    if (url !== "/api/assistant") throw new Error(`unexpected ${url}`);
    if (init?.method !== "POST") { if (initial instanceof Error) throw initial; return initial; }
    const command = JSON.parse(init.body!) as AssistantCommand;
    commands.push(command);
    return initial = reply!(command);
  });
  return { commands, connection: { http, state: { status: "online", user: { id: "owner", role: "owner" }, bots: [] } } as unknown as HubConnection };
}
const flush = async () => { for (let index = 0; index < 12; index++) await act(async () => { await Promise.resolve(); }); };
const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent === text) as HTMLButtonElement | undefined;
const click = async (text: string) => { await act(async () => button(text)!.click()); await flush(); };

function Dialog({ connection, enter }: { connection: HubConnection; enter: (id: string) => void }) {
  return <AssistantDialog connection={connection} assistant={useAssistant(connection)} enter={enter} close={() => {}}/>;
}
const open = async (connection: HubConnection) => {
  const enter = vi.fn();
  await act(async () => root.render(<Dialog connection={connection} enter={enter}/>));
  await flush();
  return enter;
};

it("asks for an engine once, then opens the new chat", async () => {
  const { connection, commands } = hub(none, () => ready);
  const enter = await open(connection);
  expect(enter).not.toHaveBeenCalled();
  expect(container.textContent).toContain("先给助理选引擎和模型");
  // Codex cannot be held to the assistant's one tool; the reason names the assistant, not a project post.
  const codex = [...container.querySelectorAll("option")].find(option => option.getAttribute("value") === "codex")!;
  expect(codex.hasAttribute("disabled")).toBe(true);
  expect(codex.textContent).toContain("不能用于助理");
  await click("开始使用");
  expect(commands).toEqual([{ action: "setup", settings: expect.objectContaining({ engine: "deepseek" }) }]);
  expect(enter).toHaveBeenCalledWith("chat");
});

it("shows why the setup failed and lets the owner try again", async () => {
  let fails = true;
  const { connection } = hub(none, () => { if (fails) throw new HubHttpError(409, "model_unavailable"); return ready; });
  const enter = await open(connection);
  await click("开始使用");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("所选模型不可用");
  fails = false;
  await click("开始使用");
  expect(enter).toHaveBeenCalledWith("chat");
});

it("opens the existing chat, or a new one after archiving", async () => {
  const first = hub(ready);
  expect(await open(first.connection)).toHaveBeenCalledWith("chat");
  expect(first.commands).toEqual([]);
  await act(async () => root.render(null));
  const archived = hub({ ...ready, conversationId: null }, () => ({ ...ready, conversationId: "next" }));
  expect(await open(archived.connection)).toHaveBeenCalledWith("next");
  expect(archived.commands).toEqual([{ action: "chat" }]);
});

it("is the first sidebar entry, and is hidden for a device without an assistant", async () => {
  const nothing = () => {}, openAssistant = vi.fn(), onProjects = vi.fn();
  const nav = async (connection: HubConnection, current = false) => {
    await act(async () => root.render(<ProjectNav active="projects" assistant={{ connection, current, open: openAssistant }}
      onBots={nothing} onProjects={onProjects} onHistory={nothing} onOverview={nothing} onAdhd={nothing}/>));
    await flush();
    return [...container.querySelectorAll(".prj-nav-item")].map(item => [item.textContent, item.getAttribute("aria-current")]);
  };
  const { connection } = hub(ready);
  expect(await nav(connection)).toEqual([["助理", null], ["Bot", null], ["工程", "page"]]);
  await click("助理");
  expect(openAssistant).toHaveBeenCalledTimes(1);
  // In the assistant's chat 工程 is a way back, not the current page.
  expect(await nav(connection, true)).toEqual([["助理", "page"], ["Bot", null], ["工程", null]]);
  await click("工程");
  expect(onProjects).toHaveBeenCalledTimes(1);
  const old = hub(new HubHttpError(404, "not_found"));
  expect(await nav(old.connection)).toEqual([["Bot", null], ["工程", "page"]]);
});

it("offers first questions in an empty chat without sending them", async () => {
  expect(assistantSuggestions(false)[0]).toBe("帮我建第一个工程");
  expect(assistantSuggestions(true)).not.toContain("帮我建第一个工程");
  const suggest = vi.fn(), nothing = () => {};
  const view = (draftEmpty: boolean) => act(async () => root.render(<DirectEmpty botId="bot" name="助理" archived={false} online draftEmpty={draftEmpty}
    commands={nothing} attach={nothing} suggestions={assistantSuggestions(false)} suggest={suggest}/>));
  await view(true);
  await click("帮我创建一个 Bot");
  expect(suggest).toHaveBeenCalledWith("帮我创建一个 Bot");
  await view(false);
  expect(button("帮我创建一个 Bot")).toBeUndefined();
});
