/** Host-side audit of a finished workflow run (shared by the SuperAgent report prompt and the reply check).
 * Extracted from the X3 caveat extractor so both features use one implementation. */

const WORKFLOW_RUN_ID_IN_TEXT = /flow_[0-9a-f]{40}/g;
export const stripWorkflowRunIds = (text: string) => text.replace(WORKFLOW_RUN_ID_IN_TEXT, "（运行）");

const CAVEAT_MAX_CHARS = 160;
// Phrases that look like caveat signals but describe state or give advice, not a result:
// "没有运行中的工作流" (nothing running), "运行中", "排队中", "如果失败…", "失败时…".
const CAVEAT_NOT_A_RESULT = /没有(?:正在)?运行中|运行中|排队中|(?:如果|若|万一|如)[^，。；;]{0,12}(?:失败|报错|出错|超时)|(?:失败|出错|超时)(?:时|的话|后再)/g;
const CAVEAT_NEGATED_PHRASE = /(?:无|没有|未发现|未见|零)\s*(?:任何)?\s*(?:失败|错误|警告)(?:项|个|条|情况)?|0\s*(?:项|个|条|次)?\s*(?:失败|错误|警告)|no\s+(?:failures?|errors?|warnings?)|zero\s+(?:failures?|errors?|warnings?)|0\s+failed/gi;
const CAVEAT_SIGNAL = /失败|\bfail(?:ed|s|ing|ure|ures)?\b|\berrors?\b|错误|未执行|未运行|未跑|未测试|未验证|没有执行|没有运行|没有测试|\bskip(?:ped|ping)?\b|跳过|not\s+(?:run|executed|tested|verified)|\bcannot\b|can't|\bcould\s+not\b|\bunable\s+to\b|无法|警告|\bwarn(?:ing|ings|ed)?\b|non-?zero\s+exit|exit\s+(?:code|status)\s*[:=]?\s*[1-9]\d*|退出码\s*[:：=]?\s*[1-9]|非零退出|返回非零|超时|\btimed?\s*out\b|✗|缺\s*[A-Za-z0-9]|缺少|待安装|未安装|not\s+installed|missing\s+(?:tool|binary|dependency)|被拦截|拦截|拦住|阻断|\bblocked\b|pre-commit/i;

const SIDE_EFFECT_MAX_CHARS = 160;
const SIDE_EFFECT_NEGATED_PHRASE = /(?:无|没有|未发现|无任何)\s*副作用|no\s+side\s+effects?|只读|未改动|没有修改|未修改/gi;
const SIDE_EFFECT_SIGNAL = /已暂存|暂存了|暂存区|git add|git\s+reset|staged\b|staging area|git config|user\.name|user\.email|仓库级.*(?:身份|配置)|提交身份|core\.hooksPath|hooks?\/|钩子|privacy:setup|已安装|安装了|npm (?:install|ci)|side\s*effects?|副作用/i;
const SIDE_EFFECT_NOT_DONE = /未运行|未执行|未安装|没有安装|not\s+installed|skipped/;
// A side effect is something the node DID (past tense or an explicit 副作用 line).
// Commands merely mentioned in tables, docs or read-only checks (e.g. "| npm ci |") are not.
const SIDE_EFFECT_DONE = /已暂存|暂存了|显式暂存|已用|已(?:写入|修改|改写|设置|配置|安装|执行|运行|添加|通过|启用)|(?:写入|修改|改写|设置|配置|安装|执行|运行|添加)了|\b(?:ran|staged|installed|modified|wrote|configured|changed)\b|副作用\s*[:：]|side\s*effects?\s*:/i;
const SIDE_EFFECT_EXPLICIT = /副作用\s*[:：]|side\s*effects?\s*:|已暂存|暂存了|显式暂存|已写入/i;
const SIDE_EFFECT_READ_ONLY = /只读|read-only|核对|对比|比较|统计|\|/i;

function splitClauses(text: string): string[] {
  const clauses: string[] = [];
  let current = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "(" || ch === "（" || ch === "[" || ch === "【") depth++;
    else if (ch === ")" || ch === "）" || ch === "]" || ch === "】") depth = Math.max(0, depth - 1);
    if (depth === 0 && /[\n\r。；;，,!！?？]/.test(ch)) {
      if (current.trim()) clauses.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) clauses.push(current.trim());
  return clauses;
}

function cleanClause(clause: string, negated: RegExp): string {
  negated.lastIndex = 0;
  return clause.replace(negated, " ").replace(/\s+/g, " ").trim();
}

function displayClause(clause: string, max: number): string {
  return clause.length > max ? `${clause.slice(0, max - 1)}…` : clause;
}

/** Deterministic caveat scan over a node's complete result text (never a truncated preview). */
export function extractNodeCaveats(text: string): string[] {
  if (!text?.trim()) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const clause of splitClauses(text)) {
    const cleaned = cleanClause(clause, CAVEAT_NEGATED_PHRASE).replace(CAVEAT_NOT_A_RESULT, " ").trim();
    CAVEAT_SIGNAL.lastIndex = 0;
    if (!cleaned || !CAVEAT_SIGNAL.test(cleaned)) continue;
    const display = displayClause(cleaned, CAVEAT_MAX_CHARS);
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(display);
    if (hits.length >= 8) break;
  }
  return hits;
}

/** Deterministic scan for leftover side effects a node reports (staged files, git config, hooks…). */
export function extractNodeSideEffects(text: string): string[] {
  if (!text?.trim()) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const clause of splitClauses(text)) {
    const cleaned = cleanClause(clause, SIDE_EFFECT_NEGATED_PHRASE);
    SIDE_EFFECT_SIGNAL.lastIndex = 0;
    if (!cleaned || !SIDE_EFFECT_SIGNAL.test(cleaned)) continue;
    if (SIDE_EFFECT_NOT_DONE.test(cleaned)) continue;
    if (!SIDE_EFFECT_DONE.test(cleaned)) continue;
    if (SIDE_EFFECT_READ_ONLY.test(cleaned) && !SIDE_EFFECT_EXPLICIT.test(cleaned)) continue;
    const display = displayClause(cleaned, SIDE_EFFECT_MAX_CHARS);
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(display);
    if (hits.length >= 8) break;
  }
  return hits;
}

/** How the owner can undo the reported side effect, in the owner's language. */
export function undoHintForSideEffect(clause: string): string {
  if (/暂存|staged|git add|staging/i.test(clause)) return "回滚：在工程目录执行 `git restore --staged <文件>`（或 `git reset`）取消暂存";
  if (/git config|user\.name|user\.email|提交身份|仓库级.*(?:身份|配置)/i.test(clause)) return "回滚：`git config --local --unset <键名>`（如 user.name / user.email）";
  if (/hooks?|钩子|privacy:setup/i.test(clause)) return "回滚：恢复之前的 hooks 配置（检查 .git/hooks 与 core.hooksPath）";
  if (/安装|install|依赖|package/i.test(clause)) return "回滚：检查依赖或锁文件改动（`git status` / `git diff`），按需 `git restore`";
  return "回滚：先 `git status` / `git diff` 核对，再 `git restore <文件>` 或 `git restore --staged <文件>`";
}

export function formatSideEffectLine(clause: string): string {
  return `${clause} — ${undoHintForSideEffect(clause)}`;
}

function previewLine(text: string, max: number): string {
  const clean = text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const CAVEAT_TOKEN_STOP = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "was", "were", "be", "been",
  "with", "by", "at", "as", "it", "its", "this", "that", "these", "those", "from", "all", "any", "has",
  "have", "had", "will", "would", "can", "could", "should", "may", "might", "do", "does", "did", "also",
  "current", "currently", "only", "some", "more", "most", "into", "than", "then", "so", "but", "if", "when",
  "while", "which", "who", "what", "where", "why", "how",
]);

function caveatMentioned(caveat: string, reply: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
  const normalizedCaveat = normalize(caveat);
  const normalizedReply = normalize(reply);
  if (!normalizedCaveat || !normalizedReply) return false;
  if (normalizedReply.includes(normalizedCaveat)) return true;
  const main = caveat.replace(/[（(][^）)]*[）)]/g, " ");
  const tokens = [...new Set((main.toLowerCase().match(/[a-z][a-z0-9_.-]*|\d+/g) ?? [])
    .filter(token => (/^\d+$/.test(token) || token.length >= 2) && !CAVEAT_TOKEN_STOP.has(token)))];
  if (!tokens.length) return false;
  return tokens.every(token => normalizedReply.includes(token));
}

export function saReportClaimsSuccess(text: string): boolean {
  const cleaned = text.replace(/已完成[^\S\r\n]*·[^\S\r\n]*有问题|未(?:全部)?完成|未成功|没有成功|尚未完成|未能完成|未通过|无法完成|不成功|部分完成|未全部通过|没完成|没有完成/g, " ");
  return /无失败项?|无失败|没有失败|没有发现(?:任何)?(?:失败|错误|问题)|全部成功|均成功|全部通过|全部测试通过|全部完成|已全部完成|顺利完成|成功完成|已完成|已交付|一切正常|无异常|没有问题|任务完成|no\s+failures?|0\s+failed|all\s+(?:tests?\s+)?(?:passed|pass|green|successful|succeeded)|everything\s+(?:passed|succeeded|worked)/i.test(cleaned);
}

/** True when caveats existed, the SuperAgent mentioned none of them, and still claimed success. */
export function shouldAppendSaCaveatNotice(caveats: readonly string[], reply: string): boolean {
  if (!caveats.length) return false;
  if (caveats.some(caveat => caveatMentioned(caveat, reply))) return false;
  return saReportClaimsSuccess(reply);
}

export function formatSaCaveatNotice(caveats: readonly string[]): string {
  const shown = caveats.slice(0, 3).map(caveat => previewLine(caveat, 90));
  const more = caveats.length > 3 ? ` 等 ${caveats.length} 项` : "";
  return `⚠ 节点结果里还有未转述的问题：${shown.join("；")}${more}`;
}

const OWNER_SECTION = /需要你处理(?:\*\*|__)?\s*[:：]\s*([^\n]*)/g;
const OWNER_NONE = /^(?:无|没有|暂无|无其他|无需|none|nothing|n\/a)[。.!！\s]*$/i;

/** True when the Host found owner actions but the reply claims 「需要你处理：无」 or omits the list. */
export function shouldAppendOwnerActionNotice(ownerActions: readonly string[], reply: string): boolean {
  if (!ownerActions.length) return false;
  const sections = [...reply.matchAll(OWNER_SECTION)].map(match =>
    (match[1] ?? "").replace(/^(?:\*\*|__)\s*/, "").replace(/^(?:[-*+] |\d+[.)、]\s*)/, "").replace(/(?:\*\*|__)\s*$/, "").trim());
  if (!sections.length) return true;
  return sections.every(section => !section || OWNER_NONE.test(section));
}

export function formatOwnerActionNotice(ownerActions: readonly string[]): string {
  const shown = ownerActions.slice(0, 8).map(action => previewLine(action, 120));
  const more = ownerActions.length > 8 ? `\n- 等共 ${ownerActions.length} 项` : "";
  return [`需要你处理（系统核对）：`, ...shown.map(action => `- ${action}`)].join("\n") + more;
}
