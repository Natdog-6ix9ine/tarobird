import { test, expect, type Page } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";
let server: ViteDevServer;
test.beforeAll(async()=>{server=await createServer({server:{host:"127.0.0.1",port:0}});await server.listen();});
test.afterAll(async()=>{await server?.close();});
const entry=(page:Page)=>page.locator(".conversation-header").getByRole("button",{name:"查看屏幕",exact:true});
const panel=(page:Page)=>page.getByRole("complementary",{name:"远程屏幕",exact:true});

test("toolbar opens the current Host without capture; close/reopen and Host switching preserve scope and draft",async({page},info)=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html");
 const draft=page.getByRole("textbox",{name:"消息",exact:true});await draft.fill("保留主聊天草稿");
 await expect(entry(page)).toBeVisible();await expect(entry(page)).toHaveAttribute("aria-expanded","false");
 const toolbar=page.locator(".conversation-header");await toolbar.screenshot({path:info.outputPath("screen-shortcut-header.png")});
 await entry(page).click();await expect(panel(page)).toBeVisible();await expect(entry(page)).toHaveAttribute("aria-expanded","true");
 await expect(panel(page).getByRole("button",{name:"连接屏幕",exact:true})).toBeEnabled();
 expect(await page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>/^(open|configure):/.test(v)))).toEqual([]);
 await page.screenshot({path:info.outputPath("screen-shortcut-open.png")});
 await page.setViewportSize({width:1000,height:900});
 await expect(entry(page)).toBeInViewport();
 expect(await toolbar.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
 await toolbar.screenshot({path:info.outputPath("screen-shortcut-narrow-header.png")});
 await entry(page).click();await expect(panel(page)).toHaveCount(0);await expect(draft).toHaveValue("保留主聊天草稿");
 await entry(page).click();await panel(page).getByRole("button",{name:"连接屏幕",exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>v.startsWith("open:")))).toEqual(["open:a"]);
 await page.getByRole("button",{name:"Switch fixture host"}).click();await expect(panel(page)).toHaveCount(0);
 await entry(page).click();await panel(page).getByRole("button",{name:"连接屏幕",exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>v.startsWith("open:")))).toEqual(["open:a","open:b"]);
 expect(await page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>v.startsWith("configure:")))).toEqual([]);
});

test("an open viewer follows the Host into its other conversations until it is closed",async({page},info)=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html?two");
 const conv=async(title:string)=>{await page.locator(".conversation-row").filter({has:page.getByText(title,{exact:true})}).first().click();await expect(page.getByRole("heading",{name:title,exact:true,level:1})).toBeVisible();};
 const rail=page.getByRole("button",{name:"会话工作区",exact:true});
 await entry(page).click();await expect(panel(page)).toBeVisible();
 // Another conversation of the same Host keeps the same viewer in its right column.
 await conv("主机 A 的第二个对话");await expect(panel(page)).toBeVisible();await expect(entry(page)).toHaveAttribute("aria-expanded","true");
 await page.screenshot({path:info.outputPath("screen-follows-second-conversation.png")});
 // A panel opened here takes the column and the viewer hides; closing it shows the viewer again.
 await rail.click();await expect(rail).toHaveAttribute("aria-expanded","true");await expect(panel(page)).toBeHidden();
 await expect(entry(page)).toHaveAttribute("aria-expanded","false");
 await rail.click();await expect(panel(page)).toBeVisible();
 await conv("主机 A 的工作对话");await expect(panel(page)).toBeVisible();
 // Its close button closes it for every conversation of this Host.
 await panel(page).getByRole("button",{name:"断开并关闭屏幕",exact:true}).first().click();await expect(panel(page)).toHaveCount(0);
 await conv("主机 A 的第二个对话");await expect(panel(page)).toHaveCount(0);await expect(entry(page)).toHaveAttribute("aria-expanded","false");
 // Each Host keeps its own: the other Host does not show this one's viewer.
 await entry(page).click();await expect(panel(page)).toBeVisible();
 await page.getByRole("button",{name:"Switch fixture host"}).click();await expect(panel(page)).toHaveCount(0);
 expect(await page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>/^(open|configure):/.test(v)))).toEqual([]);
});

test("a side conversation opened in a conversation takes the column there; closing it shows the Host viewer again",async({page})=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html?two");
 const conv=async(title:string)=>{await page.locator(".conversation-row").filter({has:page.getByText(title,{exact:true})}).first().click();await expect(page.getByRole("heading",{name:title,exact:true,level:1})).toBeVisible();};
 const side=page.locator(".conversation-header").getByRole("button",{name:"侧边对话",exact:true});
 await entry(page).click();await expect(panel(page)).toBeVisible();
 await conv("主机 A 的第二个对话");await expect(panel(page)).toBeVisible();
 await side.click();await expect(side).toHaveAttribute("aria-expanded","true");await expect(panel(page)).toBeHidden();
 await conv("主机 A 的工作对话");await expect(panel(page)).toBeVisible();
 await conv("主机 A 的第二个对话");await expect(side).toHaveAttribute("aria-expanded","true");await expect(panel(page)).toBeHidden();
 // The viewer button brings the viewer in front of the side conversation, which stays open underneath.
 await entry(page).click();await expect(panel(page)).toBeVisible();await expect(side).toHaveAttribute("aria-expanded","false");
 await side.click();await expect(side).toHaveAttribute("aria-expanded","true");await expect(panel(page)).toBeHidden();
 await side.click();await expect(side).toHaveAttribute("aria-expanded","false");await expect(panel(page)).toBeVisible();
});

test("unready shortcut stays discoverable, explains readiness and opens settings without granting access",async({page})=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html");await expect(entry(page)).toBeVisible();
 await page.evaluate(()=>{(window as any).screenEntryFixture.statuses.a.permission="none";});await entry(page).click();
 await expect(panel(page).getByText("请在目标 Mac 的远程屏幕设置中授权此设备。",{exact:true})).toBeVisible();
 await expect(panel(page).getByRole("button",{name:"连接屏幕",exact:true})).toBeDisabled();
 await panel(page).getByRole("button",{name:"屏幕控制设置",exact:true}).click();
 await expect(page.getByRole("dialog",{name:"屏幕控制设置",exact:true})).toBeVisible();
 await expect(page.getByRole("dialog",{name:"屏幕控制设置",exact:true}).getByRole("region",{name:"远程屏幕",exact:true})).toBeVisible();
 expect(await page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>/^(open|configure):/.test(v)))).toEqual([]);
 await page.getByRole("button",{name:"关闭屏幕控制设置",exact:true}).click();
 await page.evaluate(()=>{const f=(window as any).screenEntryFixture;f.statuses.a.permission="view";f.statuses.a.desktop=null;window.dispatchEvent(new Event("focus"));});
 // The desktop service is gone, but this Host was read as a Mac a moment ago, so the sentence still names it.
 await expect(panel(page).getByText("主机在线，但桌面服务未运行。请在目标 Mac 打开 TaroBird。",{exact:true})).toBeVisible();
 await expect(panel(page).getByRole("button",{name:"连接屏幕",exact:true})).toBeDisabled();
});

test("the workspace menu offers Screen control right after Connection status and routes",async({page},info)=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html");
 // The fixture's host switch is pinned over the footer: open the menu from the keyboard.
 const trigger=page.getByRole("button",{name:/^工作台：/}).filter({visible:true}),openMenu=async()=>{await trigger.focus();await page.keyboard.press("Enter");};
 await openMenu();
 const menu=page.getByRole("group",{name:"工作台",exact:true}),entry=menu.getByRole("button",{name:"屏幕控制设置",exact:true});await expect(entry).toBeVisible();
 expect(await entry.evaluate(node=>node.previousElementSibling?.textContent)).toBe("连接状态与线路");
 await menu.screenshot({path:info.outputPath("workspace-menu-screen-control.png")});
 await entry.click();const dialog=page.getByRole("dialog",{name:"屏幕控制设置",exact:true});
 await expect(dialog.getByRole("region",{name:"远程屏幕",exact:true})).toBeVisible();await expect(dialog.getByRole("button",{name:"查看屏幕",exact:true})).toBeVisible();
 await page.getByRole("button",{name:"关闭屏幕控制设置",exact:true}).click();await expect(dialog).toHaveCount(0);
 // Connection diagnostics have no screen controls.
 await openMenu();await menu.getByRole("button",{name:"连接状态与线路",exact:true}).click();
 const connection=page.getByRole("dialog",{name:"连接状态与线路",exact:true});await expect(connection.locator(".screen-settings")).toHaveCount(0);
 await expect(connection.getByRole("button",{name:/^屏幕控制设置/})).toHaveCount(0);
 expect(await page.evaluate(()=>(window as any).screenEntryFixture.calls.filter((v:string)=>/^(open|configure):/.test(v)))).toEqual([]);
});

test("on a Mac every viewer control takes clicks, also where the expanded viewer covers the title-bar handle",async({page},info)=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html?chrome");
 await page.waitForFunction(()=>!!(window as any).screenEntryFixture);await page.evaluate(()=>{(window as any).screenEntryFixture.statuses.a.permission="control";});
 // The real Mac window chrome marks the conversation header as a native drag handle.
 await expect(page.locator(".conversation-header[data-tauri-drag-region]")).toHaveCount(1);
 await entry(page).click();const p=panel(page);await expect(p.getByRole("button",{name:"开始控制",exact:true})).toBeVisible();
 // Electron builds native hit regions from computed app-region in document
 // order (drag adds, no-drag subtracts), whatever the z-index. A control whose
 // centre ends inside a drag region starts a window drag instead of a click.
 const swallowed=()=>page.evaluate(()=>{
  const regions=[...document.querySelectorAll("*")].flatMap(node=>{const value=getComputedStyle(node).getPropertyValue("app-region"),r=node.getBoundingClientRect();return (value==="drag"||value==="no-drag")&&r.width>0&&r.height>0?[{drag:value==="drag",r}]:[];});
  const panel=document.querySelector(".remote-screen-panel")!;
  return [...panel.querySelectorAll<HTMLElement>("button,select")].filter(node=>node.getBoundingClientRect().width>0).filter(node=>{
   const b=node.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;let drag=false;
   for(const {drag:value,r} of regions)if(x>=r.left&&x<r.right&&y>=r.top&&y<r.bottom)drag=value;return drag;
  }).map(node=>node.getAttribute("aria-label")??node.textContent?.trim());
 });
 expect(await swallowed()).toEqual([]);
 await p.getByRole("button",{name:"展开屏幕",exact:true}).click();await expect(p).toHaveClass(/screen-wide/);
 // The expanded viewer's toolbar lies over the conversation header.
 const header=await page.locator(".conversation-header").boundingBox(),start=await p.getByRole("button",{name:"开始控制",exact:true}).boundingBox();
 expect(start!.y+start!.height/2).toBeLessThan(header!.y+header!.height);
 expect(await swallowed()).toEqual([]);
 await page.screenshot({path:info.outputPath("expanded-viewer-over-title-handle.png")});
 // Side by side again: the header handle still drags where nothing covers it.
 await p.getByRole("button",{name:"返回并排",exact:true}).click();
 expect(await page.locator(".conversation-header").evaluate(node=>getComputedStyle(node).getPropertyValue("app-region"))).toBe("drag");
});

test("phone and non-Electron headers do not offer an unsupported viewer",async({page})=>{
 await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html?web");
 await expect(page.locator(".conversation-header")).toBeVisible();await expect(entry(page)).toHaveCount(0);
 await page.setViewportSize({width:390,height:844});await page.goto(server.resolvedUrls!.local[0]+"e2e/fixtures/screen-entry.html");
 await page.getByRole("listitem").filter({hasText:"主机 A 的工作对话"}).getByRole("button").click();
 await expect(page.getByRole("textbox",{name:"消息",exact:true})).toBeVisible();await expect(entry(page)).toHaveCount(0);
});

test("a wide iOS workspace keeps the screen viewer with the conversation that opened it", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.addInitScript(() => {
    Object.assign(window, {
      webkit: { messageHandlers: { bridge: {} } },
      Capacitor: {
        PluginHeaders: [{ name: "App", methods: [{ name: "getState", rtype: "promise" }, { name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" }] }],
        nativePromise: async (_plugin: string, method: string) => method === "getState" ? { isActive: true } : {},
        nativeCallback: () => "app-listener",
      },
    });
  });
  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/screen-entry.html?web&two");
  await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
  await page.getByRole("button", { name: "查看屏幕", exact: true }).click();
  const viewer = page.locator(".remote-screen-panel.screen-mobile");
  await expect(viewer).toBeVisible();

  const second = "主机 A 的第二个对话";
  const row = page.locator(".conversation-row").filter({ has: page.getByText(second, { exact: true }) }).first();
  // The mobile viewer overlays the navigation. Select the row with a hardware keyboard.
  await row.press("Enter");
  await expect(page.getByRole("heading", { name: second, exact: true, level: 1 })).toBeVisible();
  await expect(viewer).toBeHidden();
});
