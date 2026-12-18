import { z } from "zod";
import { idSchema } from "./id.js";

export const decisionActorSchema = z.strictObject({
  userId: idSchema,
  role: z.enum(["owner", "member"]),
  deviceId: idSchema.optional(),
  interactiveDecision: z.boolean(),
  botProvenance: z.boolean().optional(),
  projectAuto: z.boolean().optional(),
  textDecision: z.strictObject({ requestId: idSchema, messageId: idSchema, version: z.number().int().nonnegative(), choice: z.enum(["once", "session", "deny"]) }).optional(),
});
export type VerifiedDecisionActor = z.infer<typeof decisionActorSchema>;

export const projectWorkflowBindingSchema = z.strictObject({
  projectId: idSchema,
  handoff: z.strictObject({ messageId: idSchema, requestId: idSchema }).optional(),
  ownerId: idSchema,
  node: z.strictObject({
    runId: idSchema, index: z.number().int().nonnegative(), round: z.number().int().nonnegative(), state: z.literal("queued"),
  }).optional(),
});
export type ProjectWorkflowBinding = z.infer<typeof projectWorkflowBindingSchema>;
