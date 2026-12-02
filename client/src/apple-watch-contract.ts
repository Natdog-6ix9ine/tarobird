import { z } from "zod";
import { clientFrameSchema, type Conversation } from "../../src/client-protocol/index.js";
import type { Identity } from "./storage.js";

export const WATCH_RETENTION = 86_400_000;
export const WATCH_MAX_CONVERSATIONS = 12;
export const WATCH_MAX_RECEIPTS = 64;
const id = z.string().regex(/^[\p{L}\p{N}_.:-]{1,160}$/u);
export const watchCommandSchema = z.object({
  version: z.literal(1), id, scope: id, conversationId: id,
  kind: z.enum(["sendMessage", "answerQuestion", "handoff", "markRead"]),
  text: z.string().max(4000), createdAt: z.number().finite(),
  questionId: id.optional(),
  readSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  answers: z.array(z.object({ selected: z.array(z.number().int().nonnegative()).max(6), text: z.string().max(4000) })).max(3).optional(),
}).strict();
export type WatchCommand = z.infer<typeof watchCommandSchema>;
export const watchPreferencesSchema = z.object({
  version: z.literal(1), owner: z.string().min(1).max(4096), scope: id,
  enabled: z.boolean(), selectedIds: z.array(id).max(WATCH_MAX_CONVERSATIONS),
}).strict();
export type WatchPreferences = z.infer<typeof watchPreferencesSchema>;
export const watchDeliverySchema = z.object({
  version: z.literal(1), command: watchCommandSchema,
  frame: clientFrameSchema.refine(frame => frame.type === "message.send" || frame.type === "interaction.submit"),
  identityOwner: z.string().min(1).max(4096), userId: id,
  state: z.enum(["phoneAccepted", "delivered", "rejected"]), updatedAt: z.number().finite(),
}).strict();
export type WatchDelivery = z.infer<typeof watchDeliverySchema>;
export type WatchEnqueue = { command: WatchCommand; identity: Identity; userId: string };

/** Public identity material only. Never read or serialize the native key reference. */
export function watchIdentityOwner(identity: Pick<Identity, "hubPublicKey" | "deviceId" | "publicKey">): string {
  return JSON.stringify([identity.hubPublicKey ?? "", identity.deviceId, identity.publicKey]);
}
export function watchOwner(identity: Identity, userId: string, registration: string, networkId = "", authority = ""): string {
  return JSON.stringify([watchIdentityOwner(identity), userId, registration, networkId, authority]);
}
export function newWatchPreferences(owner: string): WatchPreferences {
  return { version: 1, owner, scope: "watch_" + crypto.randomUUID().replaceAll("-", ""), enabled: false, selectedIds: [] };
}
export function watchConversationAllowed(conversation: Conversation, userId: string): boolean {
  return conversation.type === "direct" && conversation.ownerId === userId && !conversation.archived && !conversation.hidden && conversation.botIds.length === 1;
}
export function watchDeliveryID(frame: z.infer<typeof clientFrameSchema>): string | undefined {
  return frame.type === "message.send" ? frame.clientMsgId : frame.type === "interaction.submit" ? frame.clientActionId : undefined;
}
export function parseWatchDelivery(raw: unknown): WatchDelivery | undefined {
  if (typeof raw !== "string") return;
  try { return watchDeliverySchema.parse(JSON.parse(raw)); } catch { return; }
}
export const watchDeliveryKey = (id: string) => `appleWatch:delivery:${id}`;
