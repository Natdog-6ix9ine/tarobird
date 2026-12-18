import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export async function writeTestSkill(workspace: string, root: string, name = "echo-proof", metadata = "") {
  const directory = path.join(workspace, root, "skills", name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), "---\nname: " + name + "\ndescription: Test skill\n" + metadata + "---\nPrivate skill body\n");
}
