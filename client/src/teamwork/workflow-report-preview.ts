import type { ProjectFlow } from "../../../src/client-protocol/projects.js";

const singleBudget = 1800;
const parallelBudget = 3600;

/** A display-only excerpt. The message keeps the exact complete Markdown. */
export function workflowMarkdownExcerpt(text: string, budget: number): string {
  if (text.length <= budget) return text;
  let end = budget;
  const paragraph = text.lastIndexOf("\n\n", end);
  const line = text.lastIndexOf("\n", end);
  if (paragraph >= budget * .85) end = paragraph;
  else if (line >= budget * .85) end = line;
  let excerpt = text.slice(0, end).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  let fence: { marker: string; length: number } | undefined;
  for (const line of excerpt.split(/\r?\n/)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1]![0]!, length = match[1]!.length;
    if (fence) {
      if (marker === fence.marker && length >= fence.length && !match[2]!.trim()) fence = undefined;
    } else if (marker !== "`" || !match[2]!.includes("`")) fence = { marker, length };
  }
  if (fence) excerpt += `\n${fence.marker.repeat(fence.length)}`;
  return excerpt + "\n\n…";
}

function openingParagraph(text: string) {
  const blocks: string[] = [];
  let lines: string[] = [];
  let fence: { marker: string; length: number } | undefined;
  const finishBlock = () => {
    if (lines.length) blocks.push(lines.join("\n"));
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      lines.push(line);
      if (marker && marker[1]![0] === fence.marker && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
    } else if (!line.trim()) finishBlock();
    else {
      lines.push(line);
      if (marker && (marker[1]![0] !== "`" || !marker[2]!.includes("`"))) fence = { marker: marker[1]![0]!, length: marker[1]!.length };
    }
  }
  finishBlock();
  const heading = (block: string) => /^(?: {0,3}#{1,6}(?:[ \t]+|$).*\n?)+$/.test(block)
    || /^[^\n]+\r?\n {0,3}(?:=+|-+)[ \t]*$/.test(block);
  const headingIndex = blocks.findIndex(heading);
  const opening: string[] = [];
  let hasHeading = false;
  for (const [index, block] of blocks.entries()) {
    opening.push(block);
    // Retain leading titles and notices, then include the first body paragraph.
    if (heading(block)) { hasHeading = true; continue; }
    const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(block);
    if (rule || /^ {0,3}>/.test(block) || !hasHeading && headingIndex > index) continue;
    break;
  }
  return opening.join("\n\n");
}

/** Use exact revision snapshots only to locate sink boundaries. Content always
 * comes from the published message, including when a run has since changed. */
export function workflowReportPreview(text: string, flows: readonly ProjectFlow[]): string {
  const sections: { start: number; end: number; heading: string; content: string }[] = [];
  for (const flow of flows) {
    if (flow.state !== "completed") continue;
    const forward = flow.graph?.edges.filter(edge => edge.relation !== "review_loop") ?? [];
    let after = 0;
    for (const [index, node] of flow.graph?.nodes.entries() ?? []) {
      const step = flow.progress?.[index];
      if (step?.state !== "completed" || forward.some(edge => edge.fromNodeId === node.id && (!edge.outcome || edge.outcome === step.selected))) continue;
      const heading = `### ${node.title.replace(/[\r\n]+/g, " ")}\n\n`;
      const content = (step.result || "本轮暂无结果。").trim();
      if (!content) continue;
      const start = text.indexOf(heading + content, after);
      if (start < 0) continue;
      const end = start + heading.length + content.length;
      sections.push({ start, end, heading, content });
      after = end;
    }
  }
  if (sections.length < 2) return workflowMarkdownExcerpt(text, singleBudget);
  sections.sort((a, b) => a.start - b.start);
  const overhead = text.length - sections.reduce((sum, section) => sum + section.content.length, 0);
  // Sink headings are never dropped, even with the maximum number of branches.
  const openings = sections.map(section => openingParagraph(section.content));
  const budgets = openings.map(() => 0);
  let remaining = parallelBudget - overhead;
  let active = openings.map((_, index) => index);
  while (remaining > 0 && active.length) {
    const share = Math.max(1, Math.floor(remaining / active.length));
    for (const index of active) {
      const allocation = Math.min(share, openings[index]!.length - budgets[index]!);
      budgets[index]! += allocation;
      remaining -= allocation;
    }
    active = active.filter(index => budgets[index]! < openings[index]!.length);
  }
  let preview = "", after = 0;
  for (const [index, section] of sections.entries()) {
    if (section.start < after) continue;
    preview += text.slice(after, section.start) + section.heading + workflowMarkdownExcerpt(openings[index]!, budgets[index]!);
    after = section.end;
  }
  return preview + text.slice(after);
}
