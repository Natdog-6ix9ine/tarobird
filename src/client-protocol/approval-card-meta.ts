import { z } from "zod";

import { inboxItemStateSchema } from "./inbox.js";

export const appApprovalMetaSchema = z.object({
  version: z.literal(1),
  requestId: z.string().min(1).max(256),
  kind: z.enum(["approval", "question"]),
  state: inboxItemStateSchema,
  title: z.string().max(400).optional(),
  detail: z.string().max(4000).optional(),
  toolName: z.string().max(256).optional(),
  replyTo: z.string().max(256).optional(),
  createdAt: z.number().int().optional(),
  answeredBy: z.string().max(256).optional(),
  answeredAt: z.number().int().optional(),
});
export type AppApprovalMeta = z.infer<typeof appApprovalMetaSchema>;
