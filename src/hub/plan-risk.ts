/**
 * Host-side safety net for SuperAgent plans. The SA is instructed to mark
 * risky nodes gate:true, but a model can forget. Any node whose instruction
 * asks for a state-changing operation with external or hard-to-reverse
 * effects is gated here regardless of what the plan says. The gate then goes
 * through the normal reviewer (Guardian) / owner approval path.
 *
 * Deliberately conservative on recall for the dangerous classes and silent on
 * read-only phrasing ("只读", "不要提交", "do not push").
 */
export type PlanRisk = { kind: "git_write" | "git_publish" | "delete" | "publish" | "credentials" | "system"; label: string };

const NEGATION = /(不要|不得|禁止|切勿|别|无需|不用|不需要|不能|不可|严禁|避免|never|do\s+not|don['’]t|without|no)\s*[^。；;.!?\n]{0,12}$/i;

const RULES: { kind: PlanRisk["kind"]; label: string; re: RegExp }[] = [
  { kind: "git_publish", label: "推送到远端仓库", re: /\bgit\s+push\b|推送(到|至)?(远端|远程|github|仓库|origin)|\bpush\b[^。\n]{0,20}\b(origin|remote|github)\b/i },
  { kind: "git_write", label: "提交或改写 Git 历史", re: /\bgit\s+(commit|reset\s+--hard|rebase|merge|tag|cherry-pick|revert|stash\s+(drop|clear)|branch\s+-[dD]|clean\s+-[a-z]*f)|(本地)?提交(到|至)?\s*(本地)?\s*(git|仓库|版本库)|\bcommit\b(?![-_])|改写.{0,4}(git\s*)?(身份|user\.(name|email)|config)|git\s+config\s+(--(local|global)\s+)?user\./i },
  { kind: "delete", label: "删除文件", re: /\brm\s+-[a-z]*[rf]|\bdel\s+\/[sq]|Remove-Item\b|\brmdir\b|删除(文件|目录|文件夹|分支|记录)?|清空|\bunlink\b|\bdelete\s+(the\s+)?(file|folder|directory|branch)s?\b/i },
  { kind: "publish", label: "发布或部署", re: /\bnpm\s+publish\b|发布(到|至)?(npm|商店|线上|生产)|\bdeploy\b|部署(到|至)?|上线|\brelease\b[^。\n]{0,10}(tag|版本)/i },
  { kind: "credentials", label: "读取或改动凭据", re: /(密钥|令牌|token|api[\s_-]?key|password|密码|凭据|credential|\.env\b|ssh\s+key|私钥)/i },
  { kind: "system", label: "改动系统或全局配置", re: /(全局|global)\s*(配置|config|安装)|\bnpm\s+(i|install)\s+-g\b|注册表|regedit|setx\b|\bsudo\b|计划任务|schtasks|防火墙|firewall/i },
];

/** Returns the risks an instruction asks for, ignoring negated mentions. */
export function instructionRisks(text: string): PlanRisk[] {
  const found = new Map<PlanRisk["kind"], PlanRisk>();
  for (const rule of RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : rule.re.flags + "g");
    for (const match of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (match.index ?? 0) - 16), match.index ?? 0);
      if (NEGATION.test(before)) continue;
      found.set(rule.kind, { kind: rule.kind, label: rule.label });
      break;
    }
  }
  return [...found.values()];
}

/** Gates every risky node in place; returns the labels applied per node index. */
export function enforcePlanGates<N extends { instruction: string; title?: string; gate?: boolean }>(nodes: N[]): Map<number, PlanRisk[]> {
  const applied = new Map<number, PlanRisk[]>();
  nodes.forEach((node, index) => {
    const risks = instructionRisks(`${node.title ?? ""}\n${node.instruction}`);
    if (!risks.length) return;
    applied.set(index, risks);
    node.gate = true;
  });
  return applied;
}
