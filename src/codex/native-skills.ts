import path from "node:path";
import { z } from "zod";

const skillInventory = z.object({ data: z.array(z.object({ cwd: z.string(), skills: z.array(z.object({ name: z.string(), path: z.string(), enabled: z.boolean() })) })) });

export function nativeSkillInputs(value: unknown, cwd: string, names: string[]) {
  const parsed = skillInventory.safeParse(value);
  if (!parsed.success) return [];
  const available = parsed.data.data.filter(entry => path.relative(entry.cwd, cwd) === "").flatMap(entry => entry.skills);
  return names.flatMap(name => {
    const paths = [...new Set(available.filter(skill => skill.enabled && skill.name === name && path.isAbsolute(skill.path)).map(skill => skill.path))];
    return paths.length === 1 ? [{ type: "skill", name, path: paths[0]! }] : [];
  });
}
