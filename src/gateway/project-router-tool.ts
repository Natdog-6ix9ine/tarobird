import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import { PROJECT_ROUTER_PAYLOADS, PROJECT_ROUTER_PERMISSIONS, PROJECT_ROUTER_TOOL, projectRouterRequestSchema, type ProjectRouterRole } from "../client-protocol/project-ledger.js";
import type { AppPlatformTools } from "../codex/adapter.js";
import { appToolRegistration } from "./app-tool-registration.js";
import type { GatewayChannel } from "./channel.js";

const HINTS: Record<string, string> = {
  project_requirement_spec_missing: "This requirement has no saved specification yet. Save it with spec.save, then dispatch with the revision that call returns.",
  project_task_base_missing: "The goal names another task whose work is not merged. Put that task's id in basedOn, or leave the task out of the goal if it is not needed.",
  project_task_base_invalid: "basedOn must be the id of a write task that has not failed or been cancelled, and only a write task can use it.",
  project_task_bot_unconfirmed: "A requirement that creates a Bot holds only that create_bot task until the owner says more. The Bot does not exist until the owner confirms it. Do not give its work to another Bot: just end your turn.",
  project_task_bot_invalid: "botId must be the id of a Bot listed under workers in status, and only write and read tasks can use it. Leave it out for the general executor.",
  project_task_state_conflict: "Only a write or read task that is done, failed or waiting for a decision can be returned. A merge is never returned or dispatched: when the owner says to continue, the Host runs it again.",
  project_task_merging: "This task is part of a merge the owner approved and that is running now. Wait until it has ended, then return the task.",
  assistant_notice_turn: "This message is a request from a project's planning, not from the owner. Only write the draft in your reply; nothing can be proposed in this turn.",
  assistant_too_many_pending: "Too many cards already wait for the owner. Ask the owner to answer them first.",
  assistant_change_empty: "This is already how it is set. Tell the owner that nothing needs to change.",
  project_not_found: "No project has this id. Take the id from app.status.",
  project_roles_not_set: "The defaults of the project posts are not set yet, so there is nothing to change. The owner sets them in the App on the Bot page.",
  workspace_unavailable: "A folder does not exist on this computer or is not an absolute path. Ask the owner for the right path. You cannot create folders.",
  bot_engine_unavailable: "This engine is not ready on this computer. app.status lists the available ones.",
  model_unavailable: "This engine does not have this model. Read app.status with the engine to see its models.",
  bot_effort_incompatible: "This model does not support this effort. Read app.status with the engine to see the efforts, or leave effort out.",
};
const failure = (error: string, hint = HINTS[error]) => ({ text: JSON.stringify({ error, ...(hint ? { hint } : {}) }), isError: true });

const issues = (error: z.ZodError, root: string) =>
  error.issues.slice(0, 5).map(issue => `${issue.path.join(".") || root}: ${issue.message}`).join("; ").slice(0, 500);

/** Some models put requestId and operation inside data. No payload has these names, so the meaning is clear. */
function liftEnvelope(input: unknown): unknown {
  const { data, ...outer } = (input ?? {}) as Record<string, unknown>;
  if (!data || typeof data !== "object" || Array.isArray(data)) return input;
  const { requestId, operation, ...payload } = data as Record<string, unknown>;
  return { ...(requestId === undefined ? {} : { requestId }), ...(operation === undefined ? {} : { operation }), ...outer, data: payload };
}

export function createProjectRouterTools(input: {
  role: ProjectRouterRole;
  channel: Pick<GatewayChannel, "projectRouter">;
  stateDir: string;
  signal: AbortSignal;
  turnInstructions?: string;
}): AppPlatformTools {
  const inTurn = AsyncLocalStorage.snapshot();
  const operations = PROJECT_ROUTER_PERMISSIONS[input.role];
  const payloadSchemas = Object.fromEntries(operations.map(operation => {
    const { $schema: _dialect, ...schema } = z.toJSONSchema(PROJECT_ROUTER_PAYLOADS[operation], { io: "input" });
    return [operation, schema];
  }));
  const definitions = [{
    name: PROJECT_ROUTER_TOOL,
    description: `Operate the Host project ledger. Allowed operations: ${operations.join(", ")}. Reuse the same requestId and arguments when reconciling a retry. The Host supplies the current conversation and input message.`,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["requestId", "operation", "data"],
      properties: {
        requestId: { type: "string", description: "1-128 ASCII letters, digits, underscores or hyphens." },
        operation: { type: "string", enum: operations },
        data: { type: "object", additionalProperties: true, description: `Payload schemas by operation: ${JSON.stringify(payloadSchemas)}` },
      },
    },
  }];
  const toolVersion = createHash("sha256").update(JSON.stringify(definitions)).digest("hex");
  const tools: AppPlatformTools = {
    definitions,
    instructions: "This is a project router turn. Use app_project for project operations. Do not emit other App tool directives.",
    turnInstructions: input.turnInstructions,
    isRegistered: async sessionId => (await appToolRegistration(input.stateDir, sessionId).read(null))?.toolVersion === toolVersion,
    forSession: async sessionId => await tools.isRegistered(sessionId) ? tools : undefined,
    register: async sessionId => appToolRegistration(input.stateDir, sessionId).write({ toolVersion }),
    call: async call => inTurn(async () => {
      const signal = AbortSignal.any([input.signal, call.abortSignal]);
      if (signal.aborted) return failure("turn_ended");
      if (call.name !== PROJECT_ROUTER_TOOL) return failure("project_router_tool_denied");
      const parsed = projectRouterRequestSchema.safeParse(liftEnvelope(call.arguments));
      if (!parsed.success) return failure("project_router_invalid_request",
        `${issues(parsed.error, "arguments")}. Put requestId, operation and data side by side at the top level; data holds only the payload of the operation.`);
      const { operation } = parsed.data;
      if (!operations.includes(operation)) return failure("project_router_operation_denied");
      const data = PROJECT_ROUTER_PAYLOADS[operation].safeParse(parsed.data.data);
      if (!data.success) return failure("project_router_invalid_data", issues(data.error, "data"));
      try { return { text: JSON.stringify(await input.channel.projectRouter({ ...parsed.data, data: data.data }, signal)) }; }
      catch (error) { return failure(error instanceof Error ? error.message : "project_router_failed"); }
    }),
  };
  return tools;
}
