import { AsyncLocalStorage } from "node:async_hooks";

const isolation = new AsyncLocalStorage<boolean>();

export function withProjectReviewIsolation<Result>(requestId: string | undefined, engine: string, run: () => Result): Result {
  if (!requestId?.startsWith("handoff_review_")) return run();
  if (engine !== "deepseek" && engine !== "claude") throw new Error("project_review_isolation_unavailable");
  return isolation.run(true, run);
}

export const requiresProjectReviewIsolation = () => isolation.getStore() === true;
