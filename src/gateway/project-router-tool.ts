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
};
const failure = (error: string, hint = HINTS[error]) => ({ text: JSON.stringify({ error, ...(hint ? { hint } : {}) }), isError: true });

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
      const parsed = projectRouterRequestSchema.safeParse(call.arguments);
      if (!parsed.success) return failure("project_router_invalid_request");
      const { operation } = parsed.data;
      if (!operations.includes(operation)) return failure("project_router_operation_denied");
      const data = PROJECT_ROUTER_PAYLOADS[operation].safeParse(parsed.data.data);
      if (!data.success) return failure("project_router_invalid_data",
        data.error.issues.slice(0, 5).map(issue => `${issue.path.join(".") || "data"}: ${issue.message}`).join("; ").slice(0, 500));
      try { return { text: JSON.stringify(await input.channel.projectRouter({ ...parsed.data, data: data.data }, signal)) }; }
      catch (error) { return failure(error instanceof Error ? error.message : "project_router_failed"); }
    }),
  };
  return tools;
}
