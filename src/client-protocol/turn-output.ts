import { backgroundTaskNotice } from "./background-task.js";
import type { Block, CardElement } from "./index.js";

type RunCard = Extract<Block, { type: "card" }>;

export function runOutput(block: RunCard, finished: boolean) {
  const background = backgroundTaskNotice(block);
  const prose: CardElement[] = [], intermediate: CardElement[] = [];
  let pendingPanel = false;
  for (const [index, entry] of block.elements.entries()) {
    if (entry.type === "collapsible") {
      pendingPanel = finished;
      continue;
    }
    if (entry.type !== "markdown" || entry.id === "run_legacy_footer" || entry.id === "run_background_note"
      || (background && entry.id === "background_context")) continue;
    if (index === 0 && block.elements.length > 1 && !entry.id?.startsWith("md_")
      && !(finished && entry.text?.trim() === block.summary?.trim())) continue;
    if (finished && entry.id === "run_goal_banner") {
      if (entry.text) intermediate.push(entry);
      continue;
    }
    if (pendingPanel) {
      for (const previous of prose) intermediate.push(previous);
      prose.length = 0;
      pendingPanel = false;
    }
    if (finished ? entry.text?.trim() : entry.text) prose.push(entry);
  }
  return { prose, intermediate };
}

export function runAnswer(block: RunCard) {
  return runOutput(block, true).prose
    .filter(entry => entry.id !== "run_empty_answer" && entry.id !== "run_delivery_notice")
    .map(entry => entry.text).join("\n\n").trim();
}

export function runProse(block: RunCard) {
  return runOutput(block, false).prose;
}
