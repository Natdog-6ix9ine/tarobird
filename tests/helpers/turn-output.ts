import type { Block, CardElement } from "../../src/client-protocol/index.js";

type Card = Extract<Block, { type: "card" }>;
const markdown = (text: string, id?: string): CardElement => ({ type: "markdown", text, ...(id ? { id } : {}) });
const status = markdown("Status");
const panel: CardElement = { type: "collapsible", text: "Tool", children: [markdown("ELSE\nTool output", "md_99")] };
const done = (elements: CardElement[]): Card => ({ type: "card", extra: { nativeRun: { phase: "done" } }, elements });

export function splitReply(first: string, second: string): Card {
  return done([status, markdown("Early note", "md_0"), panel, markdown(first, "md_1"), markdown(second, "md_2"), panel]);
}

export const finalAnswerCases = [
  { name: "split answer before a trailing process panel", card: splitReply("First", "Second"), answer: ["First", "Second"] },
  ...["IF", "APPROVED", "R2"].map(code => ({ name: `split ${code} decision`, card: splitReply(code, "Evidence"), answer: [code, "Evidence"] })),
  { name: "goal and metadata", card: done([status, markdown("REVISE", "run_goal_banner"), markdown("Wait", "run_background_note"),
    markdown("Body", "md_0"), markdown("Footer", "run_legacy_footer")]), answer: ["Body"] },
  { name: "unnumbered legacy body", card: done([markdown("Legacy")]), answer: ["Legacy"] },
  { name: "legacy summary matching the first body", card: { ...done([markdown("Legacy"), panel]), summary: "Legacy" }, answer: ["Legacy"] },
  { name: "headerless segments in wire order", card: done([markdown("First", "md_9"), markdown("Last", "md_1")]), answer: ["First", "Last"] },
  { name: "unnumbered narration and answer", card: done([status, markdown("IF"), panel, markdown("Actual"), markdown("Body")]), answer: ["Actual", "Body"] },
  { name: "empty answer after a tool", card: splitReply("", "  "), answer: [] },
  { name: "goal without an answer", card: done([status, markdown("IF", "run_goal_banner"), panel]), answer: [] },
  { name: "only a tool", card: done([status, panel]), answer: [] },
  { name: "empty card", card: done([]), answer: [] },
];
