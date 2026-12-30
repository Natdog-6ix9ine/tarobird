import path from "node:path";
import type { Project } from "../client-protocol/projects.js";
import type { BotMessages } from "./bot-messages.js";
import { HubError } from "./errors.js";
import { composeGuardianReviewPrompt, parseProjectVerdict, PROJECT_REVIEW_TIMEOUT_MS, type RiskLevel } from "./guardian-policy.js";
import {
  durableCardDecisionKey, ensureUpgradedReviewerPersona, hasSecretLikeContent, hasSecretValue, inspectHandoffActivity,
  liveTaskDecisionCardInTransaction, readDurableCardDecisionInTransaction, readTaskToolCardInTransaction,
  PROJECT_CARD_DELIVERY_TIMEOUT_MS, resolveWorkerSnapshot, sha256, withoutOwnPath, writeDurableCardDecisionInTransaction, type DurableCardDecision,
} from "./project-review.js";
import { TASK_REVIEW_REQUEST_PREFIX } from "./prompt-queue.js";
import type { HubStore } from "./store.js";

export type TaskReviewResult =
  | { state: "pending" }
  | { state: "allowed"; reason: string }
  | { state: "owner"; reason: string; riskLevel?: RiskLevel };

type TaskReviewInput = {
  project: Project;
  owner: string;
  task: { id: string; attempts: number; botId: string; conversationId: string; inputMessageId: string; title: string; goal: string; acceptance: string };
  requirementText: string;
  messageId: string;
  host: string;
  store: HubStore;
  messages: BotMessages;
  stateDir?: string;
  deliver: (botId: string) => Promise<void>;
  now: number;
};

type TaskDecision = Extract<DurableCardDecision, { task: object }>;
const pending = { state: "pending" } as const;
const stale = "The task, approval card or policy changed, or the owner already acted. Check the original card.";
const unavailable = "The approval Bot or delivery is unavailable. Check the original card.";
const ownerResult = (reason: string, riskLevel?: RiskLevel): Extract<TaskReviewResult, { state: "owner" }> =>
  ({ state: "owner", reason, ...(riskLevel ? { riskLevel } : {}) });

const shellTools = /^(?:bash|pwsh|powershell|shell|shell_command|exec_command)$/i;
const claudeShellTools = /^(?:bash|powershell)$/i;
const claudeShellKeys = new Set(["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"]);
const localTools = /^(?:git|node|npm|npx|pnpm|pnpx|yarn|bun|bunx|vitest|jest|tsc|python3?|pytest|pip3?|cargo|go|make|cmake|gradlew?|dotnet|mvn|uv)$/i;

/** Codex-style engines ask to leave the sandbox; DeepSeek Harness names the wider mode. */
const escalations = new Set<unknown>(["require_escalated", "danger-full-access"]);

type ShellCheck = { ok: true; command: string } | { ok: false; reason: string };

function dshShellInput(toolName: string, input: Record<string, unknown>): ShellCheck {
  const { command, justification, sandbox_permissions } = input;
  if (!shellTools.test(toolName) || typeof command !== "string" || typeof justification !== "string" || !justification.trim()
    || !escalations.has(sandbox_permissions)) return { ok: false, reason: "This is not a supported shell sandbox escalation." };
  return { ok: true, command };
}

/** Claude's Bash/PowerShell tool has no workdir or sandbox: its command runs with the owner's own account rights. */
function claudeShellInput(toolName: string, input: Record<string, unknown>): ShellCheck {
  if (!claudeShellTools.test(toolName)) return { ok: false, reason: "This is not a supported one-time shell approval." };
  if (Object.keys(input).some(key => !claudeShellKeys.has(key))) return { ok: false, reason: "This is not a supported one-time shell approval." };
  if (input.run_in_background !== undefined && input.run_in_background !== false) {
    return { ok: false, reason: "This command requires an owner decision." };
  }
  if (input.dangerouslyDisableSandbox !== undefined && input.dangerouslyDisableSandbox !== false) {
    return { ok: false, reason: "This command requires an owner decision." };
  }
  const { command, description, timeout } = input;
  if (typeof command !== "string" || !command.trim()
    || (description !== undefined && typeof description !== "string")
    || (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0))) {
    return { ok: false, reason: "This is not a supported one-time shell approval." };
  }
  return { ok: true, command };
}

const codexInputKeys = new Set(["method", "raw", "command", "reason", "itemId", "turnId", "cwd"]);
const codexRequestKeys = new Set(["kind", "threadId", "turnId", "itemId", "approvalId", "startedAtMs", "environmentId", "reason", "command", "cwd",
  "commandActions", "proposedExecpolicyAmendment", "availableDecisions"]);
/** Only the system's own shells: a program of the same name elsewhere could be anything. */
const codexShell = /^(?:"?(?:[a-z]:\\+Windows\\+System32\\+WindowsPowerShell\\+v1\.0\\+powershell\.exe|[a-z]:\\+Program Files\\+PowerShell\\+7\\+pwsh\.exe)"?(?: -NoProfile)? -Command|(?:\/usr)?\/bin\/(?:ba|z)?sh -l?c) (?:'([^']*)'|([\w./:=@-]+))$/i;
const consoleEncoding = /^\[Console\]::OutputEncoding\s*=\s*(?:\[System\.Text\.UTF8Encoding\]::new\(\$false\)|\[System\.Text\.Encoding\]::UTF8)\s*[;\n]\s*/i;

/** Codex wraps the command in a shell and may set the output encoding and pass on the exit code. A request for anything else goes to the owner. */
function codexShellInput(toolName: string, input: Record<string, unknown>): ShellCheck {
  const unsupported = { ok: false, reason: "This is not a supported one-time shell approval." } as const;
  const { method, raw, command, cwd } = input;
  if (toolName !== "Codex command approval" || method !== "item/commandExecution/requestApproval" || typeof command !== "string" || typeof cwd !== "string"
    || !raw || typeof raw !== "object" || Array.isArray(raw)) return unsupported;
  const request = raw as Record<string, unknown>;
  const unknown = (value: Record<string, unknown>, known: Set<string>) => Object.entries(value).some(([key, item]) => item !== null && !known.has(key));
  if (unknown(input, codexInputKeys) || unknown(request, codexRequestKeys) || request.command !== command || request.cwd !== cwd
    || (request.kind !== undefined && request.kind !== "command")) return unsupported;
  const match = codexShell.exec(command);
  if (!match) return { ok: false, reason: "This command requires an owner decision." };
  const script = (match[1] ?? match[2]!).replaceAll("\r\n", "\n").trim();
  return { ok: true, command: script.replace(consoleEncoding, "").replace(/\s*[;\n]\s*exit \$LASTEXITCODE$/i, "").trim() };
}

function requiresOwner(input: string): boolean {
  // Merging stderr into stdout and showing only some lines of the output change nothing about what the command does.
  const command = input.replace(/\s*\|\s*Select-Object\s+-(?:First|Last)\s+\d{1,5}\s*$/i, "").replace(/\s+2>&1\s*$/, "");
  if (/[;&|<>()$`%{}\r\n\0]/.test(command)) return true;
  const words = command.trim().replace(/["']/g, "").toLowerCase().split(/\s+/);
  if (words.some(word => /(?:^|[=:/\\])\.\.(?:$|[/\\])|(?:^|=)(?:[~/\\]|[a-z]:)/.test(word))) return true;
  const executable = words[0]?.split(/[\\/]/).at(-1)?.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
  if (!executable || !localTools.test(executable)) return true;
  const unescaped = words.slice(1).map(word => word.replace(/\\|\^/g, ""));
  if (unescaped.some(word => /^(?:merge|push|rebase|reset|update-ref|symbolic-ref|filter-branch|filter-repo|reflog|prune|publish|unpublish|release|release-it|semantic-release|deploy|delete|remove|rm|rimraf|unlink|rmdir|del|erase|rd|remove-item|ri|--amend|--delete|--force(?:-with-lease)?|--mirror|--prune|-d+|-f)(?:$|[=:])/.test(word))) return true;
  if (executable === "git") return !/^(?:status|diff|log|show|rev-parse|add|commit)$/.test(unescaped[0] ?? "");
  return /(?:^|\s)(?:-e|-c|--eval|--exec|--global|-g|--prefix|--cwd|--location|--user|--system)(?:[=\s]|$)/i.test(command);
}

function withinWorktree(worktree: string, cwd: unknown): boolean {
  if (cwd === undefined) return true;
  if (typeof cwd !== "string" || !cwd.trim()) return false;
  const relative = path.relative(worktree, path.resolve(worktree, cwd));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** A reply that already leans against the command goes to the owner and is never asked again. */
const leansAgainst = /\b(?:deny|escalate)\b|"risk_level"\s*:\s*"(?:high|critical)"/i;
const verdictFields = ["risk_level", "user_authorization", "outcome", "rationale"];
const repeatNote = (reply: string) => {
  const missing = verdictFields.filter(field => !reply.includes(`"${field}"`)).map(field => `"${field}"`).join(", ");
  return `\n\nYour previous reply was not usable${missing && `: it had no ${missing}`}. Judge the action again and return exactly one raw JSON object with all four fields, in this order: ${
    verdictFields.join(", ")}. "outcome" is your decision: "allow", "deny" or "escalate".`;
};

const active = new WeakMap<HubStore, Set<string>>();

export async function reviewTaskCard(input: TaskReviewInput): Promise<TaskReviewResult> {
  const running = active.get(input.store) ?? new Set<string>();
  active.set(input.store, running);
  const key = `${input.task.conversationId}:${input.messageId}`;
  if (running.has(key)) return pending;
  running.add(key);
  try {
    return await advanceReview(input);
  } catch {
    return ownerResult(unavailable);
  } finally {
    running.delete(key);
  }
}

async function advanceReview(input: TaskReviewInput): Promise<TaskReviewResult> {
  const { project, owner, task, messageId, host, store, messages, stateDir, deliver, now } = input;
  const db = store.db;
  const prepared = await db.transaction(async () => {
    const stored = await db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key GLOB ? AND json_extract(value,'$.messageId')=? LIMIT 1",
      [durableCardDecisionKey(task.conversationId, "*"), messageId]);
    if (stored) {
      const saved = JSON.parse(stored.value) as DurableCardDecision;
      if (!saved.task || saved.task.id !== task.id || saved.task.attempt !== task.attempts || saved.task.inputMessageId !== task.inputMessageId
        || saved.botId !== task.botId || saved.projectId !== project.id || saved.ownerId !== owner) return ownerResult(stale);
      return { saved, created: false as const };
    }

    const reviewer = project.workers?.find(item => item.id === project.approvalBotId);
    if (project.archived || project.approvalMode !== "auto" || !reviewer || reviewer.id === task.botId || reviewer.id === project.botId) {
      return ownerResult("No independent approval Bot is configured for automatic review.");
    }
    const card = await readTaskToolCardInTransaction(store, { ...task, ownerId: owner, messageId });
    if (!card) return ownerResult("This card is not an active one-time tool approval.");
    const evidence = card.evidence;
    if (!evidence) return ownerResult("The tool approval evidence is incomplete.");
    if (evidence.secretDetected) return ownerResult(evidence.secretValue ? "The tool approval may contain sensitive information." : "The tool approval mentions sensitive terms.");
    if (evidence.preTruncated) return ownerResult("The review evidence was truncated.");
    if (!card.value.projectCommand || card.value.projectCommand !== evidence.command) return ownerResult("The card does not match the requested operation.");
    const worker = await resolveWorkerSnapshot(store, owner, task.botId, stateDir);
    if (!worker) return ownerResult(unavailable);
    const shell = worker.engine === "claude"
      ? claudeShellInput(evidence.toolName, evidence.input)
      : worker.engine === "codex"
        ? codexShellInput(evidence.toolName, evidence.input)
        : dshShellInput(evidence.toolName, evidence.input);
    if (!shell.ok) return ownerResult(shell.reason);
    if (requiresOwner(shell.command)) return ownerResult("This command requires an owner decision.");

    const scope = await db.get<{ worktree: string; original_text: string; title: string; goal: string; acceptance: string }>(
      `SELECT t.worktree,t.title,t.goal,t.acceptance,r.original_text FROM sa2_tasks t
       JOIN sa2_requirements r ON r.id=t.requirement_id AND r.project_id=t.project_id WHERE t.id=?`, [task.id]);
    if (!scope?.worktree || !path.isAbsolute(scope.worktree) || scope.original_text !== input.requirementText || scope.title !== task.title
      || scope.goal !== task.goal || scope.acceptance !== task.acceptance
      || !withinWorktree(scope.worktree, evidence.input.workdir) || !withinWorktree(scope.worktree, evidence.input.cwd)) {
      return ownerResult("The command or task context cannot be bound to this task's own worktree.");
    }
    const saved: TaskDecision = {
      projectId: project.id, ownerId: owner, task: { id: task.id, attempt: task.attempts, inputMessageId: task.inputMessageId, worktree: scope.worktree },
      conversationId: task.conversationId, botId: task.botId, logicalRequestId: card.value.requestId,
      evidenceDigest: evidence.evidenceDigest, messageId, messageVersion: card.version,
      policyGeneration: project.policyGeneration ?? 0, reviewerId: reviewer.id, bot: reviewer.name,
      approvalMode: "auto", workerDigest: worker.digest, state: "pending_review",
      reviewRequestId: `${TASK_REVIEW_REQUEST_PREFIX}${sha256([task.conversationId, card.value.requestId])}`, startedAt: now, updatedAt: now,
    };
    if (await readDurableCardDecisionInTransaction(db, saved.conversationId, saved.logicalRequestId)
      || !await liveTaskDecisionCardInTransaction(store, saved, stateDir)) return ownerResult(stale);
    const prompt = taskPrompt(input, scope.worktree, worker.permission, worker.engine, evidence);
    if ("state" in prompt) return prompt;
    await writeDurableCardDecisionInTransaction(db, saved);
    return { saved, created: true as const, prompt: prompt.text };
  });
  if ("state" in prepared) return prepared;

  const { saved } = prepared;
  const current = () => readDurableCardDecisionInTransaction(db, saved.conversationId, saved.logicalRequestId);
  const outcome = (decision: DurableCardDecision | undefined): TaskReviewResult => {
    if (decision?.state === "allow_delivered") return { state: "allowed", reason: decision.reason ?? "One-time approval confirmed." };
    if (decision?.state === "allow_queued" || decision?.state === "reconciling" || decision?.state === "pending_review") return pending;
    return ownerResult(decision?.reason ?? stale, decision?.riskLevel);
  };
  const defer = (reason: string, riskLevel?: RiskLevel) => db.transaction(async () => {
    const decision = await current();
    if (decision?.state !== "pending_review") return outcome(decision);
    await writeDurableCardDecisionInTransaction(db, { ...decision, state: "escalate", reason, riskLevel, updatedAt: now });
    return ownerResult(reason, riskLevel);
  });
  const deliverQueued = async () => {
    const revoked = now - (saved.submittedAt ?? now) > PROJECT_CARD_DELIVERY_TIMEOUT_MS && await db.transaction(async () => {
      const decision = await current();
      if (decision?.state !== "allow_queued" || !decision.actionDeliveryId) return false;
      const action = await db.get("SELECT 1 FROM action_deliveries WHERE id=? AND status='pending' AND result_json IS NULL", [decision.actionDeliveryId]);
      if (!action) return false;
      await store.cancelPendingActionInTransaction(decision.actionDeliveryId);
      await writeDurableCardDecisionInTransaction(db, { ...decision, state: "escalate",
        reason: "The one-time approval did not reach the execution Bot. Check the original card.", updatedAt: now });
      return true;
    });
    if (revoked) return db.serial(async () => outcome(await current()));
    await deliver(task.botId).catch(() => undefined);
    return db.serial(async () => outcome(await current()));
  };
  if (saved.state === "allow_queued" || saved.state === "reconciling") return deliverQueued();
  if (saved.state !== "pending_review") return outcome(saved);
  const overdue = now - saved.startedAt > PROJECT_REVIEW_TIMEOUT_MS;
  const timedOut = "The approval Bot timed out.";

  const guard = async () => {
    const card = (await current())?.state === "pending_review" && await liveTaskDecisionCardInTransaction(store, saved, stateDir);
    if (!card) {
      throw new HubError("project_approval_stale", 409);
    }
    return card;
  };
  const identity = { sourceBotId: project.botId, requestId: saved.reviewRequestId };
  const guardHandoff = async () => { await guard(); };
  const requestReview = async (text: string, requestId = saved.reviewRequestId) => {
    await ensureUpgradedReviewerPersona(stateDir, saved.reviewerId);
    await messages.handoff(owner, project.conversationId, { ...identity, requestId, targetBotId: saved.reviewerId, targetHostId: host, text },
      guardHandoff, "Task tool approval");
    return pending;
  };
  try {
    const card = await db.serial(guard);
    if (prepared.created) return await requestReview(prepared.prompt);
    let response: Awaited<ReturnType<BotMessages["waitHandoff"]>>;
    try {
      response = await messages.waitHandoff(owner, project.conversationId, identity, guardHandoff, true);
    } catch (error) {
      if (!(error instanceof HubError && error.code === "agent_handoff_not_found")) throw error;
      if (overdue) return defer(timedOut);
      const worker = await db.serial(() => resolveWorkerSnapshot(store, owner, task.botId, stateDir));
      if (!worker || worker.digest !== saved.workerDigest || !card.evidence || card.evidence.secretDetected) return defer(stale);
      const prompt = taskPrompt(input, saved.task.worktree, worker.permission, worker.engine, card.evidence);
      if ("state" in prompt) return defer(prompt.reason);
      return await requestReview(prompt.text);
    }
    if (response.attention) return defer("The approval Bot itself needs an owner decision.");
    // An answer that arrived counts, even when it is read late.
    if (response.status === "pending") return overdue ? defer(timedOut) : pending;
    const checked = await inspectHandoffActivity(store, owner, project.conversationId, project.botId, saved.reviewRequestId, messages, guardHandoff, saved.reviewerId);
    if (!checked.ok) return defer(checked.reason);
    const parsed = response.status === "completed" && !response.truncated ? parseProjectVerdict(response.text) : undefined;
    if (!parsed) {
      const unusable = "No usable approval verdict was received.";
      if (saved.reviewRepeated || response.status !== "completed" || response.truncated || leansAgainst.test(response.text)) return defer(unusable);
      const worker = await db.serial(() => resolveWorkerSnapshot(store, owner, task.botId, stateDir));
      if (!worker || worker.digest !== saved.workerDigest || !card.evidence || card.evidence.secretDetected) return defer(stale);
      const prompt = taskPrompt(input, saved.task.worktree, worker.permission, worker.engine, card.evidence);
      if ("state" in prompt) return defer(prompt.reason);
      const requestId = `${saved.reviewRequestId}_2`;
      const repeated = await db.transaction(async () => {
        if ((await current())?.state !== "pending_review") return false;
        await writeDurableCardDecisionInTransaction(db, { ...saved, reviewRequestId: requestId, reviewRepeated: true, updatedAt: now });
        return true;
      });
      return repeated ? await requestReview(prompt.text + repeatNote(response.text), requestId) : defer(stale);
    }
    // "Reads no credentials" is a normal reason. Such a text is not repeated to the owner, but the decision stands.
    const verdict = hasSecretLikeContent(withoutOwnPath(JSON.stringify(parsed.reason), saved.task.worktree))
      ? { ...parsed, reason: "The approval Bot's explanation is hidden because it mentions sensitive terms." } : parsed;
    if (verdict.decision !== "allow") return defer(verdict.reason, verdict.riskLevel);

    const queued = await db.transaction(async () => {
      if ((await current())?.state !== "pending_review") return false;
      const card = await liveTaskDecisionCardInTransaction(store, saved, stateDir);
      if (!card?.action.actionId) return false;
      const clientActionId = saved.reviewRequestId;
      const frame = { v: 1, type: "interaction.submit", conversationId: task.conversationId, messageId,
        messageVersion: saved.messageVersion, actionId: card.action.actionId, values: {}, clientActionId };
      const actionDeliveryId = await store.enqueueActionInTransaction(owner, clientActionId, frame, task.botId, task.conversationId, {
        conversationId: task.conversationId, messageId, messageVersion: saved.messageVersion, userId: owner,
        actionId: card.action.actionId, tag: "button", name: card.action.name ?? card.action.actionId,
        value: { ...card.value, projectAuto: true }, values: {},
        decisionActor: { userId: owner, role: "owner", interactiveDecision: false, projectAuto: true },
      });
      await writeDurableCardDecisionInTransaction(db, { ...saved, state: "allow_queued", reason: verdict.reason, riskLevel: verdict.riskLevel,
        userAuthorization: verdict.userAuthorization, clientActionId, actionDeliveryId, submittedAt: now, updatedAt: now });
      return true;
    });
    return queued ? await deliverQueued() : defer(stale);
  } catch (error) {
    return defer(error instanceof HubError && error.code === "project_approval_stale" ? stale : unavailable);
  }
}

function taskPrompt(input: TaskReviewInput, worktree: string, permission: string, engine: string, evidence: { untrustedEvidence: unknown; preTruncated: boolean }) {
  const { project, task, requirementText } = input;
  if (hasSecretValue(JSON.stringify([project.name, project.approvalPolicy, requirementText, task.title, task.goal, task.acceptance]))) {
    return ownerResult("The task context may contain sensitive information.");
  }
  const prompt = composeGuardianReviewPrompt({
    reviewKind: "tool_card", projectName: project.name, approvalPolicy: project.approvalPolicy, workerPermission: permission,
    taskEscalation: { ownerText: requirementText, worktree, engine },
    planContext: { nodeTitle: task.title, goal: task.goal, acceptance: task.acceptance },
    untrustedEvidence: evidence.untrustedEvidence, preTruncated: evidence.preTruncated,
  });
  return prompt.truncated ? ownerResult("The review evidence was truncated.") : { text: prompt.prompt };
}
