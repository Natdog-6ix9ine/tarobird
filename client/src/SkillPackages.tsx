import { useState } from "react";
import { MAX_SKILL_PACKAGE_BYTES, skillPackageName, skillPackageSchema, type SkillPackage } from "../../src/client-protocol/skill-package.js";
import type { HubConnection } from "./connection.js";
import { exportAttachment } from "./attachment-export.js";

type Receipt = { bundle: SkillPackage; sha256: string };
export function SkillPackages({ connection }: { connection: HubConnection }) {
  const [name, setName] = useState("");
  const [review, setReview] = useState<{ source: "import" | "export"; receipt: Receipt }>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const verify = (value: Receipt): Receipt => {
    if (!/^[a-f0-9]{64}$/.test(value.sha256)) throw Error("Invalid SHA-256");
    return { bundle: skillPackageSchema.parse(value.bundle), sha256: value.sha256 };
  };
  const inspect = async (load: () => Promise<Receipt>, source: "import" | "export") => {
    setBusy(true); setNotice(""); setReview(undefined);
    try { setReview({ source, receipt: verify(await load()) }); }
    catch { setNotice("无法读取 Skill 包。仅支持有效的用户共享 Skill，且不可包含凭证文件或符号链接。"); }
    finally { setBusy(false); }
  };
  const submit = async () => {
    if (!review || busy || connection.isReadOnly || connection.state.user?.role !== "owner") return;
    setBusy(true); setNotice("");
    try {
      if (review.source === "export") {
        const delivered = await exportAttachment(new Blob([JSON.stringify(review.receipt)], { type: "application/json" }), review.receipt.bundle.name + ".taroskill.json");
        setNotice(delivered ? "已导出，可通过会话附件发送到其他主机。" : "未导出。");
      } else {
        await connection.http("/api/skills/package", { method: "POST", body: JSON.stringify({ ...review.receipt, confirm: true }) });
        setNotice("已导入到此主机的共享 Skills，不会自动启动 Bot 或运行 Skill。");
      }
      setReview(undefined);
    } catch (error) { setNotice(error instanceof Error && error.message === "skill_package_exists" ? "该主机已有同名 Skill，不会覆盖。" : "未完成，请检查文件或主机权限后重试。"); }
    finally { setBusy(false); }
  };
  return <details><summary>跨主机共享 Skills</summary><p>共享包只包含 Skill 文件，不自动同步 MCP。导出前请检查是否含有私密内容。</p>
    <label>Skill 文件夹名<input value={name} onChange={event => setName(event.target.value)}/></label>
    <button type="button" disabled={busy || !skillPackageName.safeParse(name).success} onClick={() => void inspect(() => connection.http<Receipt>("/api/skills/package?name=" + encodeURIComponent(name)), "export")}>预览导出</button>
    <label>选取 Skill 包<input type="file" accept=".json" disabled={busy} onChange={event => {
      const file = event.target.files?.[0]; event.target.value = "";
      if (file) void inspect(async () => { if (file.size > MAX_SKILL_PACKAGE_BYTES + 96 * 1024) throw Error("Package too large"); return JSON.parse(await file.text()) as Receipt; }, "import");
    }}/></label>
    {review && <div><p>{review.receipt.bundle.name} · SHA-256 {review.receipt.sha256}</p><ul>{review.receipt.bundle.files.map(file => <li key={file.path}>{file.path}</li>)}</ul><button type="button" disabled={busy} onClick={() => void submit()}>{review.source === "import" ? "确认导入到当前主机" : "确认导出"}</button></div>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
