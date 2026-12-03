import { z } from "zod";

export const MAX_SKILL_PACKAGE_BYTES = 4 * 1024 * 1024;
export const skillPackageName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const forbidden = /^(?:[.]|(?:node_modules|credentials?|secrets?|auth|id_rsa|id_ed25519)(?:[.]|$)|(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[.]|$))|[.](?:key|pfx|p12|pem)$/i;
const safePart = (name: string) => /^[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(name) && !name.endsWith(".") && !forbidden.test(name);
const relativePath = z.string().max(240).refine(value => value.split("/").every(safePart));
const data = z.string().max(MAX_SKILL_PACKAGE_BYTES).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export const skillPackageSchema = z.object({ format: z.literal(1), name: skillPackageName, files: z.array(z.object({ path: relativePath, data }).strict()).min(1).max(128) }).strict().refine(bundle => {
  const names = new Set(bundle.files.map(file => file.path.toLowerCase()));
  return bundle.files.some(file => file.path === "SKILL.md") && names.size === bundle.files.length
    && bundle.files.reduce((sum, file) => sum + file.data.length, 0) <= MAX_SKILL_PACKAGE_BYTES
    && [...names].every(name => !name.split("/").slice(0, -1).some((_, index, parts) => names.has(parts.slice(0, index + 1).join("/"))));
});
export type SkillPackage = z.infer<typeof skillPackageSchema>;
