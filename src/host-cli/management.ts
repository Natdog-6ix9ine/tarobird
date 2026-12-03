import { PAIRING_INVITES_CAPABILITY, PAIRING_INVITES_PATH, PAIRING_INVITE_REVOKE_PATH, WORKSPACE_ACCESS_PATH, WORKSPACE_DIRECT_JOIN_CAPABILITY, WORKSPACE_INVITATIONS_CAPABILITY, WORKSPACE_PAIRING_REVIEW_PATH, WORKSPACE_ROUTES_CAPABILITY, WORKSPACE_ROUTES_PATH,
  pairingCodeSchema, pairingInviteCreateSchema, pairingInviteIssuedSchema, pairingInviteListSchema, pairingInviteRevokeSchema, pairingInviteStatusSchema, pairingTargetDigestSchema,
  sameWorkspacePairingScope, workspaceAccessSchema, workspacePairingReviewSchema, workspaceRoutesViewSchema, type WorkspacePairingScope } from "../client-protocol/pairing-invites.js";
import { chromeSettingsSchema, chromePatchSchema, type ChromePatch } from "../client-protocol/chrome.js";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { idSchema } from "../client-protocol/index.js";
import { createBotSchema, deleteBotSchema, renameBotSchema, type BotCatalog, type CreateBotInput, type DeleteBotInput, type RenameBotInput } from "../client-protocol/bots.js";
import { hostProfileSchema } from "../client-protocol/host-profile.js";
import { modelSettingsSchema, modelPatchSchema, type ModelPatch } from "../client-protocol/model.js";
import { personaSettingsSchema, personaPatchSchema } from "../client-protocol/persona.js";
import { piSessionChangeSchema, piSessionResultSchema, piSessionSnapshotSchema, type PiSessionChange } from "../client-protocol/pi-session.js";
import type { Bot, DeviceSummary } from "../hub/store.js";
import { HostCliError, LocalHostClient } from "./client.js";

type HostManagementClient = Pick<LocalHostClient, "bots" | "request" | "publicKey" | "supports" | "deviceAction">;

export class HostManagement<Client extends HostManagementClient = LocalHostClient> {
  constructor(readonly client: Client) {}
  bots(): Bot[] { return this.client.bots; }
  catalog(workspace?: string): Promise<BotCatalog> { return this.client.request(`/api/bots/catalog?includePi=1&includeOmp=1${workspace ? `&workspace=${encodeURIComponent(workspace)}` : ""}`); }
  createBot(input: CreateBotInput): Promise<Bot> { return this.client.request("/api/bots", "POST", createBotSchema.parse(input)); }
  deleteBot(id: string, input: DeleteBotInput) { return this.client.request(`/api/bots/${idSchema.parse(id)}`, "DELETE", deleteBotSchema.parse(input)); }
  renameBot(id: string, input: RenameBotInput) { return this.client.request(`/api/bots/${idSchema.parse(id)}/name`, "PUT", renameBotSchema.parse(input)); }
  async restartBot(id: string, receiptId: string = randomUUID()) {
    const result = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), result: z.unknown() }), z.object({ ok: z.literal(false), error: z.string() })]).parse(
      await this.client.request(`/api/bots/${idSchema.parse(id)}/restart`, "POST", { receiptId: idSchema.parse(receiptId) }));
    if (!result.ok) throw new HostCliError(result.error);
    return result;
  }
  botStatus(id: string) { return this.client.request(`/api/bots/${idSchema.parse(id)}/service-status`); }
  async botChrome(id: string, patch?: ChromePatch) {
    return chromeSettingsSchema.parse(await this.client.request(`/api/bots/${idSchema.parse(id)}/chrome`, patch ? "PUT" : "GET", patch ? chromePatchSchema.parse(patch) : undefined));
  }
  async botModel(id: string, patch?: ModelPatch) {
    return modelSettingsSchema.parse(await this.client.request(`/api/bots/${idSchema.parse(id)}/model`, patch ? "PUT" : "GET", patch ? modelPatchSchema.parse(patch) : undefined));
  }
  async piSession(conversationId: string, botId: string, change?: Omit<PiSessionChange, "botId">) {
    const route = `/api/conversations/${idSchema.parse(conversationId)}/pi-session`;
    if (change !== undefined) {
      const input = piSessionChangeSchema.parse({ ...change, botId });
      // `detail=1`: say why a change was refused. A Host that predates it ignores the parameter.
      return piSessionResultSchema.parse(await this.client.request(`${route}?detail=1`, "POST", input));
    }
    return piSessionSnapshotSchema.parse(await this.client.request(`${route}?botId=${idSchema.parse(botId)}`));
  }
  async botPersona(id: string, patch?: unknown) {
    return personaSettingsSchema.parse(await this.client.request(`/api/bots/${idSchema.parse(id)}/persona`, patch === undefined ? "GET" : "PUT", patch === undefined ? undefined : personaPatchSchema.parse(patch)));
  }
  async profile() { return hostProfileSchema.parse(await this.client.request("/api/host-profile")); }
  async renameHost(name: string, revision: number) { return hostProfileSchema.parse(await this.client.request("/api/host-profile", "PATCH", { name, revision })); }
  devices(): Promise<DeviceSummary[]> { return this.client.request("/api/devices"); }
  renameDevice(deviceId: string, name: string) {
    return this.client.request("/api/devices/rename", "PATCH", { deviceId: idSchema.parse(deviceId), name: z.string().trim().min(1).max(100).parse(name) });
  }
  private requirePairingInvites(): void {
    if (!this.client.supports(PAIRING_INVITES_CAPABILITY)) throw new Error("请先更新此主机，才能生成限时连接码。如果 CLI 已更新，请在任务结束后运行 tarobot restart 更新主机进程。已有设备无需重新配对。");
  }
  async issuePairingInvite(requestId = randomBytes(32).toString("base64url"), replaces?: string, workspace?: WorkspacePairingScope) {
    this.requirePairingInvites();
    const directJoin = workspace && this.client.supports(WORKSPACE_DIRECT_JOIN_CAPABILITY) ? true : undefined;
    const issued = pairingInviteIssuedSchema.parse(await this.client.request(PAIRING_INVITES_PATH, "POST", pairingInviteCreateSchema.parse({ requestId, replaces, workspace, directJoin })));
    if (!sameWorkspacePairingScope(workspace, issued.workspace) || issued.directJoin !== directJoin) throw new Error("workspace_invitation_mismatch");
    return issued;
  }
  async workspaceAccess() {
    if (!this.client.supports(WORKSPACE_INVITATIONS_CAPABILITY)) throw new Error("请更新协调主机后再使用工作室邀请。");
    const access = workspaceAccessSchema.parse(await this.client.request(WORKSPACE_ACCESS_PATH));
    if (access.workspace && access.workspace.authorityKey !== this.client.publicKey) throw new Error("workspace_invitation_mismatch");
    return access;
  }
  async workspaceRoutes() {
    if (!this.client.supports(WORKSPACE_ROUTES_CAPABILITY)) throw new Error("请更新协调主机后再使用工作室邀请。");
    return workspaceRoutesViewSchema.parse(await this.client.request(WORKSPACE_ROUTES_PATH)).routes;
  }
  async pairingInvites() {
    this.requirePairingInvites(); return pairingInviteListSchema.parse(await this.client.request(PAIRING_INVITES_PATH));
  }
  async revokePairingInvite(id: string) {
    this.requirePairingInvites(); return pairingInviteStatusSchema.parse(await this.client.request(PAIRING_INVITE_REVOKE_PATH, "POST", pairingInviteRevokeSchema.parse({ id })));
  }
  pendingDevices(): Promise<{ deviceId: string; name: string; platform: string; publicKey: string; expiresAt: number; workspace?: WorkspacePairingScope }[]> { return this.client.request("/api/devices/pending"); }
  async reviewWorkspaceDevice(code: string) {
    if (!this.client.supports(WORKSPACE_INVITATIONS_CAPABILITY)) throw new Error("请更新协调主机后再使用工作室邀请。");
    const review = workspacePairingReviewSchema.parse(await this.client.request(WORKSPACE_PAIRING_REVIEW_PATH, "POST", { code: pairingCodeSchema.parse(code) }));
    if (review.workspace.authorityKey !== this.client.publicKey) throw new Error("workspace_invitation_mismatch");
    return review;
  }
  async approveDevice(code: string, reviewedDigest?: string) {
    const targetDigest = pairingTargetDigestSchema.optional().parse(reviewedDigest);
    const proof = await this.client.deviceAction({ operation: "approve", target: code }, targetDigest);
    return this.client.request("/api/devices/approve", "POST", { code, proof, targetDigest });
  }
  async revokeDevice(deviceId: string) {
    const proof = await this.client.deviceAction({ operation: "revoke", target: idSchema.parse(deviceId) });
    return this.client.request("/api/devices/revoke", "POST", { deviceId, proof });
  }
}

export async function withHostManagement<T>(directory: string, work: (management: HostManagement) => Promise<T>, options: { enroll?: boolean } = {}): Promise<T> {
  const client = await LocalHostClient.connect(directory, options);
  try { return await work(new HostManagement(client)); } finally { client.close(); }
}
