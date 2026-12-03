const skillName = "[a-z][a-z0-9_-]{0,79}";
const skillToken = new RegExp("(?:^|\\s)(\\$" + skillName + ")(?=\\s|$)", "g");
const fullSkillName = new RegExp("^" + skillName + "$");
export const isExplicitSkillName = (name: string): boolean => fullSkillName.test(name);

export function explicitSkillTokens(text: string): { name: string; start: number; end: number }[] {
  return Array.from(text.matchAll(skillToken), match => {
    const end = match.index! + match[0].length;
    return { name: match[1]!.slice(1), start: end - match[1]!.length, end };
  });
}

export function explicitSkillNames(text: string | undefined): string[] {
  return [...new Set(explicitSkillTokens(text ?? "").map(token => token.name))].slice(0, 8);
}
