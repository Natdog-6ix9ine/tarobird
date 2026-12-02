import { expect, test } from "@playwright/test";
import { noviceNetworkFixture } from "./fixtures/novice-network.js";
import { openWorkspacePage } from "./fixtures/mobile.js";

for (const sameCoordinator of [false, true]) test("a phone can leave an offline network and join " + (sameCoordinator ? "the same coordinator again" : "another network"), async ({ browser }) => {
  test.setTimeout(180_000);
  const oldName = "离线测试网络", newName = "新测试网络";
  const fixture = await noviceNetworkFixture(undefined, { workspace: oldName });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN", serviceWorkers: "block",
  });
  const phone = await context.newPage();
  let coordinatorOffline = false, holdRevocation = false;
  await phone.route("**/__novice/proxy/0/**", route => coordinatorOffline || holdRevocation && route.request().url().endsWith("/api/devices/revoke")
    ? route.abort("internetdisconnected") : route.continue());
  await phone.routeWebSocket("**/__novice/proxy/0/ws", socket => {
    if (coordinatorOffline) void socket.close();
    else socket.connectToServer();
  });
  const pair = async (index: number) => {
    await phone.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await phone.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite(index));
    await phone.getByRole("button", { name: "使用配对信息", exact: true }).click();
    await phone.getByRole("button", { name: "配对此设备", exact: true }).click();
    return fixture.approveWorkspace(await phone.getByLabel("配对码", { exact: true }).innerText(), index);
  };
  const shortcuts = phone.getByRole("dialog", { name: "网络与连接", exact: true });
  try {
    const [first, second] = fixture.hubs;
    const route = (await first!.network.view()).host.routes[0]!;
    await fixture.mutate(1, { operation: "routes", networkId: "", routes: [{ ...route, url: second!.url }] });
    await fixture.mutate(1, { operation: "create-workspace", name: newName });
    await phone.goto(fixture.phoneOrigin + "__novice?phone=1");
    const oldGrant = await pair(0);
    await expect(phone.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    // Seeing the directory once ensures the next launch has a verified cache.
    await openWorkspacePage(phone, "网络与连接");
    await expect(shortcuts).toContainText(oldName, { timeout: 20_000 });
    coordinatorOffline = true;
    await phone.reload();
    await openWorkspacePage(phone, "网络与连接");
    await expect(shortcuts).toContainText(oldName);
    await shortcuts.getByRole("button", { name: "全部网络设置", exact: true }).click();

    const settings = phone.getByRole("dialog", { name: "设置", exact: true });
    const network = settings.getByRole("region", { name: "网络与设备", exact: true });
    await network.getByRole("button", { name: "退出网络", exact: true }).click();
    const confirm = phone.getByRole("dialog", { name: "退出网络？", exact: true });
    await expect(confirm).toContainText("本机会立即退出");
    await confirm.getByRole("button", { name: "退出网络", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    expect((await first!.store.devices("owner")).find(device => device.id === oldGrant.deviceId)?.revoked).toBe(0);

    await phone.reload();
    await phone.getByRole("button", { name: "加入网络", exact: true }).filter({ visible: true }).click();
    if (sameCoordinator) { coordinatorOffline = false; holdRevocation = true; }
    const replacement = await pair(sameCoordinator ? 0 : 1);
    await expect(phone.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    await openWorkspacePage(phone, "网络与连接");
    const joined = sameCoordinator ? oldName : newName;
    await expect(shortcuts).toContainText(joined);
    if (!sameCoordinator) await expect(shortcuts).not.toContainText(oldName);

    coordinatorOffline = false; holdRevocation = false;
    await phone.reload();
    await expect.poll(async () => (await first!.store.devices("owner")).find(device => device.id === oldGrant.deviceId)?.revoked,
      { timeout: 25_000 }).toBe(1);
    await openWorkspacePage(phone, "网络与连接");
    await expect(shortcuts).toContainText(joined);
    if (sameCoordinator) expect((await first!.store.devices("owner")).find(device => device.id === replacement.deviceId)?.revoked).toBe(0);
  } finally {
    await context.close();
    await fixture.close();
  }
});

for (const missesDissolution of [false, true]) test("a phone can scan the same coordinator's new network " + (missesDissolution ? "without receiving the dissolution notice" : "after automatically leaving"), async ({ browser }) => {
  test.setTimeout(140_000);
  const oldName = "待解散网络", newName = "重建后的网络", phoneName = "测试手机";
  const fixture = await noviceNetworkFixture(undefined, { workspace: oldName });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN", serviceWorkers: "block",
  });
  const phone = await context.newPage();
  const shortcuts = phone.getByRole("dialog", { name: "网络与连接", exact: true });
  let holdSocket = false;
  await phone.routeWebSocket("**/__novice/proxy/0/ws", socket => {
    if (holdSocket) void socket.close(); else socket.connectToServer();
  });
  const scan = async () => {
    await phone.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
    await phone.getByLabel("配对信息", { exact: true }).fill(await fixture.workspaceInvite());
    await phone.getByRole("button", { name: "使用配对信息", exact: true }).click();
  };
  const approve = async () => {
    await phone.getByRole("button", { name: "配对此设备", exact: true }).click();
    return fixture.approveWorkspace(await phone.getByLabel("配对码", { exact: true }).innerText());
  };
  try {
    const host = fixture.hubs[0]!;
    await phone.goto(fixture.phoneOrigin + "__novice?phone=1");
    await scan();
    await phone.getByLabel("设备名称", { exact: true }).fill(phoneName);
    const previous = await approve();
    await expect(phone.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    await openWorkspacePage(phone, "网络与连接");
    await expect(shortcuts).toContainText(oldName, { timeout: 20_000 });

    await phone.evaluate(async () => {
      const module = "/src/host-registry.ts", { HostRegistry } = await import(module);
      const registry = new HostRegistry();
      try {
        const [old] = await registry.list();
        const { cache } = await registry.open(old.id);
        try {
          await cache.saveConversations([{ id: "archived_fixture_chat", type: "direct", title: "旧连接中的私聊",
            ownerId: "owner", botIds: ["offline_fixture_bot"], archived: false, createdAt: Date.now() }]);
          await cache.saveDraft("archived_fixture_chat", "保存在旧连接里的草稿");
        } finally { cache.close(); }
      } finally { registry.close(); }
    });
    const original = (await host.network.view()).membership!.manifest.id;
    if (missesDissolution) {
      holdSocket = true;
      await phone.reload();
      await openWorkspacePage(phone, "网络与连接");
      await expect(shortcuts).toContainText(oldName);
    }
    await fixture.mutate(0, { operation: "dissolve-workspace", networkId: original });
    expect((await host.network.view()).sync).toBe("standalone");
    await fixture.mutate(0, { operation: "create-workspace", name: newName });
    if (missesDissolution) await shortcuts.getByRole("button", { name: "使用新邀请", exact: true }).click();
    else {
      await expect(shortcuts).toContainText("尚未加入网络", { timeout: 25_000 });
      await expect(shortcuts).not.toContainText(oldName);
      await shortcuts.getByRole("button", { name: "加入网络", exact: true }).click();
    }
    await scan();
    if (!missesDissolution) await expect(phone.getByLabel("设备名称", { exact: true })).toHaveValue(phoneName);
    const replacement = await approve();
    holdSocket = false;
    expect(replacement.deviceId).not.toBe(previous.deviceId);
    await expect(phone.getByLabel("配对码", { exact: true })).toBeHidden({ timeout: 20_000 });
    await openWorkspacePage(phone, "网络与连接");
    await expect(shortcuts).toContainText(newName);
    expect((await host.store.devices("owner")).find(device => device.id === previous.deviceId)?.revoked).toBe(1);
    await shortcuts.getByRole("button", { name: "全部网络设置", exact: true }).click();
    await phone.getByRole("region", { name: "网络与设备", exact: true }).getByRole("button", { name: "旧连接历史", exact: true }).click();
    const oldConnections = phone.getByRole("dialog", { name: "旧连接历史", exact: true });
    await oldConnections.getByRole("button", { name: /·/ }).click();
    const history = phone.locator("dialog.retired-host-history");
    await expect(history.locator(".app-shell")).toBeVisible();
    await history.getByRole("button", { name: /旧连接中的私聊/ }).click();
    const draft = history.getByRole("textbox", { name: "消息", exact: true });
    await expect(draft).toHaveValue("保存在旧连接里的草稿");
    await expect(draft).toHaveJSProperty("readOnly", true);
  } finally {
    await context.close();
    await fixture.close();
  }
});
