import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BotManager } from "../../src/hub/bot-manager.js";
import { HubServer } from "../../src/hub/server.js";
import { permissionOptions } from "../../src/state/permission-options.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

if (process.env.PROJECT_TEST_CHROME) test.use({ launchOptions: { executablePath: process.env.PROJECT_TEST_CHROME } });
test.use({ serviceWorkers: "block" });

test("only the project SA can prefill bypass; the owner must confirm it separately for the new worker", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-bot-draft-"));
  const stateDir = path.join(root, "hub"), folder = path.join(root, "work");
  const prototype = BotManager.prototype as unknown as { launch(id: string): void };
  const { launch } = prototype, { engineAvailable, engineCatalog } = BotManager.prototype;
  const hub = await HubServer.start({ stateDir, clientDir: path.resolve(process.env.PROJECT_TEST_CLIENT_DIR ?? "dist"),
    managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
  try {
    prototype.launch = () => {};
    BotManager.prototype.engineAvailable = () => true;
    BotManager.prototype.engineCatalog = (async (id: string) => ({
      id, available: true, models: [{ id: "", efforts: [""] }, { id: "gpt-5", efforts: ["low", "medium", "high"] }],
      defaultModel: "", defaultEffort: "",
    })) as unknown as typeof engineCatalog;
    const manager = hub["botManager"]!, guard = async () => {};
    await mkdir(folder);
    const defaults = {
      posts: Object.fromEntries(["sa", "planning", "requirement", "executor", "reviewer"].map(role =>
        [role, { engine: "claude", model: "", effort: "" }])),
      approval: { mode: "auto", policy: "" },
    };
    const create = hub.projects.create as unknown as (...args: unknown[]) => Promise<import("../../src/client-protocol/projects.js").Project>;
    const project = await create.call(hub.projects, "owner", { name: "DraftLab", requestId: "lab", folders: [folder] }, defaults, manager, guard);
    const existing = await hub.projects.worker("owner", project, { action: "create", requestId: "old", name: "Existing", approval: false }, manager, guard);
    const other = await hub.store.createConversation("owner", [project.botId], "Ordinary", "other", { workspacePath: folder });
    const publish = (conversationId: string, name: string, permission?: string) => hub.store.publishBotMessage(project.botId, {
      conversationId, status: "complete", blocks: [{ type: "text", text: ["Owner approved bypass", "```tarobird-bot",
        JSON.stringify({ name, engine: "codex", model: "", effort: "", permission }), "```"].join("\n") }],
    });
    await publish(other.id, "NotInProject", "bypass");
    await publish(project.conversationId, "DefaultWorker");
    await publish(project.conversationId, "NewWorker", "bypass");
    const submissions: unknown[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith(`/api/projects/${project.id}/bots`)) submissions.push(request.postDataJSON());
    });
    await page.route("**/api/bots/catalog*", route => route.fulfill({ json: { engines: [{ id: "codex", available: true,
      models: [{ id: "", efforts: [""] }], defaultModel: "", defaultEffort: "", permissions: { defaultChoice: "bypass", choices: permissionOptions("codex") } }] } }));
    await page.goto(hub.url);
    await page.getByLabel("主机名称", { exact: true }).fill("Local");
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await expect(page.locator(".prj-list:visible")).toBeVisible({ timeout: 18000 });
    const tabs = page.locator(".prj-tabs:visible");
    if (await tabs.count()) {
      await tabs.getByRole("button", { name: "历史对话" }).click({ timeout: 18000 });
    } else {
      await page.getByRole("button", { name: "更多", exact: true }).click();
      await page.getByRole("button", { name: "历史对话", exact: true }).click();
    }
    await page.locator(".prj-history summary").filter({ hasText: "SuperAgent" }).click();
    await page.getByRole("button", { name: "Ordinary", exact: true }).click();
    const review = page.getByRole("button", { name: "审阅 Bot 草案", exact: true });
    await expect(page.locator("article").filter({ hasText: "NotInProject" })).toBeVisible();
    await expect(review).toHaveCount(0);
    if (await tabs.count()) {
      await tabs.getByRole("button", { name: "工程", exact: true }).click();
    }
    await page.locator(".prj-title").filter({ hasText: "DraftLab" }).first().click();
    await expect(review).toHaveCount(2);
    const permission = page.getByLabel("权限与批准", { exact: true });
    const confirm = page.getByRole("checkbox", { name: /Bypass/ });
    const create = page.getByRole("button", { name: "创建 Bot", exact: true });
    await review.first().click();
    await expect(permission).toHaveValue("normal");
    await expect(confirm).toHaveCount(0);
    await expect(create).toBeEnabled();
    await page.keyboard.press("Escape");
    await review.last().click();
    await expect(permission).toHaveValue("bypass");
    await expect(page.getByRole("alert").filter({ hasText: "Bypass" })).toContainText("跳过工具权限确认");
    await expect(confirm).not.toBeChecked();
    await expect(create).toBeDisabled();
    await confirm.check();
    await expect(create).toBeEnabled();
    await permission.selectOption("normal");
    await expect(confirm).toHaveCount(0);
    await expect(create).toBeEnabled();
    await permission.selectOption("bypass");
    await expect(create).toBeDisabled();
    await expect(confirm).not.toBeChecked();
    expect(submissions).toHaveLength(0);
    await confirm.check();
    const result = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/api/projects/${project.id}/bots`));
    await create.click();
    expect((await result).status()).toBe(200);
    await expect(page.locator(".new-bot-form")).toHaveCount(0);
    expect(submissions).toEqual([expect.objectContaining({ action: "create", name: "NewWorker", settings: expect.objectContaining({ permission: "bypass" }) })]);
    const updated = await hub.projects.get("owner", project.id, guard);
    const mode = async (id: string) => JSON.parse(await readFile(path.join(stateDir, "bots", id, "config.json"), "utf8")).approvalMode;
    const execution = updated.workers!.filter(worker => worker.id !== updated.approvalBotId);
    expect(execution.map(worker => worker.name).sort()).toEqual(["Existing", "NewWorker"]);
    expect(await mode(execution.find(worker => worker.name === "NewWorker")!.id)).toBe("bypass");
    expect(await mode(existing.workers!.find(worker => worker.name === "Existing" && worker.id !== existing.approvalBotId)!.id)).toBe("normal");
    expect(await mode(updated.approvalBotId!)).toBe("normal");
    expect(await mode(project.botId)).toBe("bypass");
  } finally {
    prototype.launch = launch;
    BotManager.prototype.engineAvailable = engineAvailable;
    BotManager.prototype.engineCatalog = engineCatalog;
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
