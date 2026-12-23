import { z } from "zod";

export const INBOX_PATH = "/api/inbox" as const;
export const INBOX_CHANGED_EVENT = "inbox.changed" as const;

export const inboxItemKindSchema = z.enum([
  "approval",
  "question",
  "gate",
  "review_escalation",
  "failed_run",
  "result",
]);
export type InboxItemKind = z.infer<typeof inboxItemKindSchema>;

export const inboxItemStateSchema = z.enum([
  "pending",
  "answered",
  "engine_abandoned",
  "cancelled",
]);
export type InboxItemState = z.infer<typeof inboxItemStateSchema>;

export const inboxActionKindSchema = z.enum([
  "approve",
  "deny",
  "answer",
  "open",
  "retry",
]);
export type InboxActionKind = z.infer<typeof inboxActionKindSchema>;

export const inboxActionSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  kind: inboxActionKindSchema,
  endpoint: z.string(),
  body: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type InboxAction = z.infer<typeof inboxActionSchema>;

export const inboxRiskSchema = z.object({
  level: z.string(),
  rationale: z.string(),
});
export type InboxRisk = z.infer<typeof inboxRiskSchema>;

export const inboxSourceSchema = z.object({
  conversationId: z.string().optional(),
  projectId: z.string().optional(),
  runId: z.string().optional(),
  nodeId: z.string().optional(),
  botId: z.string().optional(),
  botName: z.string().optional(),
});
export type InboxSource = z.infer<typeof inboxSourceSchema>;

export const inboxItemSchema = z.object({
  id: z.string().min(1),
  kind: inboxItemKindSchema,
  state: inboxItemStateSchema,
  title: z.string(),
  detail: z.string(),
  risk: inboxRiskSchema.optional(),
  source: inboxSourceSchema,
  createdAt: z.number(),
  actions: z.array(inboxActionSchema).optional(),
});
export type InboxItem = z.infer<typeof inboxItemSchema>;

export const inboxResponseSchema = z.object({
  items: z.array(inboxItemSchema),
});
export type InboxResponse = z.infer<typeof inboxResponseSchema>;
