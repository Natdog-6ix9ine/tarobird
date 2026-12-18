import { PROJECT_EDGE_LIMIT, PROJECT_NODE_LIMIT, type GraphIssue, type ProjectGraph, type projectGraphSchema } from "../../../src/client-protocol/projects.js";
import { t } from "../i18n.js";

type GraphError = NonNullable<ReturnType<typeof projectGraphSchema.safeParse>["error"]>;

export function graphNotice(graph: ProjectGraph, error: GraphError, sourceId?: string): string {
  const first = error.issues[0]!;
  const issue: GraphIssue | undefined = first.code === "custom" ? first.params?.graphIssue : undefined;
  const [collection, index, field] = first.path;
  const itemId = typeof index === "number" && (collection === "nodes" ? graph.nodes[index]?.id : graph.edges[index]?.fromNodeId);
  const nodeId = issue?.nodeId ?? (itemId || sourceId);
  const position = graph.nodes.findIndex(node => node.id === nodeId);
  const title = graph.nodes[position]?.title.trim() || (position < 0 && nodeId) || t("任务 {0}", position + 1);
  if (issue) {
    switch (issue.code) {
      case "duplicate_node": return t("「{0}」的节点标识重复。请删除重复节点后重新添加。", title);
      case "duplicate_edge_id": return t("「{0}」的连线标识重复。请删除重复连线后重新连接。", title);
      case "duplicate_link": return t("「{0}」的这个出口已连接到同一目标。请选择其他出口或目标。", title);
      case "duplicate_outcome_id": return t("「{0}」的出口标识重复。请删除重复出口后重新添加。", title);
      case "duplicate_outcome_name": return t("「{0}」的出口名称重复。请给每个出口取不同的名称。", title);
      case "mixed_branches": return t("「{0}」不能同时使用 IF/ELSE 和结果出口。请只保留一种分支方式。", title);
      case "unknown_outcome": return t("「{0}」的连线缺少有效出口。请在连线详情中重新选择来源出口。", title);
      case "unexpected_outcome": return t("「{0}」未设置结果分支。请先设置结果出口或重新连接。", title);
      case "shared_review_outcome": return t("「{0}」的返工出口不能共用。请选择其他出口或添加独立出口。", title);
      case "multiple_reviews": return t("「{0}」已有返工连线。要退回多个节点，请先设置结果分支。", title);
      case "branch_pair": return t("「{0}」只能有一条 IF 和一条 ELSE 连线。要增加出口，请改用结果分支或并行执行。", title);
      case "self_link": return t("「{0}」不能连接到自身。请选择其他节点。", title);
      case "missing_node": return t("「{0}」的连线缺少端点。请删除该连线并选择现有节点。", title);
      case "review_path": return t("「{0}」只能退回上游节点。请先从返工目标正向连接到「{0}」。", title);
      case "cycle": return t("「{0}」的正向连线形成了循环。请删除成环的连线，或改用返工连线。", title);
      case "review_deadlock": return t("「{0}」所在的返工区间会互相等待。请将审阅节点改为串行，或分开返工区间。", title);
    }
  }
  if (collection === "edges") return index === undefined
    ? t("无法从「{0}」连出：工作流最多有 {1} 条连线。请先删除不需要的连线。", title, PROJECT_EDGE_LIMIT)
    : t("「{0}」的连线字段「{1}」无效。请修改或重新连接。", title, String(first.path.at(-1)));
  if (collection === "nodes" && index === undefined) return t("「{0}」所在的工作流需要 1 至 {1} 个节点。请调整节点数量。", title, PROJECT_NODE_LIMIT);
  if (field === "title") return t("请为「{0}」填写不超过 60 个字符的节点名称。", title);
  if (field === "outcomes" && first.path.at(-1) === "name") return t("请为「{0}」的每个出口填写不超过 28 个字符的名称。", title);
  if (field === "outcomes" && first.path.length === 3) return t("「{0}」需要 2 至 5 个结果出口。请调整出口数量。", title);
  return t("「{0}」的字段「{1}」无效。请修改节点设置。", title, String(first.path.at(-1)));
}
