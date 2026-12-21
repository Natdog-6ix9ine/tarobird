import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { hashSecret } from "../../src/hub/auth.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import type { InstanceEngine } from "../../src/state/instance-config.js";
import { DEFAULT_PALETTE } from "../src/palettes.js";
import { openAdhdBoard } from "./fixtures/adhd-entry.js";

test.use({ serviceWorkers: "block" });
async function fixture(page: Page, alpha: { engine: InstanceEngine; model: string; effort: string } = { engine: "codex", model: "gpt-6.1-sol", effort: "high" }, respond?: (turn: { text: string; turnInstructions?: string }) => string, managed = false) {
  const root=await mkdtemp(path.join(os.tmpdir(),"composer-model-"));
  const hub=await HubServer.start({stateDir:path.join(root,"hub"),clientDir:path.resolve("dist"), ...(managed ? { managedBots: { entrypoint: path.resolve("../tests/fixtures/managed-bot-worker.mjs") } } : {})});
  await hub.profile.update({name:"测试主机",revision:(await hub.profile.read()).revision});
  const gateways=[];let calls=0;
  for(const [id,engine,model,effort] of [["alpha",alpha.engine,alpha.model,alpha.effort],["beta","claude","opus","high"]] as const) {
    const stateDir=path.join(root,id),secret=randomBytes(32).toString("base64url");await mkdir(stateDir);
    await writeFile(path.join(stateDir,"config.json"),JSON.stringify({engine,model,...(effort ? {effort} : {}),locale:"zh"}));
    await writeFile(path.join(stateDir,"session.json"),"preserved-session");
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES(?,?,?)",[id,id,hashSecret(secret)]);
    gateways.push(await attachGateway({stateDir,url:hub.instanceUrl.replace("http","ws")+"/instance",secret,botId:id,engine,model,effort,runtime:createCoreServiceRuntime(),bridge:{handleAuthorizedMessage:async(turn)=>{calls++;return{text:respond?.(turn) ?? "unused"};}}}));
  }
  const direct=await hub.store.createConversation("owner",["alpha"],"模型快捷选择","direct");
  const other=await hub.store.createConversation("owner",["beta"],"另一个 Bot","other");
  const group=await hub.store.createConversation("owner",["alpha","beta"],"指定回复对象","group",{type:"group"});
  await page.goto(hub.url);await preparePairing(page, hub); await page.getByRole("button",{name:"配对此设备",exact:true}).click();
  await hub.auth.approve(await page.getByLabel("配对码",{exact:true}).innerText(),"local-owner");
  await page.getByLabel("配对码",{exact:true}).waitFor({state:"hidden"});await waitForClientOnline(page);
  return {root,hub,direct,other,group,gateways,calls:()=>calls,config:async(id:string)=>JSON.parse(await readFile(path.join(root,id,"config.json"),"utf8")),
    dispose:async()=>{await page.close();for(const gateway of gateways)await gateway.disconnect();await hub.close();await rm(root,{recursive:true,force:true});}};
}
const controls=(page:Page)=>page.locator(".host-workspace:not([hidden]) .composer-model-controls");

test("phone composer requests confirmation only after a trusted Bot command send and retries with the same request", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const setup = await fixture(page, undefined, undefined, true);
  try {
    const requests: { requestId: string; text: string }[] = [];
    await page.route("**/api/conversations/*/create-bot", async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await route.fulfill({ status: 409, json: { error: "chat_bot_model_not_found" } });
      else await route.fulfill({ status: 201, json: { id: "new-bot", engine: "codex", name: "文档编写", model: "gpt-6.2-sol", effort: "", online: 0, managed: 1 } });
    });
    await selectConversation(page, setup.direct.title);
    const input = page.getByLabel("消息", { exact: true });
    const action = page.getByRole("button", { name: "创建 Bot：文档编写（6.2sol）", exact: true });
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    const command = "帮我创建一个codex机器人，用6.2sol模型，叫做文档编写";
    await input.fill("> " + command);
    await expect(action).toHaveCount(0);
    await input.fill(command);
    await expect(action).toHaveCount(0);
    await send.dispatchEvent("click");
    expect(requests).toHaveLength(0);
    page.once("dialog", dialog => dialog.dismiss());
    await send.click();
    await expect(input).toHaveValue(command);
    expect(requests).toHaveLength(0);
    page.on("dialog", dialog => dialog.accept());
    await send.click();
    await expect(page.getByRole("alert")).toContainText("未创建 Bot");
    await expect(input).toHaveValue(command);
    await send.click();
    await expect(page.getByRole("status").filter({ hasText: "已创建 Bot「文档编写」" })).toBeVisible();
    await expect(input).toHaveValue("");
    expect(requests).toEqual([{ requestId: requests[0]?.requestId, text: command }, requests[0]]);
    expect(setup.calls()).toBe(0);
  } finally { await setup.dispose(); }
});

test("Bot creation settles the originating draft after switching conversations", async ({ page }) => {
  const setup = await fixture(page, undefined, undefined, true);
  const received = Promise.withResolvers<void>(), respond = Promise.withResolvers<void>();
  try {
    await page.route("**/api/conversations/*/create-bot", async route => {
      received.resolve();
      await respond.promise;
      await route.fulfill({ status: 201, json: { id: "new-bot", engine: "codex", name: "Draft Test", model: "gpt-6.2-sol", effort: "", online: 0, managed: 1 } });
    });
    await page.getByRole("group", { name: "切换视图", exact: true }).getByRole("button", { name: "全览", exact: true }).click();
    const openChat = async (title: string) => {
      const overview = page.getByRole("region", { name: "测试主机", exact: true });
      await overview.getByRole("button").filter({ has: page.getByText(title, { exact: true }) }).click();
      await expect(page.getByRole("heading", { name: title, level: 1, exact: true })).toBeVisible();
    };
    await openChat(setup.direct.title);
    const input = page.getByLabel("消息", { exact: true });
    await input.fill('/create-bot codex "Draft Test" gpt-6.2-sol');
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await received.promise;
    await openChat(setup.other.title);
    await input.fill("keep the other draft");
    const response = page.waitForResponse(result => result.url().endsWith("/create-bot"));
    respond.resolve();
    await response;
    await expect(input).not.toHaveAttribute("aria-busy", "true");
    await expect(input).toHaveValue("keep the other draft");
    await openChat(setup.direct.title);
    await expect(input).toHaveValue("");
  } finally { respond.resolve(); await setup.dispose(); }
});

test("a chat Bot draft prefills the creation form without submitting until confirmed", async ({ page }) => {
  const turns: { text: string; turnInstructions?: string }[] = [];
  const proposal = { name: "Editorial reviewer", engine: "codex", model: "", effort: "" };
  const workflow = { name: "Editorial workflow", mode: "chain", coordinator: { botId: "alpha" }, members: [{ bot: { botId: "beta" } }] };
  const fence = String.fromCharCode(96).repeat(3);
  const setup = await fixture(page, undefined, turn => {
    turns.push(turn);
    if (/工作流/.test(turn.text)) return [fence + "tarobird-workflow", JSON.stringify(workflow), fence].join("\n");
    return [fence + "tarobird-bot", JSON.stringify(proposal), fence].join("\n");
  });
  const submissions: unknown[] = [];
  try {
    await page.route("**/api/bots/catalog*", route => route.fulfill({ json: { engines: [{ id: "codex", available: true, models: [{ id: "", efforts: [""] }], defaultModel: "", defaultEffort: "" }] } }));
    await page.route("**/api/bots", route => {
      if (route.request().method() !== "POST") return route.continue();
      submissions.push(route.request().postDataJSON());
      return route.fulfill({ status: 403, json: { error: "forbidden" } });
    });
    await selectConversation(page, setup.direct.title);
    await expect(page.locator(".composer-toolbar")).not.toContainText(/起草 Bot|起草工作流|Skills/);
    const input = page.getByLabel("消息", { exact: true });
    const request = "帮我创建一个编辑审稿 Bot";
    await input.fill(request);
    await input.press("Enter");
    const reviewBot = page.locator("article").getByRole("button", { name: "审阅 Bot 草案", exact: true });
    await expect(reviewBot).toBeVisible();
    expect(turns[0]?.text).toContain(request);
    expect(turns[0]?.turnInstructions).toContain("tarobird-bot");
    await reviewBot.click();
    await expect(page.getByLabel("Bot 名称", { exact: true })).toHaveValue(proposal.name);
    const create = page.getByRole("button", { name: "创建 Bot", exact: true });
    await expect(create).toBeEnabled();
    expect(submissions).toHaveLength(0);
    await create.click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]).toMatchObject({ name: proposal.name, engine: "codex", workspace: "" });
    await page.keyboard.press("Escape");
    const busRequests: unknown[] = [];
    await page.route("**/api/agent-buses", route => {
      if (route.request().method() !== "POST") return route.continue();
      busRequests.push(route.request().postDataJSON());
      return route.fulfill({ json: { name: workflow.name } });
    });
    await input.fill("帮我用 alpha 和 beta 起草一个审稿工作流");
    await input.press("Enter");
    const reviewWorkflow = page.locator("article").getByRole("button", { name: "审阅工作流草案", exact: true });
    await expect(reviewWorkflow).toBeVisible();
    expect(turns.at(-1)?.turnInstructions).toContain('"botId":"beta"');
    await reviewWorkflow.click();
    const confirm = page.getByRole("button", { name: "确认并保存", exact: true });
    await expect(confirm).toBeEnabled();
    expect(busRequests).toHaveLength(0);
    await confirm.click();
    await expect(page.getByRole("status").filter({ hasText: "未自动运行" })).toBeVisible();
    expect(busRequests).toHaveLength(1);
    expect(submissions).toHaveLength(1);
  } finally { await setup.dispose(); }
});

for (const engine of ["codex", "claude", "deepseek"] as const) test(engine + " skill selection preserves text around the caret and does not consume slash commands or IME", async ({ page }) => {
  const setup = await fixture(page, { engine, model: { codex: "gpt-6.1-sol", claude: "sonnet", deepseek: "deepseek-flash" }[engine], effort: "" });
  try {
    const entries = ["explain", "grill", "hidden"].map(name => ({ id: name, kind: "skill", name, description: "", scope: "user", source: "test", status: name === "hidden" ? "disabled" : "discovered" }));
    await page.route(`**/api/bots/alpha/capabilities?conversationId=${setup.direct.id}`, route => route.fulfill({ json: { generatedAt: new Date().toISOString(), engine, workspace: null, runtime: "unverified", coverage: "partial", entries, sources: [], warnings: [] } }));
    await selectConversation(page, setup.direct.title);
    const input = page.getByLabel("消息", { exact: true });
    const menu = page.getByRole("listbox", { name: "选择技能" });
    await expect(menu).toHaveCount(0);
    await input.fill("$ me");
    await input.press("Home");
    await input.press("ArrowRight");
    await expect(menu.getByRole("option")).toHaveText(["$explain", "$grill"]);
    const [menuBox, inputBox] = await Promise.all([menu.boundingBox(), input.boundingBox()]);
    expect(menuBox!.y + menuBox!.height).toBeLessThan(inputBox!.y);
    await input.press("ArrowDown");
    await expect(menu.getByRole("option", { name: "$grill", exact: true })).toHaveAttribute("aria-selected", "true");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(input).toHaveValue("$ me");
    await input.press("Enter");
    await expect(input).toHaveValue("$grill me");
    await expect(page.locator(".composer-skill-highlight mark")).toHaveText("$grill");
    await expect(menu).toHaveCount(0);
    expect(setup.calls()).toBe(0);
    await input.fill("$");
    await expect(menu).toBeVisible();
    await input.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(input).toHaveValue("$");
    await input.press("g");
    await menu.getByRole("option", { name: "$grill", exact: true }).click();
    await expect(input).toHaveValue("$grill ");
    await expect(input).toBeFocused();
    await input.fill("/");
    await expect(page.getByRole("group", { name: "查看命令" })).toBeVisible();
    await expect(menu).toHaveCount(0);
  } finally { await setup.dispose(); }
});

test("skill picker uses the conversation engine and project rather than the Bot defaults", async ({ page }) => {
  const setup = await fixture(page);
  try {
    const workspacePath = path.join(setup.root, "project");
    const folder = path.join(workspacePath, ".claude/skills/switch-proof");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "SKILL.md"), "---\nname: switch-proof\ndescription: Local test skill\n---\nTest body\n");
    const direct = await setup.hub.store.createConversation("owner", ["alpha"], "Claude project", "project-chat", { execution: { engine: "claude" }, workspacePath });
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, direct.title);
    const input = page.getByLabel("消息", { exact: true });
    await input.fill("$switch");
    const option = page.getByRole("option", { name: "$switch-proof", exact: true });
    await expect(option).toBeVisible();
    await option.click();
    await expect(input).toHaveValue("$switch-proof ");
    expect(setup.calls()).toBe(0);
  } finally { await setup.dispose(); }
});

test("a hidden skill picker does not consume Enter", async ({ page }) => {
  const setup = await fixture(page);
  try {
    await page.route(`**/api/bots/alpha/capabilities?conversationId=${setup.direct.id}`, route => route.fulfill({ json: {
      generatedAt: new Date().toISOString(), engine: "codex", workspace: null, runtime: "unverified", coverage: "partial",
      entries: [{ id: "grill", kind: "skill", name: "grill", description: "", scope: "user", source: "test", status: "discovered" }], sources: [], warnings: [],
    } }));
    await selectConversation(page, setup.direct.title);
    const input = page.getByLabel("消息", { exact: true });
    await input.fill("$g");
    const menu = page.getByRole("listbox", { name: "选择技能", includeHidden: true });
    await expect(menu.getByRole("option")).toHaveText("$grill");
    await menu.evaluate(element => { element.dataset.noSpace = "true"; });
    await expect(menu).toBeHidden();
    await input.press("Enter");
    await expect.poll(setup.calls).toBe(1);
    await expect(input).toHaveValue("");
  } finally { await setup.dispose(); }
});

async function expectControlsBesideSend(page: Page) {
  const toolbar = page.locator(".host-workspace:not([hidden]) .composer-toolbar");
  const geometry = await toolbar.evaluate(node => {
    const group = node.querySelector(".composer-model-controls")!;
    const action = node.querySelector<HTMLElement>(":is(.send-button,.composer-stop)")!;
    const bounds = group.getBoundingClientRect(), send = action.getBoundingClientRect();
    return { adjacent: group.nextElementSibling === action,
      gap: send.left - bounds.right, centerOffset: bounds.top + bounds.height / 2 - (send.top + send.height / 2),
      fits: node.scrollWidth <= node.clientWidth };
  });
  expect(geometry.adjacent).toBe(true);
  expect(geometry.gap).toBeGreaterThanOrEqual(0);expect(geometry.gap).toBeLessThanOrEqual(14);
  expect(Math.abs(geometry.centerOffset)).toBeLessThanOrEqual(1);expect(geometry.fits).toBe(true);
}

test("desktop composer model and effort save through shared settings and retain the draft",async({page},info)=>{
  const f=await fixture(page);
  try {
    await selectConversation(page,f.direct.title);
    await page.getByLabel("消息",{exact:true}).fill("保留输入中的草稿");
    const model=controls(page).getByRole("button",{name:/^模型设置：/});
    const effort=controls(page).getByRole("button",{name:/^思考强度：/});
    await expect(model).toHaveAccessibleName(/gpt-6\.1-sol/);
    await expect(effort).toHaveAccessibleName(/high/);
    await expect(model).toHaveText("gpt-6.1-sol");await expect(effort).toHaveText("high");
    for(const theme of ["light","dark","cli"]) {
      await page.evaluate(({theme,palette})=>{document.documentElement.dataset.theme=theme==="dark"?"dark":"light";document.documentElement.dataset.palette=theme==="cli"?theme:palette;},{theme,palette:DEFAULT_PALETTE});
      await page.locator(".host-workspace:not([hidden]) .composer").screenshot({path:info.outputPath(`composer-${theme}.png`),animations:"disabled"});
      await expectControlsBesideSend(page);
    }
    for (const width of [900, 761]) {
      await page.setViewportSize({width,height:900});
      await expect(model).toBeVisible();await expect(effort).toBeVisible();
      await expectControlsBesideSend(page);
      await expect(page.getByRole("button",{name:"发送消息",exact:true})).toBeInViewport();
    }
    await page.setViewportSize({width:1360,height:900});
    await model.click();
    const modelMenu=page.getByRole("group",{name:"快捷选择模型",exact:true});
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(modelMenu).toContainText("alpha · 所有对话共用，下次任务生效");
    await modelMenu.getByRole("button",{name:/^gpt-6-luna /}).click();
    await expect(modelMenu).toHaveCount(0);
    await expect(model).toBeFocused();await expect(model).toHaveText("gpt-6-luna");await expect(effort).toHaveText("high");
    await effort.click();
    const effortMenu=page.getByRole("group",{name:"快捷选择思考强度",exact:true});
    await expect(effortMenu.getByRole("button",{name:"ultra",exact:true})).toHaveCount(0);
    await effortMenu.getByRole("button",{name:"max",exact:true}).click();
    await expect(effortMenu).toHaveCount(0);await expect(effort).toHaveText("max");
    await effort.click();
    await effortMenu.getByRole("button",{name:"low",exact:true}).click();
    await expect(effortMenu).toHaveCount(0);
    await expect(effort).toBeFocused();await expect(effort).toHaveText("low");
    await expect(page.getByLabel("消息",{exact:true})).toHaveValue("保留输入中的草稿");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna",effort:"low"});
    expect(await f.config("beta")).toMatchObject({model:"opus",effort:"high"});
    expect(await readFile(path.join(f.root,"alpha/session.json"),"utf8")).toBe("preserved-session");
    expect(f.calls()).toBe(0);expect(await f.hub.store.db.get("SELECT COUNT(*) AS count FROM messages")).toEqual({count:0});
    await page.reload();await waitForClientOnline(page);await selectConversation(page,f.direct.title);
    await expect(model).toHaveText("gpt-6-luna");await expect(effort).toHaveText("low");
    await expect(page.getByLabel("消息",{exact:true})).toHaveValue("保留输入中的草稿");
    const run=await f.hub.store.publishBotMessage("alpha",{conversationId:f.direct.id,status:"streaming",blocks:[{type:"text",text:"正在处理"}]});
    await expect(page.locator(".host-workspace:not([hidden]) .composer-stop")).toHaveCount(0);
    await expect(page.locator(".host-workspace:not([hidden]) .send-button")).toBeEnabled();
    await expectControlsBesideSend(page);
    await page.getByLabel("消息",{exact:true}).fill("");
    await expect(page.locator(".host-workspace:not([hidden]) .composer-stop")).toBeVisible();
    await expect(page.locator(".host-workspace:not([hidden]) .send-button")).toHaveCount(0);
    await expectControlsBesideSend(page);
    await f.hub.store.publishBotMessage("alpha",{id:run.id,conversationId:f.direct.id,status:"complete",blocks:[{type:"text",text:"处理完成"}]});
    await expect(page.locator(".host-workspace:not([hidden]) .composer-stop")).toHaveCount(0);
    await page.setViewportSize({width:390,height:844});await expect(page.locator(".composer-model-controls")).toHaveCount(0);
    await page.setViewportSize({width:1360,height:900});await selectConversation(page,f.direct.title);
    await f.gateways[0]!.disconnect();await expect(model).toBeDisabled();await expect(effort).toBeDisabled();
    await f.hub.store.db.run("INSERT INTO bot_grants(user_id,bot_id) VALUES(?,?)",["owner","beta"]);
    await f.hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    await page.reload();await waitForClientOnline(page);await selectConversation(page,f.other.title);
    await expect(model).toBeDisabled();await expect(effort).toBeDisabled();await expect(model).toHaveAttribute("title","仅拥有者可修改 Bot 设置");
  }finally{await f.dispose();}
});

test("group controls target the chosen Bot and ADHD omits composer model controls",async({page},info)=>{
  const f=await fixture(page);
  try {
    await selectConversation(page,f.group.title);await expect(controls(page)).toHaveCount(0);
    const recipients=page.locator(".host-workspace:not([hidden]) .composer-recipients");
    await recipients.click();await page.getByRole("group",{name:"回复的 Bot",exact:true}).getByRole("checkbox",{name:"beta",exact:true}).click();await recipients.click();
    await expect(controls(page).getByRole("button",{name:/^模型设置：/})).toHaveText("opus");
    await page.getByLabel("消息", { exact: true }).fill("@alpha，请看这里");
    await expect(controls(page).getByRole("button", { name: /^模型设置：/ })).toHaveText("gpt-6.1-sol");
    await page.getByLabel("消息", { exact: true }).fill("");
    await expect(controls(page).getByRole("button", { name: /^模型设置：/ })).toHaveText("opus");
    await controls(page).getByRole("button",{name:/^思考强度：/}).click();
    const menu=page.getByRole("group",{name:"快捷选择思考强度",exact:true});await expect(menu).toContainText("beta · 所有对话共用，下次任务生效");
    await menu.getByRole("button",{name:"max",exact:true}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({effort:"high"});expect(await f.config("beta")).toMatchObject({effort:"max"});
    await recipients.click();await page.getByRole("group",{name:"回复的 Bot",exact:true}).getByRole("checkbox",{name:"alpha",exact:true}).click();await recipients.click();
    await expect(controls(page)).toHaveCount(0);
    const panes=[f.direct,f.other];
    for(let i=0;i<4;i++)panes.push(await f.hub.store.createConversation("owner",["alpha"],`布局窗口 ${i+1}`,`layout-${i}`));
    await page.reload();await waitForClientOnline(page);
    await openAdhdBoard(page);
    for(const chat of panes)await page.getByRole("checkbox",{name:`加入面板：测试主机 · ${chat.title}`,exact:true}).check();
    await page.getByLabel("ADHD 每行窗口数").selectOption("6");
    const first=page.locator(`.adhd-card[data-pane-conversation="${f.direct.id}"]`),second=page.locator(`.adhd-card[data-pane-conversation="${f.other.id}"]`);
    await first.locator(".composer textarea").fill("窗口自己的草稿");
    await expect(page.locator(".adhd-card")).toHaveCount(6);
    expect((await first.boundingBox())!.width).toBeLessThanOrEqual(310);
    expect(await page.locator(".adhd-grid").evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(" ").length)).toBe(6);
    for(const card of [first,second]) {
      await expect(card.locator(".composer-model-controls")).toHaveCount(0);
      await expect(card.locator(".send-button")).toBeInViewport();
      expect(await card.locator(".composer").evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    }
    await expect(page.locator(".adhd-card .composer-model-controls")).toHaveCount(0);
    await expect(first.locator(".composer textarea")).toHaveValue("窗口自己的草稿");
    await first.locator(".composer").screenshot({path:info.outputPath("adhd-composer.png"),animations:"disabled"});
    await page.getByRole("button",{name:"返回聊天",exact:true}).click();
    await selectConversation(page,f.direct.title);
    await expect(controls(page).getByRole("button",{name:/^模型设置：/})).toHaveText("gpt-6.1-sol");
    await expectControlsBesideSend(page);
    await expect(page.getByLabel("消息",{exact:true})).toHaveValue("窗口自己的草稿");
    expect(f.calls()).toBe(0);
  }finally{await f.dispose();}
});


test("quick menus clamp to small windows, support keyboard and reset incompatible effort atomically", async ({page}, info) => {
  const f=await fixture(page, {engine:"codex",model:"gpt-6-astra",effort:"ultra"});
  try {
    await selectConversation(page,f.direct.title);
    await page.setViewportSize({width:900,height:500});
    const model=controls(page).getByRole("button",{name:/^模型设置：/});
    const effort=controls(page).getByRole("button",{name:/^思考强度：/});
    await model.click();
    const menu=page.getByRole("group",{name:"快捷选择模型",exact:true});
    await expect(menu.getByRole("button",{name:/^gpt-6-astra /})).toBeFocused();
    const bounds=await menu.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(8);expect(bounds!.y).toBeGreaterThanOrEqual(8);
    expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(892);expect(bounds!.y+bounds!.height).toBeLessThanOrEqual(492);
    await page.keyboard.press("Escape");await expect(menu).toHaveCount(0);await expect(model).toBeFocused();
    await model.click();
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();
    await expect(menu).toHaveCount(0);await expect(model).toHaveText("gpt-6-luna");await expect(effort).toHaveText("跟随默认");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna"});expect((await f.config("alpha")).effort).toBeUndefined();
    await effort.click();
    const levels=page.getByRole("group",{name:"快捷选择思考强度",exact:true});
    await expect(levels.getByRole("button")).toHaveText(["跟随默认","low","medium","high","xhigh","max"]);
    await page.keyboard.press("End");await expect(levels.getByRole("button",{name:"max",exact:true})).toBeFocused();
    await page.keyboard.press("Enter");await expect(levels).toHaveCount(0);await expect(effort).toHaveText("max");
    await page.setViewportSize({width:1200,height:820});
    for (const theme of ["light","dark","cli"]) {
      await page.evaluate(({theme,palette})=>{document.documentElement.dataset.theme=theme==="dark"?"dark":"light";document.documentElement.dataset.palette=theme==="cli"?theme:palette;},{theme,palette:DEFAULT_PALETTE});
      await effort.click();await expect(levels.getByRole("button",{name:"max",exact:true})).toBeFocused();
      await page.screenshot({path:info.outputPath(`quick-effort-${theme}.png`),animations:"disabled"});
      await page.keyboard.press("Escape");
    }
    await page.evaluate(({palette})=>{document.documentElement.dataset.theme="light";document.documentElement.dataset.palette=palette;},{palette:DEFAULT_PALETTE});
    await model.click();await expect(menu.getByRole("button",{name:/^gpt-6-luna /})).toBeFocused();
    await page.screenshot({path:info.outputPath("quick-model-light.png"),animations:"disabled"});
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna",effort:"max"});
  } finally {await f.dispose();}
});

test("quick settings hold saves, block uncertain retries, and reread revision conflicts", async ({page}) => {
  const f=await fixture(page);
  try {
    await selectConversation(page,f.direct.title);
    const model=controls(page).getByRole("button",{name:/^模型设置：/}), effort=controls(page).getByRole("button",{name:/^思考强度：/});
    const menu=page.getByRole("group",{name:"快捷选择模型",exact:true});
    let writes=0, release: (()=>void)|undefined;
    const held=new Promise<void>(resolve=>{release=resolve;});
    await page.route("**/api/bots/alpha/model",async route=>{
      if(route.request().method()==="PUT") {writes++;await held;await route.abort("failed");} else await route.continue();
    });
    await model.click();await menu.getByRole("button",{name:/^gpt-6-luna /}).click();
    await expect(menu.getByRole("status")).toHaveText("保存中…");await expect(effort).toBeDisabled();
    await page.keyboard.press("Escape");await expect(menu).toBeVisible();
    release!();await expect(menu.getByRole("alert")).toContainText("未能确认设置结果");expect(writes).toBe(1);
    await expect(menu.getByRole("button",{name:/^gpt-6-sol /})).toBeDisabled();await expect(model).toHaveText("gpt-6.1-sol");
    await page.unroute("**/api/bots/alpha/model");
    await menu.getByRole("button",{name:"重新读取",exact:true}).click();await expect(menu.getByRole("button",{name:/^gpt-6-sol /})).toBeEnabled();
    await writeFile(path.join(f.root,"alpha/config.json"),JSON.stringify({...await f.config("alpha"),effort:"low"}));
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();await expect(menu.getByRole("alert")).toContainText("其他设备或本机已修改设置");
    await menu.getByRole("button",{name:"重新读取",exact:true}).click();
    await menu.getByRole("button",{name:/^gpt-6-luna /}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6-luna",effort:"low"});
    await model.click();await selectConversation(page,f.other.title);await expect(menu).toHaveCount(0);
    await expect(model).toHaveText("opus");expect(f.calls()).toBe(0);
  } finally {await f.dispose();}
});

for (const spec of [
  {engine:"claude",model:"claude-opus-5-5[1m]",effort:"xhigh",levels:["跟随默认","low","medium","high","xhigh","max"]},
  {engine:"kimi",model:"kimi-for-coding",effort:"high",levels:["跟随默认","low","high","max"]},
  {engine:"deepseek",model:"fixture/deepseek-v4-pro",effort:"high",levels:["跟随默认","关闭推理（off）","low","medium","high"]},
  {engine:"antigravity",model:"gemini-3.8-flash-high",effort:"",levels:["low","medium","high"]},
] as const) test(`quick effort uses ${spec.engine} model capabilities`,async({page})=>{
  const previous=process.env.ANTIGRAVITY_EXECUTABLE;
  if(spec.engine==="antigravity")process.env.ANTIGRAVITY_EXECUTABLE=path.resolve("../tests/fixtures/agy-models.mjs");
  const f=await fixture(page,spec);
  const deepSeekKeys = ["TAROBOT_MODEL_DISCOVERY", "DSH_EXECUTABLE", "DSH_HOME", "DSH_FIXTURE_CATALOG"] as const;
  const previousDeepSeek = deepSeekKeys.map(key => process.env[key]);
  try {
    if (spec.engine === "deepseek") {
      // Exercise native-shaped discovery through the real Gateway. The fixture
      // accepts only session/modelCatalog, so no model turn can be submitted.
      process.env.TAROBOT_MODEL_DISCOVERY = "1";
      process.env.DSH_EXECUTABLE = path.resolve("../tests/fixtures/deepseek-models.mjs");
      process.env.DSH_HOME = path.join(f.root, "dsh");
      process.env.DSH_FIXTURE_CATALOG = path.join(f.root, "catalog.json");
      await mkdir(process.env.DSH_HOME); await mkdir(path.join(f.root, "alpha", "workspace"));
      await writeFile(process.env.DSH_FIXTURE_CATALOG, JSON.stringify({ default: { provider: "fixture", model: "deepseek-v4-pro", reasoningEffort: "high" }, groups: [{ id: "fixture", models: [{ id: "deepseek-v4-pro", name: "DeepSeek fixture", reasoning: { efforts: ["off", "low", "medium", "high"].map(id => ({ id })) } }] }], routableProviders: ["fixture"], failures: [] }));
    }
    await selectConversation(page,f.direct.title);
    const effort=controls(page).getByRole("button",{name:/^思考强度：/});await effort.click();
    const menu=page.getByRole("group",{name:"快捷选择思考强度",exact:true});
    await expect(menu.getByRole("button")).toHaveText([...spec.levels]);
    // Merely opening the preset does not turn its implicit effort into an override.
    expect((await f.config("alpha")).model).toBe(spec.model);expect((await f.config("alpha")).effort).toBe(spec.effort || undefined);
    await menu.getByRole("button",{name:"low",exact:true}).click();await expect(menu).toHaveCount(0);
    expect(await f.config("alpha")).toMatchObject({model:spec.engine==="antigravity"?"gemini-3.8-flash-low":spec.model,effort:"low"});
    await effort.click();await expect(menu.getByRole("button",{name:"low",exact:true})).toHaveAttribute("aria-pressed","true");
    await page.keyboard.press("Escape");
    if(spec.engine==="antigravity") {
      await controls(page).getByRole("button",{name:/^模型设置：/}).click();
      await page.getByRole("group",{name:"快捷选择模型",exact:true}).getByRole("button",{name:/^GPT-OSS 120B /}).click();
      await expect(controls(page).getByRole("button",{name:/^模型设置：/})).toHaveText("gpt-oss-120b-medium");
      await effort.click();await expect(menu.getByRole("button")).toHaveText(["medium"]);
      expect(await f.config("alpha")).toMatchObject({model:"gpt-oss-120b-medium",effort:"medium"});
    }
    expect(f.calls()).toBe(0);expect(await readFile(path.join(f.root,"alpha/session.json"),"utf8")).toBe("preserved-session");
  } finally {await f.dispose();if(previous===undefined)delete process.env.ANTIGRAVITY_EXECUTABLE;else process.env.ANTIGRAVITY_EXECUTABLE=previous;deepSeekKeys.forEach((key, index) => { const value = previousDeepSeek[index]; if (value === undefined) delete process.env[key]; else process.env[key] = value; });}
});
