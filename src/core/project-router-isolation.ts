import { AsyncLocalStorage } from "node:async_hooks";
import { PROJECT_ROUTER_TOOL, type ProjectRouterRole } from "../client-protocol/project-ledger.js";

export type ProjectRouterIsolation = Readonly<{ role: ProjectRouterRole; allow: readonly string[] }>;
const isolation = new AsyncLocalStorage<ProjectRouterIsolation>();
const routerTools = Object.freeze([PROJECT_ROUTER_TOOL]);
const requirementTools = Object.freeze([PROJECT_ROUTER_TOOL, "read", "read_image", "glob", "grep"]);

export function withProjectRouterIsolation<Result>(role: ProjectRouterRole | undefined, engine: string, run: () => Result): Result {
  if (role === undefined) return run();
  if (engine !== "deepseek" && engine !== "claude") throw new Error("router_isolation_unavailable");
  return isolation.run(Object.freeze({ role, allow: role === "requirement" ? requirementTools : routerTools }), run);
}

export const currentProjectRouterIsolation = (): ProjectRouterIsolation | undefined => isolation.getStore();
