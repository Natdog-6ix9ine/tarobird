import { test, expect, type Page } from "@playwright/test";
import { deviceCapabilityMarkerKey, DEVICE_CAPABILITIES_MIGRATED_KEY, migrateLegacyDeviceCapabilitiesInTransaction, resolveInteractiveDecisionDeviceInTransaction } from "../../src/hub/local-controller.js";
import { parsePairingLink } from "../src/pairing-link.js";
import { noviceNetworkFixture } from "./fixtures/novice-network.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { openSettings } from "./fixtures/settings.js";
import { mobileHome, openWorkspacePage, waitForClientOnline } from "./fixtures/mobile.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { WORKSPACE_PAIRING_PROOF_PATH, WORKSPACE_PAIRING_SUBMIT_PATH } from "../../src/client-protocol/workspace-pairing-transport.js";

test.use({ serviceWorkers: "block" });

test("the phone network shortcut opens even when the selected host's network authorization expires", async ({ browser }) => {
  const fixture = await noviceNetworkFixture(undefined, { workspace: "家庭工作室" });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN", serviceWorkers: "block" });
  const phone = await context.newPage();
  try {
    await phone.goto(fixture.phoneOrigin + "__novice?phone=1");
    await phone.getByRole("button", { name: "粘贴连接信息", exact: true }).tap();
    await phone.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite());
    await phone.getByRole("button", { name: "使用配对信息", exact: true }).tap();
    await phone.getByRole("button", { name: "配对此设备", exact: true }).tap();
    await fixture.approveWorkspace(await phone.getByLabel("配对码", { exact: true }).innerText());
    await expect(phone.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    await waitForClientOnline(phone);
    await mobileHome(phone).getByRole("button", { name: "我的", exact: true }).tap();
    const entry = mobileHome(phone).getByRole("button", { name: "网络与连接", exact: true });
    await entry.tap();
    const network = phone.getByRole("dialog", { name: "网络与连接", exact: true });
    await expect(network).toBeInViewport();
    await expect(network).toContainText("家庭工作室");
    await network.getByRole("button", { name: "关闭网络快捷操作", exact: true }).tap();
    await expect(entry).toBeInViewport();
    await phone.evaluate(async () => {
      const modulePath = "/src/host-registry.ts", { HostRegistry } = await import(modulePath);
      const registry = new HostRegistry();
      try {
        const host = (await registry.list())[0];
        if (!host?.networkId) throw new Error("The phone has no saved network");
        await registry.blockNetworkHost(host.id, host.networkId, host.registrationId);
      } finally { registry.close(); }
    });
    await expect(mobileHome(phone)).toContainText("这是已停用连接的本机历史。历史和草稿保留。");
    await entry.tap();
    await expect(network).toContainText("网络授权已失效");
    await expect(network.getByRole("button", { name: "加入网络", exact: true })).toBeVisible();
    await network.getByRole("button", { name: "全部网络设置", exact: true }).tap();
    const settings = phone.getByRole("region", { name: "网络与设备", exact: true });
    const expired = settings.getByRole("region", { name: "设备", exact: true }).getByRole("button", { name: /授权已失效/ });
    await expired.tap();
    await phone.getByRole("dialog").getByRole("button", { name: "历史记录与清理", exact: true }).tap();
    const cleanup = phone.getByRole("dialog", { name: "历史记录与清理", exact: true });
    await expect(cleanup.getByRole("button", { name: "查看历史记录", exact: true })).toBeVisible();
    await expect(cleanup.getByRole("button", { name: "从此设备移除", exact: true })).toBeVisible();
  } finally { await context.close(); await fixture.close(); }
});

for (const outcome of ["lost receipt", "definitive rejection"] as const) test(`verified workspace routes handle a ${outcome} on the first route`, async ({ page }) => {
  const fixture = await noviceNetworkFixture(undefined, { workspace: "家庭工作室", alternateCoordinatorRoute: true });
  const submitted: string[] = [];
  let firstCode: string | undefined;
  try {
    await page.route(`**/__novice/proxy/3${WORKSPACE_PAIRING_PROOF_PATH}?*`, async route => {
      await new Promise(resolve => setTimeout(resolve, 350)); // Make the primary route finish verification first.
      await route.continue();
    });
    await page.route(`**/__novice/proxy/*${WORKSPACE_PAIRING_SUBMIT_PATH}`, async route => {
      const path = new URL(route.request().url()).pathname;
      submitted.push(path);
      expect(route.request().postDataJSON()).toMatchObject({ ciphertext: expect.any(String) });
      if (path.includes("/proxy/3/")) { await route.continue(); return; }
      if (outcome === "definitive rejection") { await route.fulfill({ status: 403, body: "Fixture rejection" }); return; }
      const admission = await route.fetch();
      expect(admission.status()).toBe(201);
      firstCode = (await admission.json()).code;
      await route.fulfill({ status: 502, body: "Fixture lost the committed response" });
    });
    await page.goto(fixture.phoneOrigin + "__novice?phone=1");
    await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await page.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite());
    await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    if (outcome === "lost receipt") {
      await expect(page.getByLabel("配对码", { exact: true })).toHaveText(/^\d{8}$/);
      await expect(page.getByLabel("配对码", { exact: true })).toHaveText(firstCode!);
      expect(submitted).toEqual([`/__novice/proxy/0${WORKSPACE_PAIRING_SUBMIT_PATH}`, `/__novice/proxy/3${WORKSPACE_PAIRING_SUBMIT_PATH}`]);
    } else {
      await expect(page.getByText("配对请求失败", { exact: true })).toBeVisible();
      await expect(page.getByLabel("配对码", { exact: true })).toHaveCount(0);
      expect(submitted).toEqual([`/__novice/proxy/0${WORKSPACE_PAIRING_SUBMIT_PATH}`]);
    }
  } finally { await page.close(); await fixture.close(); }
});

test("the desktop and first phone can both invite after the phone joins a workspace", async ({ page, browser }) => {
  test.setTimeout(100_000);
  const fixture = await noviceNetworkFixture(), coordinator = fixture.hubs[1]!;
  const contexts = await Promise.all([1, 2].map(() => browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" })));
  const [first, second] = await Promise.all(contexts.map(context => context.newPage()));
  try {
    const existingRoute = (await fixture.hubs[0]!.network.view()).host.routes[0]!;
    await fixture.mutate(1, { operation: "routes", networkId: "", routes: [{ ...existingRoute, url: coordinator.url }] });
    const tailscaleHost = "100.64.0.1";
    coordinator.managedListeners = () => [{ host: tailscaleHost, port: 8443, listening: true, authority: existingRoute.certificateAuthority }];
    for (const phone of [first!, second!]) await phone.route(`https://${tailscaleHost}:8443/**`, route => route.abort());
    await page.goto(fixture.origin + "__novice");
    await page.getByRole("button", { name: "开始连接", exact: true }).click();
    await expect(page.getByRole("heading", { name: "加入网络", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "扫描连接二维码", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "暂不加入，使用本机", exact: true }).click();
    await waitForClientOnline(page);
    expect((await coordinator.network.view()).membership).toBeUndefined();
    await clickAppAction(page, "网络与连接");
    const quick = page.locator("dialog.network-shortcuts");
    await expect(quick.getByRole("button", { name: "加入网络", exact: true })).toBeVisible();
    await expect(quick.getByRole("button", { name: "邀请设备", exact: true })).toHaveCount(0);
    await expect(quick).toBeVisible();
    await quick.getByRole("button", { name: "创建网络", exact: true }).click();
    const creation = page.getByRole("dialog", { name: "创建网络", exact: true });
    await creation.getByLabel("网络名称", { exact: true }).fill("家庭工作室");
    const share = creation.getByRole("checkbox", { name: "共享本机 Agent", exact: true });
    await expect(share).toBeChecked();
    await share.uncheck();
    await creation.getByRole("button", { name: "创建网络", exact: true }).click();
    await expect.poll(async () => (await coordinator.network.view()).host.workspaceSharing).toBe(false);

    async function enroll(owner: Page, phone: Page, name: string, rejoining = false) {
      const wizard = owner.getByRole("dialog", { name: "邀请设备", exact: true });
      await expect(wizard.getByRole("region", { name: "网络邀请", exact: true })).toContainText("家庭工作室");
      await expect(wizard.getByRole("img", { name: "连接二维码", exact: true })).toBeVisible();
      await expect(wizard.getByText("主机身份信息", { exact: true })).toHaveCount(0);
      await expect(wizard.getByRole("button", { name: "显示邀请二维码", exact: true })).toHaveCount(0);
      await owner.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
        value: { writeText: async (text: string) => { Object.assign(window, { wizardCopiedInvitation: text }); } } }));
      await wizard.getByRole("button", { name: "复制连接信息", exact: true }).click();
      const link = await owner.evaluate(() => (window as unknown as { wizardCopiedInvitation: string }).wizardCopiedInvitation);
      const parsed = parsePairingLink(link);
      expect(parsed).toMatchObject({
        v: 2, workspace: { authorityKey: coordinator.auth.publicKey, networkName: "家庭工作室" },
        routes: expect.arrayContaining([
          expect.objectContaining({ name: "Direct", url: coordinator.url }),
          expect.objectContaining({ name: "Tailscale", url: `https://${tailscaleHost}:8443` }),
        ]),
      });

      if (rejoining) await phone.getByRole("dialog", { name: "网络与连接", exact: true }).getByRole("button", { name: "加入网络", exact: true }).click();
      else await phone.goto(fixture.phoneOrigin + "__novice?phone=1");
      await phone.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
      await phone.getByLabel("配对信息", { exact: true }).fill(link);
      await phone.getByRole("button", { name: "使用配对信息", exact: true }).click();
      await expect(phone.getByText("网络「家庭工作室」", { exact: true })).toBeVisible();
      await expect(phone.getByRole("checkbox", { name: "共享本机 Agent", exact: true })).toHaveCount(0);
      const deviceName = phone.getByLabel("设备名称", { exact: true });
      if (rejoining) await expect(deviceName).toHaveValue(name);
      else await deviceName.fill(name);
      if ("directJoin" in parsed && parsed.directJoin) {
        await phone.getByRole("button", { name: "加入网络", exact: true }).click();
        await expect(phone.locator(".host-workspace:not([hidden]) .connection-pill.online")).toBeAttached({ timeout: 20_000 });
        await waitForClientOnline(phone);
        return;
      }
      await phone.getByRole("button", { name: "配对此设备", exact: true }).click();
      const code = await phone.getByLabel("配对码", { exact: true }).innerText();
      expect(code).toMatch(/^\d{8}$/);
      await wizard.getByLabel("新设备配对码", { exact: true }).fill(code);
      await wizard.getByRole("button", { name: "确认配对", exact: true }).click();
      const review = wizard.getByRole("region", { name: "核对工作室授权", exact: true });
      await expect(review).toContainText("家庭工作室");
      await expect(review).toContainText(name);
      await expect(phone.getByLabel("配对码", { exact: true })).toHaveText(code);
      await wizard.getByRole("button", { name: "授权访问工作室", exact: true }).click();
      await expect(phone.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
      await waitForClientOnline(phone);
    }

    const overview = page.locator("section.network-manager:not(.network-shortcuts)");
    await overview.getByRole("button", { name: "返回", exact: true }).click();
    await page.getByRole("button", { name: /^工作台：/ }).filter({ visible: true }).click();
    const menu = page.getByRole("group", { name: "工作台", exact: true });
    await expect(menu.getByRole("button", { name: /^(设备与网络|连接状态与线路|连接另一台主机)$/ })).toHaveCount(0);
    await menu.getByRole("button", { name: "网络与连接", exact: true }).click();
    await expect(quick).toContainText("家庭工作室");
    await expect(quick.getByRole("button", { name: "重新连接", exact: true })).toHaveCount(0);
    await quick.getByRole("button", { name: "全部网络设置", exact: true }).click();
    const desktopSettings = page.getByRole("dialog", { name: "设置", exact: true });
    const desktopNetwork = desktopSettings.getByRole("region", { name: "网络与设备", exact: true });
    await expect(desktopNetwork).toContainText("家庭工作室");
    await expect(desktopSettings.getByRole("button", { name: /^网络与设备/ })).toHaveAttribute("aria-current", "page");
    await expect(desktopSettings.getByRole("button", { name: /^设备与安全/ })).toHaveCount(0);
    const dissolve = desktopNetwork.getByRole("button", { name: "解散网络", exact: true });
    await expect(dissolve).toBeEnabled();
    expect(await dissolve.evaluate(button => !!(button.closest("footer")?.previousElementSibling?.matches(".network-members")))).toBe(true);
    await dissolve.click();
    const confirmation = page.getByRole("dialog", { name: "解散「家庭工作室」？", exact: true });
    const confirmDissolve = confirmation.getByRole("button", { name: "解散网络", exact: true });
    await expect(confirmDissolve).toBeEnabled();
    await expect(confirmation.getByRole("button", { name: "返回", exact: true })).toHaveCount(0);
    await confirmation.getByRole("button", { name: "关闭解散确认", exact: true }).click();
    await desktopSettings.getByRole("button", { name: "关闭设置", exact: true }).click();
    await clickAppAction(page, "网络与连接");
    await quick.getByRole("button", { name: "邀请设备", exact: true }).click();
    await enroll(page, first!, "第一台手机");

    await mobileHome(first!).getByRole("button", { name: "我的", exact: true }).click();
    await expect(mobileHome(first!).getByRole("heading", { name: "运行 Bot 的电脑", exact: true })).toHaveCount(0);
    await mobileHome(first!).getByRole("button", { name: "设置", exact: true }).click();
    const settings = first!.getByRole("dialog", { name: "设置", exact: true });
    const networkEntry = settings.getByRole("button", { name: /^网络与设备/ });
    await networkEntry.click();
    const network = settings.getByRole("region", { name: "网络与设备", exact: true });
    await settings.getByRole("button", { name: "返回设置分类", exact: true }).click();
    await expect(settings).toBeVisible();
    await networkEntry.click();
    await expect(network.getByRole("button", { name: "创建网络", exact: true })).toHaveCount(0);
    await expect(network.getByRole("button", { name: "扫码加入", exact: true })).toHaveCount(0);
    await expect(network.getByRole("button", { name: "输入配对码确认", exact: true })).toHaveCount(0);
    await expect(network.getByRole("button", { name: /^(访问设备|此设备的连接)$/ })).toHaveCount(0);
    const db = coordinator.store.db;
    const phone = await db.get<{ id: string; user_id: string }>("SELECT id,user_id FROM devices WHERE name=?", ["第一台手机"]);
    expect(phone).toBeDefined();
    await db.serial(async () => {
      await db.run("DELETE FROM meta WHERE key IN (?,?)", [deviceCapabilityMarkerKey(phone!.id), DEVICE_CAPABILITIES_MIGRATED_KEY]);
      await migrateLegacyDeviceCapabilitiesInTransaction(db, Date.now());
    });
    const eligible = () => db.serial(() => resolveInteractiveDecisionDeviceInTransaction(db, phone!.id, phone!.user_id));
    expect(await eligible()).toBeUndefined();
    await network.getByRole("button", { name: "验证此设备的审批权限", exact: true }).click({ timeout: 6000 });
    const decisionCode = network.getByLabel("审批验证码", { exact: true });
    await expect(decisionCode).toHaveText(/^\d{8}$/);
    expect(await eligible()).toBeUndefined();
    await page.getByRole("dialog", { name: "邀请设备", exact: true }).getByRole("button", { name: /^(完成|返回网络与连接)$/ }).click();
    await clickAppAction(page, "网络与连接");
    await quick.getByRole("button", { name: "全部网络设置", exact: true }).click();
    await desktopNetwork.getByRole("button", { name: "为其他设备验证审批权限", exact: true }).click();
    await desktopNetwork.getByLabel("其他设备的审批验证码", { exact: true }).fill(await decisionCode.innerText());
    await desktopNetwork.getByRole("button", { name: "确认授予审批权限", exact: true }).click();
    await expect(desktopNetwork.getByText("已恢复该设备的审批权限。", { exact: true })).toBeVisible();
    expect(await eligible()).toMatchObject({ deviceId: phone!.id });
    await desktopSettings.getByRole("button", { name: "关闭设置", exact: true }).click();

    const devices = network.getByRole("region", { name: "设备", exact: true });
    const firstDevice = devices.getByRole("button", { name: /第一台手机/ });
    await expect(firstDevice.getByText("已连接", { exact: true })).toHaveAttribute("data-tone", "ok");
    await firstDevice.click();
    const firstDetail = first!.getByRole("dialog", { name: "第一台手机", exact: true });
    await expect(firstDetail.getByRole("checkbox", { name: /共享本机|作为主机加入网络/ })).toHaveCount(0);
    // Phone access devices do not expose a local Agent sharing toggle (GLOSSARY).
    await expect(firstDetail.getByRole("heading", { name: "第一台手机", exact: true })).toBeVisible();
    await firstDetail.getByRole("button", { name: "返回设备列表", exact: true }).click();

    const hostName = (await coordinator.profile.read()).name;
    const hostRow = devices.getByRole("button").filter({ hasText: hostName });
    await expect(hostRow).toHaveCount(1);
    let addressReads = 0;
    first!.on("request", request => {
      if (/\/api\/network\/(host-routes|workspace-routes)$/.test(new URL(request.url()).pathname)) addressReads++;
    });
    await hostRow.click();
    const host = first!.getByRole("dialog", { name: hostName, exact: true });
    await expect(host.getByRole("region", { name: "连接地址", exact: true })).toContainText(coordinator.url);
    await expect(host.getByRole("combobox", { name: "选择地址", exact: true })).toHaveCount(0);
    expect(addressReads).toBe(0);
    await host.getByRole("button", { name: "编辑地址", exact: true }).click();
    const addresses = host.getByRole("combobox", { name: "选择地址", exact: true });
    await expect(addresses.locator("option").first()).toHaveText("添加地址");
    await expect(addresses.getByRole("option", { name: coordinator.url, exact: true })).toHaveCount(1);
    await expect(addresses.getByRole("option", { name: `https://${tailscaleHost}:8443`, exact: true })).toHaveCount(1);
    await expect.poll(() => addressReads).toBeGreaterThan(0);
    await host.getByRole("button", { name: "取消", exact: true }).click();
    await expect(host.getByRole("button", { name: "从此设备移除", exact: true })).toHaveCount(0);
    await host.getByRole("button", { name: "返回网络与设备", exact: true }).click();
    await network.getByRole("button", { name: "邀请设备", exact: true }).click();
    const phoneInvite = first!.getByRole("dialog", { name: "邀请设备", exact: true });
    await expect(phoneInvite.getByRole("img", { name: "连接二维码", exact: true })).toBeVisible();
    await phoneInvite.getByRole("button", { name: "返回网络与连接", exact: true }).click();

    await clickAppAction(page, "网络与连接");
    await quick.getByRole("button", { name: "邀请设备", exact: true }).click();
    await enroll(page, second!, "第二台手机");
    const secondPhoneRow = devices.getByRole("button", { name: /第二台手机/ });
    await expect(secondPhoneRow).toBeVisible();
    await expect(secondPhoneRow.locator(".network-member-status")).toHaveCount(0);
    await devices.getByRole("button", { name: /第二台手机/ }).click();
    const pausedDetail = first!.getByRole("dialog", { name: "第二台手机", exact: true });
    const revoke = pausedDetail.getByRole("button", { name: "踢出网络", exact: true });
    await expect(revoke).toBeEnabled();
    await revoke.click();
    await first!.getByRole("dialog", { name: "踢出此设备？", exact: true }).getByRole("button", { name: "踢出网络", exact: true }).click();
    await expect(pausedDetail).toHaveCount(0);
    await expect(devices.getByRole("button", { name: /第二台手机/ })).toHaveCount(0);
    await expect(devices.getByText("已撤销记录", { exact: true })).toHaveCount(0);
    await openWorkspacePage(second!, "网络与连接");
    const revokedNetwork = second!.getByRole("dialog", { name: "网络与连接", exact: true });
    await expect(revokedNetwork).toContainText("尚未加入网络");
    await expect(revokedNetwork).not.toContainText("家庭工作室");
    const records = await coordinator.store.devices("owner");
    expect(records.find(device => device.name === "第二台手机")?.revoked).toBe(1);
    expect(records.find(device => device.name === "第一台手机")?.revoked).toBe(0);
    await expect(network.getByRole("button", { name: "解散网络", exact: true })).toHaveCount(0);
    await page.getByRole("dialog", { name: "邀请设备", exact: true }).getByRole("button", { name: /^(完成|返回网络与连接)$/ }).click();
    await clickAppAction(page, "网络与连接");
    await quick.getByRole("button", { name: "邀请设备", exact: true }).click();
    await enroll(page, second!, "第二台手机", true);
    await expect(devices.getByRole("button", { name: /第二台手机/ })).toHaveCount(1);

    await openWorkspacePage(second!, "设置");
    const secondSettings = second!.getByRole("dialog", { name: "设置", exact: true });
    await secondSettings.getByRole("button", { name: /^网络与设备/ }).click();
    await secondSettings.getByRole("button", { name: "退出网络", exact: true }).click();
    const leave = second!.getByRole("dialog", { name: "退出网络？", exact: true });
    await leave.getByRole("button", { name: "退出网络", exact: true }).click();
    await expect(leave).toHaveCount(0);
    await expect(devices.getByRole("button", { name: /第二台手机/ })).toHaveCount(0, { timeout: 20_000 });

    await page.getByRole("dialog", { name: "邀请设备", exact: true }).getByRole("button", { name: /^(完成|返回网络与连接)$/ }).click();
    await clickAppAction(page, "网络与连接");
    await quick.getByRole("button", { name: "全部网络设置", exact: true }).click();
    await desktopNetwork.getByRole("button", { name: "解散网络", exact: true }).click();
    await confirmation.getByRole("button", { name: "解散网络", exact: true }).click();
    await expect.poll(async () => (await coordinator.network.view()).sync).toBe("standalone");
  } finally { await Promise.all(contexts.map(context => context.close())); await page.close(); await fixture.close(); }
});

test("a replacement direct invitation joins without a pairing code", async ({ page }) => {
  const fixture = await noviceNetworkFixture(undefined, { workspace: "家庭网络" });
  const [coordinator] = fixture.hubs;
  try {
    const submissions = "**/__novice/proxy/*/api/pair";
    await page.route(submissions, route => route.fulfill({ status: 400, json: { error: "pairing_invite_expired" } }));
    await page.goto(fixture.origin + "__novice");
    await page.getByRole("button", { name: "开始连接", exact: true }).click();
    const pasteInvite = async () => {
      await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
      await page.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite(0, true));
      await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    };
    await pasteInvite();
    await page.getByRole("button", { name: "加入网络", exact: true }).click();
    await expect(page.getByRole("button", { name: "扫描新的连接码", exact: true })).toBeVisible();
    await page.unroute(submissions);
    await pasteInvite();
    await expect.poll(async () => (await coordinator!.network.view()).membership!.manifest.devices.some(device => device.workspaceInvite)).toBe(true);
    await expect(page.getByLabel("配对码", { exact: true })).toHaveCount(0);
  } finally { await page.close(); await fixture.close(); }
});

test("a fresh network invite replaces an expired desktop connection from a former coordinator", async ({ page }) => {
  const fixture = await noviceNetworkFixture(undefined, { workspace: "家庭网络" });
  const [coordinator, local] = fixture.hubs;
  try {
    await page.goto(fixture.origin + "__novice");
    await page.getByRole("button", { name: "开始连接", exact: true }).click();
    const invitation = await fixture.workspaceInvite(0, true);
    const previous = await page.evaluate(async ({ key, formerKey, routes }) => {
      const registryPath = "/src/host-registry.ts", identityPath = "/src/identity.ts";
      const { HostRegistry } = await import(registryPath);
      const { createIdentity } = await import(identityPath);
      const registry = new HostRegistry();
      try {
        const identity = await createIdentity("Previous device", routes);
        const host = await registry.add({ ...identity, hubPublicKey: key }, "Old connection");
        await registry.networkMetadata(host.id, "former-network", formerKey);
        await registry.blockNetworkHost(host.id, "former-network", host.registrationId);
        const { cache } = await registry.open(host.id);
        try { await cache.saveDraft("fixture-chat", "Unsent draft"); }
        finally { cache.close(); }
        return { registrationId: host.registrationId, deviceId: host.deviceId };
      } finally { registry.close(); }
    }, { key: coordinator!.auth.publicKey, formerKey: local!.auth.publicKey, routes: parsePairingLink(invitation)!.routes });

    await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await page.getByLabel("配对信息", { exact: true }).fill(invitation);
    await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    await page.getByRole("checkbox", { name: "共享本机 Agent", exact: true }).check();
    await page.getByRole("button", { name: "加入网络", exact: true }).click();
    await expect.poll(async () => {
      if (await page.getByText(/请先在「此设备的连接」移除此旧连接/).isVisible()) return "old connection blocked re-pairing";
      return (await local!.network.view()).sync;
    }, { timeout: 16_000 }).toBe("current");
    const preserved = await page.evaluate(async ({ registrationId, key }) => {
      const registryPath = "/src/host-registry.ts";
      const { HostRegistry } = await import(registryPath);
      const registry = new HostRegistry();
      try {
        const active = (await registry.list()).find(host => host.publicKey === key);
        const { cache } = await registry.openRetired(registrationId, { readOnly: true });
        try { return { deviceId: active?.deviceId, draft: await cache.draft("fixture-chat") }; }
        finally { cache.close(); }
      } finally { registry.close(); }
    }, { registrationId: previous.registrationId, key: coordinator!.auth.publicKey });
    expect(preserved.deviceId).toBeTruthy();
    expect(preserved.deviceId).not.toBe(previous.deviceId);
    expect(preserved.draft).toBe("Unsent draft");
  } finally { await page.close(); await fixture.close(); }
});

for (const scenario of ["no restart needed", "restart declined", "multiple local routes"] as const) test(`one-click network join can share a desktop (${scenario})`, async ({ page }) => {
  const restartRequired = scenario === "restart declined";
  const fixture = await noviceNetworkFixture(undefined, { workspace: "家庭网络", restartRequired, multipleLocalRoutes: scenario === "multiple local routes" });
  const [coordinator, newcomer] = fixture.hubs;
  try {
    await page.goto(fixture.origin + "__novice");
    await page.getByRole("button", { name: "开始连接", exact: true }).click();
    await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await page.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite(0, true));
    await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    const share = page.getByRole("checkbox", { name: "共享本机 Agent", exact: true });
    await expect(share).not.toBeChecked();
    await share.check();
    await expect(page.getByRole("button", { name: "准备连接", exact: true })).toHaveCount(0);
    let confirmations = 0;
    page.on("dialog", async dialog => { confirmations++; if (confirmations === 1) await dialog.dismiss(); else await dialog.accept(); });
    const join = page.getByRole("button", { name: "加入网络", exact: true });
    await join.click();
    if (restartRequired) {
      await expect.poll(() => confirmations).toBe(1);
      await expect(join).toBeEnabled();
      expect((await newcomer!.network.view()).host.routes).toEqual([]);
      expect((await coordinator!.network.view()).membership!.manifest.hosts).toHaveLength(1);
      await share.uncheck();
      await join.click();
      await expect.poll(async () => (await coordinator!.network.view()).membership!.manifest.devices.some(device => device.workspaceInvite)).toBe(true);
      expect((await coordinator!.network.view()).membership!.manifest.hosts).toHaveLength(1);
      await page.getByRole("button", { name: "设置", exact: true }).filter({ visible: true }).click();
      await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: /^网络与设备/ }).click();
      const deviceName = (await newcomer!.profile.read()).name;
      await page.getByRole("region", { name: "设备", exact: true }).getByRole("button").filter({ hasText: deviceName }).click();
      const settings = page.getByRole("region", { name: "共享本机 Agent", exact: true }).filter({ visible: true });
      await settings.getByRole("button", { name: "共享本机", exact: true }).click();
      await expect.poll(async () => (await newcomer!.network.view()).host.workspaceSharing, { timeout: 20_000 }).toBe(true);
      await expect(settings.getByRole("checkbox", { name: "共享本机 Agent", exact: true })).toBeChecked();
      expect(confirmations).toBe(2);
    } else {
      await expect.poll(async () => (await newcomer!.network.view()).host.workspaceSharing, { timeout: 20_000 }).toBe(true);
      expect((await newcomer!.network.view()).host.routes.map(route => route.url)).toEqual([newcomer!.url]);
      await expect.poll(async () => (await coordinator!.network.view()).membership!.manifest.hosts.find(host => host.publicKey === newcomer!.auth.publicKey)?.state).toBe("active");
      expect(confirmations).toBe(0);
    }
  } finally { await page.close(); await fixture.close(); }
});

for (const mode of ["share", "cancel"] as const) test(`a new desktop can ${mode === "share" ? "share, pause and rejoin the workspace with the same Host identity" : "pair as a device after cancelling listener restart"}`, async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = await noviceNetworkFixture(undefined, { workspace: "家庭工作室", restartRequired: mode === "cancel" });
  const [coordinator, newcomer] = fixture.hubs;
  try {
    if (mode === "share") await page.clock.install();
    const link = await fixture.workspaceInvite();
    await page.goto(fixture.origin + "__novice");
    await page.getByRole("button", { name: "开始连接", exact: true }).click();
    await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await page.getByLabel("配对信息", { exact: true }).fill(link);
    await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
    const share = page.getByRole("checkbox", { name: "共享本机 Agent", exact: true });
    await expect(share).toBeEnabled();
    await expect(share).not.toBeChecked();
    await share.check();
    let confirmations = 0;
    page.on("dialog", async dialog => { confirmations++; await dialog.dismiss(); });
    await expect(page.getByRole("group", { name: "选择连接方式" })).toHaveCount(0);
    await page.getByRole("button", { name: "准备连接", exact: true }).click();
    if (mode === "share") {
      await expect.poll(async () => (await newcomer!.network.view()).host.routes.length).toBe(1);
      expect(confirmations).toBe(0);
    } else {
      await expect.poll(() => confirmations).toBe(1);
      expect((await newcomer!.network.view()).host.routes).toEqual([]);
    }
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    const code = await page.getByLabel("配对码", { exact: true }).innerText();
    await expect(page.getByText("在发送邀请的设备上打开「网络与连接 → 邀请设备」，输入下方 8 位配对码并确认。")).toBeVisible();
    await page.getByText("其他确认方式", { exact: true }).click();
    await expect(page.getByText(`tarobird devices review ${code}`, { exact: false })).toContainText("--review-digest");
    const review = await fixture.approveWorkspace(code);
    expect(review.sharing?.proposal.host.publicKey).toBe(mode === "share" ? newcomer!.auth.publicKey : undefined);
    await expect(page.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    if (mode === "share") {
      await expect.poll(async () => (await newcomer!.network.view()).host.workspaceSharing).toBe(true);
      const manager = page.locator("section.network-manager:not(.network-shortcuts)");
      if (!await manager.isVisible()) {
        await clickAppAction(page, "网络与连接");
        await page.locator("dialog.network-shortcuts").getByRole("button", { name: "全部网络设置", exact: true }).click();
      }
      const hostName = (await newcomer!.profile.read()).name;
      const newcomerRow = manager.getByRole("region", { name: "设备", exact: true }).getByRole("button").filter({ hasText: hostName });
      await expect(newcomerRow).toHaveCount(1);
      await newcomerRow.click();
      const host = page.getByRole("dialog", { name: hostName, exact: true });
      const setting = host.getByRole("checkbox", { name: "共享本机 Agent", exact: true });
      await expect(setting).toBeChecked();
      await setting.uncheck();
      await expect.poll(async () => (await coordinator!.network.view()).membership!.manifest.hosts.find(host => host.publicKey === newcomer!.auth.publicKey)?.workspaceSharing).toBe(false);
      await expect(setting).not.toBeChecked();
      await setting.check();
      await expect.poll(async () => (await newcomer!.network.view()).host.workspaceSharing).toBe(true);
      await expect(setting).toBeChecked();
      expect(confirmations).toBe(0);
      await host.getByRole("button", { name: "返回网络与设备", exact: true }).click();

      const earlier = (await newcomer!.network.view()).host.workspaceAdmission!.nonce;
      const networkId = (await coordinator!.network.view()).membership!.manifest.id;
      await fixture.mutate(0, { operation: "remove", networkId, publicKey: newcomer!.auth.publicKey, expectedState: "active", expectedAdmissionNonce: earlier });
      await expect.poll(async () => (await newcomer!.network.view()).sync).toBe("removed");

      const fresh = await fixture.workspaceInvite();
      await manager.getByRole("button", { name: /^(扫码加入|加入网络)$/ }).click();
      await expect(page.getByRole("heading", { name: "加入网络", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
      await page.getByLabel("配对信息", { exact: true }).fill(fresh);
      await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
      await expect(share).toBeEnabled();
      await expect(share).not.toBeChecked();
      await share.check();
      await page.getByRole("button", { name: "配对此设备", exact: true }).click();
      const expiredCode = await page.getByLabel("配对码", { exact: true }).innerText();
      const expired = await fixture.reviewWorkspace(expiredCode);
      await fixture.expireWorkspacePairing(expiredCode);
      await page.clock.fastForward(5 * 60_000 + 2000);
      await expect(page.getByText("配对码已过期，请扫描新的限时连接码。").first()).toBeVisible();
      await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
      await page.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite());
      await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
      await expect(page.getByLabel("配对码", { exact: true })).not.toHaveText(expiredCode);
      const replacementCode = await page.getByLabel("配对码", { exact: true }).innerText();
      const replacement = await fixture.approveWorkspace(replacementCode);
      expect(replacement.deviceId).toBe(expired.deviceId);
      expect(replacement.sharing?.proposal.nonce).not.toBe(expired.sharing?.proposal.nonce);
      expect(replacement.deviceId).not.toBe(review.deviceId);
      expect(replacement.sharing?.proposal.host.publicKey).toBe(newcomer!.auth.publicKey);
      await expect(page.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 30_000 });
      await expect.poll(async () => (await newcomer!.network.view()).host, { timeout: 20_000 }).toMatchObject({ state: "active", revoked: false, workspaceSharing: true });
      expect((await newcomer!.network.view()).host.workspaceAdmission?.nonce).not.toBe(earlier);
    } else expect((await newcomer!.network.view()).sync).toBe("standalone");
    expect((await coordinator!.network.view()).membership!.manifest.devices).toContainEqual(expect.objectContaining({ id: review.deviceId, workspaceInvite: true, revoked: mode === "share" }));
  } finally { await page.close(); await fixture.close(); }
});

for (const ownerWidth of [390, 1360]) test(`invitation survives moving the owner wizard to approval before a new device submits (${ownerWidth}px owner)`, async ({ page, browser }, info) => {
  test.setTimeout(90_000);
  // Real disposable HTTPS Hubs behind the existing browser transport fixture:
  // no fake owner API, capability, invitation, enrollment or approval response.
  const fixture = await noviceNetworkFixture();
  const secondContext = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  const second = await secondContext.newPage();
  const hub = fixture.hubs[0]!;
  let pairPosts = 0;
  second.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/api/pair")) pairPosts++; });
  try {
    await page.setViewportSize({ width: ownerWidth, height: 900 });
    await page.goto(fixture.phoneOrigin + "__novice?phone=1");
    await page.getByLabel("设备名称", { exact: true }).fill("邀请管理设备");
    await page.getByLabel("Hub 地址", { exact: true }).fill(hub.url);
    await preparePairing(page, hub);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await expect(page.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    await waitForClientOnline(page);
    await openSettings(page, "devices");
    await page.getByRole("button", { name: "添加设备", exact: true }).click();
    await expect(page.getByRole("img", { name: "连接二维码", exact: true })).toBeVisible();
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: async (text: string) => { Object.assign(window, { wizardCopiedInvitation: text }); } } }));
    await page.getByRole("button", { name: "复制连接信息", exact: true }).click();
    const link = await page.evaluate(() => (window as unknown as { wizardCopiedInvitation: string }).wizardCopiedInvitation);
    const payload = parsePairingLink(link);
    expect(payload.kind).toBe("connect");
    expect(payload.kind === "connect" && payload.invite).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await second.goto(fixture.phoneOrigin + "__novice?phone=1");
    await second.getByLabel("设备名称", { exact: true }).fill("稍后提交的新手机");
    await second.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await second.getByLabel("配对信息", { exact: true }).fill(link);
    await second.getByRole("button", { name: "使用配对信息", exact: true }).click();
    // The important ordering: importing/scanning is not yet a POST. The owner
    // changes wizard step while this invitation is still unused on the Host.
    expect(pairPosts).toBe(0);
    await page.getByRole("button", { name: "已扫码，输入配对码", exact: true }).click();
    await expect(page.getByLabel("新设备配对码", { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "连接二维码", exact: true })).toBeHidden();
    const admission = second.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/api/pair"));
    await second.getByRole("button", { name: "配对此设备", exact: true }).click();
    const response = await admission;
    expect(response.status()).toBe(201);
    const code = await second.getByLabel("配对码", { exact: true }).innerText();
    expect(code).toMatch(/^\d{8}$/);
    expect(pairPosts).toBe(1);
    await page.getByLabel("新设备配对码", { exact: true }).fill(code);
    await page.getByRole("button", { name: "确认配对", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /已在.+确认新设备/ })).toBeVisible();
    await expect(second.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    await waitForClientOnline(second);
    const registered = (await hub.store.devices("owner")).filter(device => device.name === "稍后提交的新手机");
    expect(registered).toHaveLength(1);
    expect(registered[0]?.revoked).toBe(0);
    await page.screenshot({ path: info.outputPath(`wizard-approval-owner-${ownerWidth}.png`) });
    await second.screenshot({ path: info.outputPath(`wizard-joined-phone-${ownerWidth}.png`) });
  } finally { await secondContext.close(); await page.close(); await fixture.close(); }
});
