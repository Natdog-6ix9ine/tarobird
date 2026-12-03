import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_SKILL_PACKAGE_BYTES, skillPackageName, skillPackageSchema, type SkillPackage } from "../client-protocol/skill-package.js";

export function skillPackageDigest(bundle: SkillPackage): string {
  return createHash("sha256").update(JSON.stringify(bundle)).digest("hex");
}

export async function exportSkillPackage(root: string, identifier: string) {
  const name = skillPackageName.parse(identifier);
  const base = await realpath(root);
  const directory = path.join(base, name);
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw Error("skill_unavailable");
  const files: SkillPackage["files"] = [];
  let bytes = 0;
  async function add(current: string, prefix = "", depth = 0) {
    if (depth > 8) throw Error("skill_package_limit");
    const items = (await readdir(current)).sort();
    if (items.length > 128) throw Error("skill_package_limit");
    for (const item of items) {
      const file = path.join(current, item), relative = prefix + item;
      const info = await lstat(file);
      if (info.isSymbolicLink()) throw Error("skill_package_unsupported_file");
      if (info.isDirectory()) await add(file, relative + "/", depth + 1);
      else if (info.isFile()) {
        bytes += info.size;
        if (bytes > MAX_SKILL_PACKAGE_BYTES * 0.72 || files.length >= 128) throw Error("skill_package_limit");
        if (path.relative(directory, await realpath(file)).startsWith("..")) throw Error("skill_package_unsupported_file");
        files.push({ path: relative, data: (await readFile(file)).toString("base64") });
      } else throw Error("skill_package_unsupported_file");
    }
  }
  await add(directory);
  const bundle = skillPackageSchema.parse({ format: 1, name, files });
  return { bundle, sha256: skillPackageDigest(bundle) };
}

export async function importSkillPackage(root: string, input: unknown, sha256: string, authorize: () => Promise<void> = async () => {}) {
  const bundle = skillPackageSchema.parse(input);
  if (skillPackageDigest(bundle) !== sha256) throw Error("skill_package_digest_mismatch");
  await authorize();
  await mkdir(root, { recursive: true });
  const destination = path.join(await realpath(root), bundle.name);
  await mkdir(destination, { mode: 0o700 });
  for (const item of bundle.files) {
    if (item.path === "SKILL.md") continue;
    const file = path.join(destination, ...item.path.split("/"));
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, Buffer.from(item.data, "base64"), { flag: "wx", mode: 0o600 });
  }
  await authorize();
  await writeFile(path.join(destination, "SKILL.md"), Buffer.from(bundle.files.find(file => file.path === "SKILL.md")!.data, "base64"), { flag: "wx", mode: 0o600 });
  return { name: bundle.name, sha256 };
}
