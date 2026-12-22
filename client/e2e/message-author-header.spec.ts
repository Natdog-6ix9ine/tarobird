import { preparePairing } from "./fixtures/pairing-invite.js";
import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { showDisconnectedBots, selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

test("single-assistant chats hide the reply author header while multi-bot groups keep it", async ({ page }, info) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  const root = await mkdtemp(path.join(os.tmpdir(), "author-header-"));
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await hub.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('alpha','助手甲','fixture-a',1),('beta','助手乙','fixture-b',1)");
    const direct = await hub.store.createConversation("owner", ["alpha"], "单独助手", "direct");
    const prompt = (await hub.store.sendMessage("owner", { conversationId: direct.id, clientMsgId: "ask", text: "直接对话的问题", attachments: [] })).message;
    const reply = await hub.store.publishBotMessage("alpha", { conversationId: direct.id, replyTo: prompt.id, blocks: [{ type: "text", text: "直接对话的回复。" }], status: "complete" });
    const group = await hub.store.createConversation("owner", ["alpha", "beta"], "多助手群聊", "group", { type: "group" });
    await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "group-ask", text: "群聊的问题", attachments: [] });
    await hub.store.publishBotMessage("alpha", { conversationId: group.id, blocks: [{ type: "text", text: "群聊里助手甲的回复。" }], status: "complete" });
    await hub.store.publishBotMessage("beta", { conversationId: group.id, blocks: [{ type: "text", text: "群聊里助手乙的回复。" }], status: "complete" });
    const soloGroup = await hub.store.createConversation("owner", ["alpha"], "单助手群聊", "solo-group", { type: "group" });
    await hub.store.publishBotMessage("alpha", { conversationId: soloGroup.id, blocks: [{ type: "text", text: "单助手群聊的回复。" }], status: "complete" });

    await page.goto(hub.url); await preparePairing(page, hub); await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" }); await showDisconnectedBots(page);
    await waitForClientOnline(page);
    await page.evaluate(() => { document.documentElement.dataset.palette = "mono"; document.documentElement.dataset.theme = "light"; });

    await selectConversation(page, direct.title);
    const botRow = page.locator(`[data-message-id="${reply.id}"]`), userRow = page.locator(`[data-message-id="${prompt.id}"]`);
    const author = botRow.locator(".message-meta > strong");
    await expect(botRow).toContainText("直接对话的回复。");
    // Author stays in the DOM for assistive technology, but no header is painted.
    await expect(author).toHaveText("助手甲");
    await expect(author).toBeHidden();
    await expect(botRow.locator(".message-meta > time")).toHaveCSS("opacity", "0");
    await expect(botRow.locator(".message-actions")).toHaveCSS("opacity", "0");
    // The timestamp joins the hover action row.
    await botRow.hover();
    await expect(botRow.locator(".message-actions")).toHaveCSS("opacity", "1");
    await expect(botRow.locator(".message-meta > time")).toHaveCSS("opacity", "1");
    const replySourceAction = botRow.locator(".message-actions").getByRole("button", { name: "查看回复对应的消息" });
    await expect(replySourceAction).toBeVisible();
    await replySourceAction.click();
    await expect(userRow).toHaveClass(/focused-message/);
    await page.mouse.move(1, 1);
    await expect(botRow.locator(".message-actions")).toHaveCSS("opacity", "0");
    await expect(botRow.locator(".message-meta > time")).toHaveCSS("opacity", "0");
    // User bubbles stay soft and right-aligned; assistant text has no bubble.
    expect(await userRow.locator(".message-blocks").evaluate(node => {
      const style = getComputedStyle(node), body = node.closest(".message-body")!.getBoundingClientRect(), box = node.getBoundingClientRect();
      return { radius: style.borderTopLeftRadius, background: style.backgroundColor, rightAligned: Math.abs(body.right - box.right) <= 1 };
    })).toMatchObject({ radius: "18px", rightAligned: true });
    expect(await userRow.locator(".message-blocks").evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    expect(await botRow.locator(".message-blocks").evaluate(node => {
      const style = getComputedStyle(node);
      return { radius: style.borderTopLeftRadius, background: style.backgroundColor, shadow: style.boxShadow };
    })).toEqual({ radius: "0px", background: "rgba(0, 0, 0, 0)", shadow: "none" });
    await page.mouse.move(1, 1);
    await page.screenshot({ path: info.outputPath("direct-reply-without-author-header.png"), animations: "disabled" });

    // Multi-bot groups keep the author header to tell replies apart.
    await selectConversation(page, group.title);
    await expect(page.locator(".message.bot .message-meta > strong")).toHaveText(["助手甲", "助手乙"]);
    await expect(page.locator(".message.bot .message-meta > strong").first()).toBeVisible();
    // A one-bot group is still a single-assistant conversation.
    await selectConversation(page, soloGroup.title);
    const soloAuthor = page.locator(".message.bot .message-meta > strong").first();
    await expect(soloAuthor).toHaveText("助手甲");
    await expect(soloAuthor).toBeHidden();
  } finally { await page.close(); await hub.close(); await rm(root, { recursive: true, force: true }); }
});
