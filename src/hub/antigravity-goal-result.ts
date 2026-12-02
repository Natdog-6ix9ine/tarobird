import type { Block, Json } from "../client-protocol/index.js";

import { isGoalClearAction } from "../core/shared/goal-clear-command.js";

const marker = /\s*<!--\s*GOAL_CANCELLED\s*-->\s*$/;

export function isAntigravityGoalClear(text: string): boolean {
  const match = /^\/goal\s+([\s\S]+)$/i.exec(text.trim());
  return !!match && isGoalClearAction(match[1]!.trim(), true);
}

function trimMarker(text: string): string {
  return text.replace(marker, "");
}

function record(value: Json | undefined): Record<string, Json> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** The caller supplies the engine and original command provenance. Only the
 * reply and its mirrored summary are cleaned, not process or tool output. */
export function cleanAntigravityGoalResult(blocks: Block[]): Block[] {
  let changed = false;
  const cleaned = blocks.map(block => {
    if (block.type === "text") {
      const text = trimMarker(block.text);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    }
    if (block.type !== "card") return block;
    const summary = block.summary?.replace(marker, "");
    let update = summary !== block.summary;
    const elements = block.elements.map(element => {
      if (element.type !== "markdown" || typeof element.text !== "string") return element;
      const text = trimMarker(element.text);
      if (text === element.text) return element;
      update = true;
      return { ...element, text };
    });
    const extra = block.extra;
    const config = record(extra?.config);
    const preview = record(config?.summary);
    const content = preview?.content;
    const cleanContent = typeof content === "string" ? trimMarker(content) : content;
    if (cleanContent !== content && cleanContent !== undefined) update = true;
    if (!update) return block;
    changed = true;
    return {
      ...block, ...(summary !== undefined ? { summary } : {}), elements,
      ...(cleanContent !== content && cleanContent !== undefined
        ? { extra: { ...extra, config: { ...config, summary: { ...preview, content: cleanContent } } } } : {}),
    };
  });
  return changed ? cleaned : blocks;
}
