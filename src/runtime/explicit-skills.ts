export function explicitSkillNames(text: string | undefined): string[] {
  return [...new Set(Array.from((text ?? "").matchAll(/(?:^|\s)\$([a-z][a-z0-9_-]{0,79})(?=\s|$)/g), match => match[1]!))].slice(0, 8);
}
