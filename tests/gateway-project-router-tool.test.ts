import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../src/client-protocol/index.js";
import { PROJECT_ROUTER_PERMISSIONS } from "../src/client-protocol/project-ledger.js";
import { withProjectRouterIsolation } from "../src/core/project-router-isolation.js";
import { createAppPlatformTools } from "../src/gateway/app-tools.js";
import { appToolRegistration } from "../src/gateway/app-tool-registration.js";
import { GatewayChannel } from "../src/gateway/channel.js";
import { GatewayReceipts } from "../src/gateway/receipts.js";
import type { GatewayTransport } from "../src/gateway/transport.js";
import { removeTempRoot } from "./helpers/temp-files.js";

let stateDir: string;
beforeEach(async () => { stateDir = await mkdtemp(path.join(os.tmpdir(), "gateway-project-router-")); });
afterEach(async () => { await removeTempRoot(stateDir); });

const conversation: Conversation = { id: "project_chat", type: "direct", title: "Fixture", ownerId: "owner", botIds: ["router"], archived: false, createdAt: 1 };
const message: Message = { id: "planning_input", conversationId: conversation.id, authorId: "owner", authorType: "user", blocks: [{ type: "text", text: "Fixture input" }], status: "complete", version: 1, createdAt: 1,
  botSource: { hostId: "fixture_host", hostName: "Fixture Host", botId: "other_bot", botName: "Fixture Bot", requestId: "fixture_request", hops: 1 } };
const setup = (channel: Parameters<typeof createAppPlatformTools>[0]["channel"], signal = new AbortController().signal) =>
  createAppPlatformTools({ channel, stateDir, conversationId: conversation.id, receipts: new GatewayReceipts(stateDir), signal });

const routerCases = (["deepseek", "claude"] as const).flatMap(engine => (["sa", "planning", "requirement"] as const).map(role => [engine, role] as const));
it.each(routerCases)("offers only the %s %s role's project operations", (engine, role) => {
  const tools = withProjectRouterIsolation(role, engine, () => setup({ sendArtifact: vi.fn(), sendArtifactBatch: vi.fn(), projectRouter: vi.fn() }));
  expect(tools.definitions.map(tool => tool.name)).toEqual(["app_project"]);
  const definition = tools.definitions[0]!;
  expect(definition.inputSchema).toMatchObject({ properties: { operation: { enum: PROJECT_ROUTER_PERMISSIONS[role] } } });
  const described = definition.description.match(/Allowed operations: (.*?)\. Reuse/)?.[1]?.split(", ") ?? [];
  expect(described).toEqual(PROJECT_ROUTER_PERMISSIONS[role]);
});

it("uses the frozen gateway turn, validates payloads and refuses calls after cancellation", async () => {
  const requestLive = vi.fn(async (_method: string, _params: unknown, _signal?: AbortSignal) => ({ revision: 4 }));
  const transport = { options: { stateDir }, request: vi.fn(async () => null), requestLive,
    deliverySettled: vi.fn(), refreshStatus: vi.fn(async () => {}), reconnectAfterDeliveryFailure: vi.fn() } as unknown as GatewayTransport;
  const channel = new GatewayChannel(transport);
  const controller = new AbortController();
  const request = { requestId: "status_receipt", operation: "status", data: {} } as const;
  await expect(channel.inConversation(conversation.id, () => channel.projectRouter(request))).rejects.toThrow("project_router_context_unavailable");
  const tools = await new Promise<ReturnType<typeof setup>>((resolve, reject) => {
    channel.on("message", () => {
      try { resolve(withProjectRouterIsolation("planning", "deepseek", () => setup(channel, controller.signal))); }
      catch (error) { reject(error); }
    });
    void transport.onMessage?.(message, conversation).catch(reject);
  });
  try {
    const invoke = (args: unknown, name = "app_project") => tools.call({ name, arguments: args, callId: "call", sessionId: "session", abortSignal: new AbortController().signal });
    expect(await invoke({ ...request, conversationId: "forged" })).toMatchObject({ isError: true, text: expect.stringMatching(/project_router_invalid_request.*conversationId/) });
    expect(await invoke({ operation: "status", data: {} })).toMatchObject({ isError: true, text: expect.stringMatching(/project_router_invalid_request.*requestId.*top level/) });
    expect(await invoke({ ...request, operation: "merge.request", data: { taskIds: ["task"] } })).toMatchObject({ isError: true, text: '{"error":"project_router_operation_denied"}' });
    expect(await invoke({ ...request, data: { contextMessageId: "forged" } })).toMatchObject({ isError: true, text: expect.stringMatching(/project_router_invalid_data.*contextMessageId/) });
    expect(await invoke(request, "app_send_file")).toMatchObject({ isError: true });
    expect(requestLive).not.toHaveBeenCalled();
    expect(await invoke(request)).toEqual({ text: '{"revision":4}' });
    expect(requestLive).toHaveBeenCalledExactlyOnceWith("project.router", { conversationId: conversation.id, contextMessageId: message.id, request }, expect.any(AbortSignal));
    // A model that nests the envelope inside data means the same call, and gains nothing by it.
    expect(await invoke({ data: { requestId: request.requestId, operation: "status" } })).toEqual({ text: '{"revision":4}' });
    expect(requestLive).toHaveBeenLastCalledWith("project.router", { conversationId: conversation.id, contextMessageId: message.id, request }, expect.any(AbortSignal));
    expect(await invoke({ data: { ...request, operation: "merge.request", taskIds: ["task"] } })).toMatchObject({ isError: true, text: '{"error":"project_router_operation_denied"}' });
    expect(await invoke({ operation: "status", data: { ...request, contextMessageId: "forged" } })).toMatchObject({ isError: true, text: expect.stringMatching(/project_router_invalid_data.*contextMessageId/) });
    controller.abort();
    expect(requestLive.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(await invoke(request)).toMatchObject({ isError: true, text: '{"error":"turn_ended"}' });
    expect(requestLive).toHaveBeenCalledTimes(2);
  } finally { await vi.waitFor(() => expect(channel.isConversationProcessing(conversation.id)).toBe(false)); }
});

it("resumes every frozen v1-v15 registration without changing its definition digest", async () => {
  const legacyVersions = [
    "8ef5114a6d1726e315c98b2f864bcd5fda7518204122312ae1454e722942972b",
    "4ced9591d11ef38a38d87d3df86297ebfa998d95d32d662a7e061d33cbe0344a",
    "dc6546339d57ac8f68d61997cc5b133e8d38d3aaa1158ab01063dd84385d3888",
    "1956a5d7d9c3506dccd34de1be3248a9aa88beb8fc6989bd2c6b3bffd2871cac",
    "7d3b3587387bad834274e8d04e212d0d796e98f18c274830ef321cdc3b3940ef",
    "0b2a7340baefc5422f1152d5912ca7bb4e83248ce4bfb29f0ae52c1c1bb9b7a2",
    "2f77d969c85de7db42a34987eebbc8a00a2f41c70fb883b7418329a50f7641ae",
    "92202956da40e7404b34c2b21ffe57b4bb63994fe9312f3111a7d078ab122cfe",
    "bdbd4830237db124c714e155b056aa4522988e892ddb7ac34232706407dcbd6a",
    "aaa794422bb0ae09f32d181aac6bd366ae6927ef8fc8d4d8b243405fee4ceb3d",
    "2f6a629786d23f3cc084b41679b97e23057c8a4f2e08f32b507cc3d258e6fd77",
    "d23f4ae1d0b0f027eacfedd43c5cee00e9de8d9289f21281392e128aebf3450a",
    "fb3ffe57efb26ae5c4c04037d981424a21dc2fafe9c95bdde653d55b57749a33",
    "2387a2bb776955e85aa3f302fbf4519d9f095506f44f1ab62e654b0eed560381",
    "de8ef346b6b0e5da805fbb463eb10cfacebad559cb3e3f2325109a55ed2d076d",
    "9b2f97df1ce3931d2537568fe1767c41fdf5c487321c2fa63bf8f48bd92efa00",
    "5f91d0787128d99ba2e938b4b91e0ba1ecc359dae5273c7eb3b4db7d8e9d9fdb",
    "641f6f3c0dca3e7b52c9c22b82fa019b6bd6d8a01dd6c85db9e9a4be87c74a83",
    "b55d277dba20fa0e9798fbdca4a53afd7c64988d086761146cb5620aa56ff5e1",
    "982f80186bab370fb96eee1b72072df9d324e8c31c9e0f3539eadb617ae826bd",
    "4ca0b917be3d4af53067d129d5d3d1cfce2a056724dc93f85597720f7ace6f89",
    "494bce398b4aba0a8c7d05276b8d86579aab4bccf1dfa2a1be581aae5a66dd1a",
    "9ee739ecdf48049409c7cef1473f11b8f6b479f86a19e635f51446eca22ac33a",
  ];
  const channel = { sendArtifact: vi.fn(), sendArtifactBatch: vi.fn(), projectRouter: vi.fn() };
  const ordinary = setup(channel), router = withProjectRouterIsolation("sa", "deepseek", () => setup(channel));
  await Promise.all(legacyVersions.map(async (toolVersion, index) => {
    const sessionId = `legacy_${index}`;
    await appToolRegistration(stateDir, sessionId).write({ toolVersion });
    const resumed = await ordinary.forSession?.(sessionId);
    expect(resumed?.definitions.map(tool => tool.name)).not.toContain("app_project");
    expect(createHash("sha256").update(JSON.stringify(resumed?.definitions)).digest("hex")).toBe(toolVersion);
    expect(await router.forSession?.(sessionId)).toBeUndefined();
  }));
});
