import { isExplicitSkillName } from "../../src/runtime/explicit-skills.js";

export function skillQuery(text: string, caret: number) {
  const match = /(?:^|\s)\$([a-z0-9_:-]{0,161})$/.exec(text.slice(0, caret));
  if (!match) return;
  const query = match[1]!;
  const start = caret - query.length - 1;
  const end = caret + (/^[a-z0-9_:-]*/.exec(text.slice(caret))?.[0].length ?? 0);
  if ((query && !isExplicitSkillName(query.replace(/:$/, ":a"))) || (end < text.length && !/\s/.test(text[end]!))) return;
  return { start, end, query };
}
