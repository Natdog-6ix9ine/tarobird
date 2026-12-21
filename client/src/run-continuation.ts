import { idSchema, type Block, type Message } from "../../src/client-protocol/index.js";
import { anyRun, nativeRun, runSummarySchema, type RunSummary } from "../../src/client-protocol/run.js";

/** Local client extension for `extra.nativeRun.continuedInMessageId` (H1 contract). */
export type ContinuedRunSummary = RunSummary & { continuedInMessageId?: string };

export function continuedInMessageId(block: { extra?: Record<string, unknown> } | undefined): string | undefined {
  const raw = block?.extra?.nativeRun;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = (raw as { continuedInMessageId?: unknown }).continuedInMessageId;
  if (typeof value !== "string") return undefined;
  const parsed = idSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Parse foreground `nativeRun`, tolerating `continuedInMessageId` even when
 * `runSummarySchema` in `src/client-protocol/run.ts` is strict without it. */
export function clientNativeRun(block: { extra?: Record<string, unknown> }): ContinuedRunSummary | undefined {
  const raw = block.extra?.nativeRun;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const hasKey = "continuedInMessageId" in raw;
  const rawContinued = hasKey ? (raw as { continuedInMessageId?: unknown }).continuedInMessageId : undefined;
  const continued = continuedInMessageId(block);
  if (rawContinued !== undefined && continued === undefined) return undefined;
  const direct = nativeRun(block);
  if (direct) return continued ? { ...direct, continuedInMessageId: continued } : direct;
  if (!hasKey) return undefined;
  const { continuedInMessageId: _omitted, ...rest } = raw as Record<string, unknown>;
  const parsed = runSummarySchema.safeParse(rest);
  if (!parsed.success) return undefined;
  return continued ? { ...parsed.data, continuedInMessageId: continued } : parsed.data;
}

export function clientAnyRun(block: { extra?: Record<string, unknown> }): ContinuedRunSummary | undefined {
  return clientNativeRun(block) ?? anyRun(block);
}

export function isBlockContinued(block: Block): boolean {
  return block.type === "card" && block.extra?.scopedRun === undefined && continuedInMessageId(block) !== undefined && clientNativeRun(block) !== undefined;
}

export function messageContinuedInId(message: Pick<Message, "authorType" | "blocks">): string | undefined {
  if (message.authorType !== "bot") return undefined;
  for (const block of message.blocks) {
    if (block.type !== "card" || block.extra?.scopedRun !== undefined) continue;
    const nextId = continuedInMessageId(block);
    if (nextId && clientNativeRun(block)) return nextId;
  }
  return undefined;
}

export function isMessageContinued(message: Pick<Message, "authorType" | "blocks">): boolean {
  return messageContinuedInId(message) !== undefined;
}

function isForegroundRunReply(message: Message): boolean {
  return message.blocks.some(
    block =>
      block.type === "card"
      && block.extra?.scopedRun === undefined
      && block.extra?.backgroundTask === undefined
      && clientNativeRun(block) !== undefined,
  );
}

function isSteeringUserMessage(message: Message): boolean {
  return message.authorType === "user" && message.blocks.some(block => block.type === "steering");
}

/** Ensure each continuation reply renders directly after the user's interjection,
 * and sealed segments stay before the interjection even on same-ms timestamps.
 * Returns `messages` unchanged when already in causal order. */
export function orderInterjectionMessages(messages: readonly Message[]): Message[] {
  if (messages.length <= 1) return messages as Message[];

  let hasInterjectionOrTie = false;
  for (const message of messages) {
    if (message.authorType === "user" && message.blocks.some(block => block.type === "steering")) {
      hasInterjectionOrTie = true;
      break;
    }
    if (message.authorType === "bot" && !message.forwardedFrom && messageContinuedInId(message)) {
      hasInterjectionOrTie = true;
      break;
    }
  }

  const byId = new Map<string, Message>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    byId.set(message.id, message);
    indexById.set(message.id, i);
    if (!hasInterjectionOrTie && message.authorType === "bot" && !message.forwardedFrom && message.replyTo) {
      const parentIdx = indexById.get(message.replyTo);
      if (parentIdx === undefined) {
        // Parent might appear later in the array on a same-ms UUID tie.
        hasInterjectionOrTie = true;
      }
    }
  }
  if (!hasInterjectionOrTie) return messages as Message[];

  const continuedTargets = new Set<string>();
  const sealedMessages: Array<{ message: Message; nextId: string }> = [];
  for (const message of messages) {
    if (message.authorType !== "bot" || message.forwardedFrom || message.status === "deleted") continue;
    const nextId = messageContinuedInId(message);
    if (nextId) {
      continuedTargets.add(nextId);
      sealedMessages.push({ message, nextId });
    }
  }

  const attachedToUser = new Map<string, Message[]>();
  const detachedToUser = new Map<string, string>();
  for (const message of messages) {
    if (message.authorType !== "bot" || message.forwardedFrom || message.status === "deleted" || !message.replyTo) continue;
    const userMsg = byId.get(message.replyTo);
    if (!userMsg || userMsg.authorType !== "user" || userMsg.conversationId !== message.conversationId) continue;
    const isTarget = continuedTargets.has(message.id);
    const isSteerReply = isSteeringUserMessage(userMsg) && isForegroundRunReply(message);
    if (!isTarget && !isSteerReply) continue;
    let group = attachedToUser.get(userMsg.id);
    if (!group) {
      group = [];
      attachedToUser.set(userMsg.id, group);
    }
    group.push(message);
    detachedToUser.set(message.id, userMsg.id);
  }

  const resolveSealedInterjectionUser = (sealed: Message, nextId: string): Message | undefined => {
    const nextMsg = byId.get(nextId);
    if (nextMsg?.replyTo) {
      const targetUser = byId.get(nextMsg.replyTo);
      if (targetUser && targetUser.authorType === "user" && targetUser.conversationId === sealed.conversationId) {
        return targetUser;
      }
    }
    // Before the new bot message arrives, break same-ms ties between the sealed segment and its steering input.
    for (const candidate of messages) {
      if (
        candidate.authorType === "user"
        && candidate.conversationId === sealed.conversationId
        && candidate.createdAt === sealed.createdAt
        && candidate.blocks.some(b => b.type === "steering" && b.botId === sealed.authorId)
      ) {
        return candidate;
      }
    }
    return undefined;
  };

  let alreadyOrdered = true;
  for (const [userId, replies] of attachedToUser) {
    const userIdx = indexById.get(userId)!;
    for (let offset = 0; offset < replies.length; offset++) {
      if (messages[userIdx + 1 + offset]?.id !== replies[offset]!.id) {
        alreadyOrdered = false;
        break;
      }
    }
    if (!alreadyOrdered) break;
  }
  if (alreadyOrdered) {
    for (const message of messages) {
      if (message.authorType !== "bot" || message.forwardedFrom || !message.replyTo) continue;
      const parent = byId.get(message.replyTo);
      if (parent && parent.authorType === "user" && indexById.get(parent.id)! > indexById.get(message.id)!) {
        alreadyOrdered = false;
        break;
      }
    }
  }
  if (alreadyOrdered) {
    for (const { message: sealed, nextId } of sealedMessages) {
      const steerUser = resolveSealedInterjectionUser(sealed, nextId);
      if (steerUser && indexById.get(sealed.id)! > indexById.get(steerUser.id)!) {
        alreadyOrdered = false;
        break;
      }
    }
  }
  if (alreadyOrdered) return messages as Message[];

  const base = messages.filter(message => !detachedToUser.has(message.id));
  const anchorInBase = (id: string): string => detachedToUser.get(id) ?? id;

  const constraints: Array<[string, string]> = [];
  for (const message of base) {
    if (message.authorType !== "bot" || message.forwardedFrom || !message.replyTo) continue;
    const parent = byId.get(message.replyTo);
    if (parent && parent.authorType === "user" && parent.id !== message.id) {
      constraints.push([parent.id, message.id]);
    }
  }
  for (const { message: sealed, nextId } of sealedMessages) {
    const steerUser = resolveSealedInterjectionUser(sealed, nextId);
    if (!steerUser) continue;
    const left = anchorInBase(sealed.id);
    if (left !== steerUser.id) {
      constraints.push([left, steerUser.id]);
    }
  }

  if (constraints.length > 0) {
    const maxPasses = base.length * 2;
    for (let pass = 0; pass < maxPasses; pass++) {
      let moved = false;
      const baseIndex = new Map<string, number>();
      for (let i = 0; i < base.length; i++) baseIndex.set(base[i]!.id, i);
      for (const [beforeId, afterId] of constraints) {
        const beforeIdx = baseIndex.get(beforeId);
        const afterIdx = baseIndex.get(afterId);
        if (beforeIdx === undefined || afterIdx === undefined || beforeIdx < afterIdx) continue;
        const [item] = base.splice(beforeIdx, 1);
        base.splice(afterIdx, 0, item!);
        moved = true;
        break;
      }
      if (!moved) break;
    }
  }

  const ordered: Message[] = [];
  for (const message of base) {
    ordered.push(message);
    const attached = attachedToUser.get(message.id);
    if (attached) ordered.push(...attached);
  }
  return ordered.length === messages.length ? ordered : (messages as Message[]);
}
