import { chromium } from "@playwright/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.ts";
import { BotManager } from "../../src/hub/bot-manager.ts";
import { roleDefaults } from "../../tests/helpers/role-defaults.ts";
import { preparePairing } from "../e2e/fixtures/pairing-invite.ts";

process.env.TAROBOT_MODEL_DISCOVERY = "0";
const [dist = "dist", font = "ubuntu", repeats = "1"] = process.argv.slice(2);
if (!["ubuntu", "system"].includes(font) || !Number.isInteger(Number(repeats)) || Number(repeats) < 1) {
  throw new Error("Usage: node --import tsx scripts/measure-adhd-switch.mjs [dist] [ubuntu|system] [trials]");
}
const turns = Number(process.env.TURNS ?? 20);
const rows = Number(process.env.ROWS ?? 80);
const panes = Number(process.env.PANES ?? 2);
const root = await mkdtemp(path.join(os.tmpdir(), "tarobird-adhd-"));
const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve(dist),
  managedBots: { entrypoint: path.join(root, "unused.mjs"), env: { PATH: "" } } });
const { launch, engineAvailable } = BotManager.prototype;
const browser = await chromium.launch();

async function seed(index) {
  const folder = path.join(root, `sample-${index}`);
  await mkdir(folder);
  const { conversationId, botId } = await hub.projects.create("owner", { name: `工程 ${index}`, requestId: `bench_${index}`,
    folders: [folder] }, roleDefaults("claude"), hub.botManager, async () => {});
  for (let turn = 0; turn < turns; turn++) {
    const { message } = await hub.store.sendMessage("owner", { conversationId, clientMsgId: `query_${index}_${turn}`, text: `请核对第 ${turn} 次变更。`, attachments: [] });
    const paragraph = index % 2 ? "本轮检查涵盖渲染管线、滚动锚点、缓存淘汰和网络恢复。首先验证高亮代码的缩进与复制结果，再确认离线期间积压的通知按照时间顺序抵达。最后请记录复现步骤与性能瓶颈。"
      : "工程评审需要逐项核对数据结构、边界条件和错误处理。请确保背景任务结束时保留当前阅读位置，不要覆盖编辑中的草稿。每个窗口独立接收进度更新，并且允许用户查看完整日志。";
    const records = Array.from({ length: rows }, (_, order) => ({ order, turn, active: true, title: "交付验收与回归检查", changes: [1, 2, 3] }));
    const text = [`## 结果 ${index}-${turn}`, ...Array(6).fill(paragraph), ...(rows ? ["```json\n" + JSON.stringify(records, null, 2) + "\n```"] : []), `核对完成 ${index}-${turn}`].join("\n\n");
    const now = Date.now();
    await hub.store.publishBotMessage(botId, { conversationId, replyTo: message.id, status: "complete", blocks: [{ type: "card",
      elements: [{ type: "markdown", text: "已完成" }, { type: "markdown", id: "answer", text }],
      extra: { nativeRun: { version: 1, id: `run_${index}_${turn}`, revision: 3, phase: "done", startedAt: now - 5000, updatedAt: now,
        endedAt: now, count: 3, completed: 3, failed: 0, truncated: false } } }] });
  }
  return conversationId;
}

async function measure(ids, trial) {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  page.on("pageerror", error => console.error(error.message));
  page.setDefaultTimeout(15000);
  await page.goto(hub.url);
  await page.getByLabel("主机名称", { exact: true }).fill("Bench");
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.locator(".prj-totals:visible").waitFor();
  await page.evaluate(async ({ ids, font }) => {
    const db = await new Promise(resolve => { const request = indexedDB.open("tarocub-hosts-v1"); request.onsuccess = () => resolve(request.result); });
    const tx = db.transaction(["hosts", "meta"], "readwrite"), meta = tx.objectStore("meta");
    const hosts = tx.objectStore("hosts").getAll(), prefs = meta.get("preferences");
    hosts.onsuccess = () => {
      const [{ id: hostId, registrationId }] = hosts.result;
      meta.put(JSON.stringify({ version: 1, columns: 2, panes: ids.map(conversationId => ({ hostId, registrationId, conversationId })) }), "adhd-board-v1");
    };
    prefs.onsuccess = () => meta.put(JSON.stringify({ ...JSON.parse(prefs.result ?? "{}"), appFont: font }), "preferences");
    localStorage.setItem("tarocub-appearance", JSON.stringify({ appFont: font }));
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    db.close();
  }, { ids, font });
  await page.reload();
  await page.locator(".prj-totals:visible").waitFor();
  const tab = page.getByRole("button", { name: "ADHD", exact: true });
  await tab.waitFor();
  await page.waitForTimeout(1000);
  await page.evaluate(async () => { await document.fonts.ready; performance.setResourceTimingBufferSize(2000); });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(item => [item.name, item.value]));
  const events = [];
  if (process.env.TRACE) {
    cdp.on("Tracing.dataCollected", batch => events.push(...batch.value));
    await cdp.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing,v8,disabled-by-default-devtools.timeline,disabled-by-default-v8.cpu_profiler" });
  }
  await tab.evaluate(button => button.addEventListener("click", () => {
    performance.mark("adhd-click");
    function frame() {
      if (performance.getEntriesByName("adhd-end").length) return;
      performance.mark("adhd-frame");
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }, { capture: true, once: true }));
  const before = await metrics();
  await tab.click();
  const data = await page.evaluate(async ({ panes, turns, rows }) => {
    const start = performance.getEntriesByName("adhd-click")[0].startTime;
    const tasks = [];
    const observer = new PerformanceObserver(list => tasks.push(...list.getEntries().filter(task => task.startTime + task.duration >= start)));
    observer.observe({ type: "longtask", buffered: true });
    let interactive, stable, last, settled;
    while (performance.now() - start < 12000) {
      await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
      const now = performance.now();
      const cards = Array.from(document.querySelectorAll(".adhd-card"));
      if (cards.length !== panes || !cards.every((card, index) => {
        const input = card.querySelector(".composer textarea:not(:disabled)");
        const tail = Array.from(card.querySelectorAll(".message.bot")).at(-1);
        if (!input || !tail || !tail.textContent.includes(`核对完成 ${index}-${turns - 1}`)) return false;
        const scroll = card.querySelector(".message-scroll");
        if (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 2) return false;
        const box = input.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === input;
      })) { last = undefined; continue; }
      const state = cards.map(card => { const el = card.querySelector(".message-scroll"); return [el.scrollHeight, el.scrollTop, el.clientHeight].join(":"); }).join(",");
      if (last) interactive ??= performance.mark("adhd-ready").startTime - start;
      if (last !== state || document.fonts.status !== "loaded" || document.querySelector(".adhd-card .markdown-pending") ||
          (rows && cards.some(card => !card.querySelector("pre code"))) || tasks.some(task => task.startTime + task.duration > stable)) stable = now;
      last = state;
      if (now - stable > 350) { settled = Math.max(stable - start, interactive); break; }
    }
    observer.disconnect();
    performance.mark("adhd-end");
    if (!settled) throw new Error("Board did not settle at the latest reply with all composers reachable");
    const frames = performance.getEntriesByName("adhd-frame").map(entry => entry.startTime);
    const gap = Math.max(...frames.map((time, index) => time - (frames[index - 1] ?? start)));
    const all = performance.getEntriesByType("resource");
    const resources = all.filter(entry => entry.startTime >= start);
    return { font: document.documentElement.dataset.font ?? "legacy", interactive: Math.round(interactive), settled: Math.round(settled), gap: Math.round(gap),
      tasks: tasks.map(task => [Math.round(task.startTime - start), task.duration]), fonts: resources.filter(entry => entry.name.includes(".woff")).length,
      startupFonts: all.filter(entry => entry.startTime < start && entry.name.includes(".woff")).length,
      journals: resources.filter(entry => /\/run\?/.test(entry.name)).length,
      chunks: resources.filter(entry => entry.name.includes("/AdhdBoard-")).length, messages: document.querySelectorAll(".adhd-card .message").length,
      codeNodes: document.querySelectorAll(".adhd-card pre *").length };
  }, { panes, turns, rows });
  const after = await metrics();
  if (process.env.TRACE) {
    const done = new Promise(resolve => cdp.once("Tracing.tracingComplete", resolve));
    await cdp.send("Tracing.end");
    await done;
    await writeFile(`${process.env.TRACE}-${trial}.json`, JSON.stringify({ traceEvents: events }));
  }
  if (data.font !== "legacy" && data.font !== font) throw new Error(`Expected ${font}, got ${data.font}`);
  for (const card of await page.locator(".adhd-card").all()) {
    const input = card.locator(".composer textarea");
    await input.fill("编辑草稿");
    if (await input.inputValue() !== "编辑草稿") throw new Error("Composer input lost");
    if (rows) {
      const code = card.locator(".message.bot").last().locator("pre code");
      if (!await code.locator(".hljs-attr").count() || JSON.parse(await code.textContent()).length !== rows) throw new Error("Incomplete JSON");
    }
  }
  const ms = name => Math.round(1000 * (after[name] - before[name]));
  console.log(JSON.stringify({ trial, ...data, layout: ms("LayoutDuration"), style: ms("RecalcStyleDuration"), script: ms("ScriptDuration") }));
  if (data.gap > 100 || data.tasks.some(([, duration]) => duration > 100)) process.exitCode = 1;
  await page.close();
}

try {
  BotManager.prototype.launch = () => {};
  BotManager.prototype.engineAvailable = () => true;
  const ids = [];
  for (let index = 0; index < panes; index++) ids.push(await seed(index));
  for (let trial = 1; trial <= Number(repeats); trial++) await measure(ids, trial);
} finally {
  BotManager.prototype.launch = launch;
  BotManager.prototype.engineAvailable = engineAvailable;
  await browser.close();
  await hub.close();
  await rm(root, { recursive: true, force: true });
}
