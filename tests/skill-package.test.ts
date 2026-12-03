import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { exportSkillPackage, importSkillPackage } from "../src/runtime/skill-package.js";

it("transfers a portable Skill, rejects a bad digest, and never overwrites on import", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "skill-bundle-"));
  try {
    const source = path.join(temp, "source"), target = path.join(temp, "target");
    await mkdir(path.join(source, "sample-skill"), { recursive: true });
    await writeFile(path.join(source, "sample-skill", "SKILL.md"), "---\nname: sample-skill\n---\nFixture");
    await writeFile(path.join(source, "sample-skill", "example.txt"), "example");
    const { bundle, sha256 } = await exportSkillPackage(source, "sample-skill");
    await expect(importSkillPackage(target, bundle, "")).rejects.toThrow("skill_package_digest_mismatch");
    await expect(importSkillPackage(target, { ...bundle, files: [...bundle.files, { path: "../outside", data: "" }] }, sha256)).rejects.toThrow();
    await expect(importSkillPackage(target, bundle, sha256)).resolves.toMatchObject({ name: "sample-skill" });
    expect(await readFile(path.join(target, "sample-skill", "example.txt"), "utf8")).toBe("example");
    await expect(importSkillPackage(target, bundle, sha256)).rejects.toMatchObject({ code: "EEXIST" });
  } finally { await rm(temp, { recursive: true, force: true }); }
});
