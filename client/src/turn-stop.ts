import type { Message } from "../../src/client-protocol/index.js";
import { isRunActive } from "../../src/client-protocol/run.js";
import { clientAnyRun, clientNativeRun, isMessageContinued } from "./run-continuation.js";
import { isTranscriptionMessage } from "../../src/client-protocol/voice-presentation.js";
import type { Bot } from "./connection.js";
import { isAgentBusRecord } from "./agent-bus-record.js";
import type { EngineTaskSnapshot } from "../../src/client-protocol/engine-tasks.js";

/** Use the worker's declared stop scope, never infer it from a saved card. */
export function affectedBackgroundTasks(snapshot?: EngineTaskSnapshot) {
  if (!snapshot?.supported) return [];
  return snapshot.tasks.filter(task => task.status === "running" && task.mode === "background"
    && (snapshot.foregroundStopScope === "all" || snapshot.foregroundStopScope === "subagents" && task.kind === "subagent"));
}

/** Only a worker that lists its tasks and declares its stop scope verifies what
 * a stop reaches. An unverified snapshot alone never blocks stopping. */
export function stopScopeUnverified(snapshot?: EngineTaskSnapshot) {
  return !snapshot?.supported || !snapshot.foregroundStopScope;
}

/** Show the confirmation dialog only for verified affected tasks in this chat. */
export function shouldConfirmTurnStop(tasks: readonly { id: string; label: string }[]): boolean {
  return tasks.length > 0;
}

/** Engines whose foreground turn stop also interrupts running background work. */
export function engineForegroundStopAffectsBackground(engine: Bot["engine"] | undefined): boolean {
  return engine === "claude" || engine === "deepseek";
}

export function turnStopImpact(messages: Message[], bots: Pick<Bot, "id" | "engine">[], conversationId: string, botId?: string) {
  const rows = messages.filter(message => message.conversationId === conversationId && message.authorType === "bot" && (!botId || message.authorId === botId) && message.status !== "deleted" && message.status !== "error");
  const foreground = rows.filter(message => !isAgentBusRecord(message) && !isTranscriptionMessage(message) && !isMessageContinued(message) && (message.blocks.some(block => block.type === "card" && clientNativeRun(block) && isRunActive(clientNativeRun(block)!.phase))
    || !message.blocks.some(block => block.type === "card" && clientAnyRun(block)) && ["pending", "streaming"].includes(message.status)));
  const risk = foreground.some(message => bots.some(bot => bot.id === message.authorId && engineForegroundStopAffectsBackground(bot.engine))
    && (message.blocks.some(block => block.type === "card" && clientNativeRun(block)?.current?.name === "background_review_wait" && clientNativeRun(block)?.current?.status === "waiting")
      || rows.some(other => other.authorId === message.authorId && other.blocks.some(block => block.type === "card" && block.extra?.scopedRun && clientAnyRun(block) && isRunActive(clientAnyRun(block)!.phase)))));
  const identity = JSON.stringify(foreground.map(message => [message.id, ...message.blocks.flatMap(block => block.type === "card" ? clientNativeRun(block)?.id ?? [] : [])]).sort((a, b) => a[0]!.localeCompare(b[0]!)));
  return { risk, identity };
}
