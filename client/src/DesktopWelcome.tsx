import { defaultDeviceName } from "./device-presentation.js";
import { useEffect, useRef, useState } from "react";
import { invoke } from "./desktop-bridge.js";
import { ArrowLeft, ArrowRight, LoaderCircle, Monitor, ShieldCheck } from "lucide-react";
import { BrandMark } from "./BrandScenes.js";
import { CloudAccountEntry } from "./CloudMembershipSettings.js";
import type { PairingProps } from "./HostApp.js";
import { createIdentity } from "./identity.js";
import { cache, type Identity } from "./storage.js";
import { deleteNativeIdentity, nativePlatform } from "./native.js";
import { t } from "./i18n.js";
import { hostNameSchema } from "../../src/client-protocol/host-profile.js";
import { startupAttempt } from "./startup-diagnostics.js";
import { localControllerMessage, localHostStartIssueMessage } from "./local-controller-message.js";
import type { DesktopStartIssue } from "../../src/client-protocol/desktop-runtime.js";
import type { LocalControllerIssue } from "./local-controller.js";
import "./desktop-host.css";

export type DesktopHostStatus = { available: boolean; running: boolean; url?: string; publicKey?: string; hostName?: string; directoryState?: string; startIssue?: DesktopStartIssue };
export function DesktopWelcome({ remote, resume, save, beforePair, discard, cancel }: Pick<PairingProps, "save" | "beforePair" | "discard" | "cancel"> & { remote: () => void; resume?: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [hostName, setHostName] = useState(() => defaultDeviceName(nativePlatform()));
  const nameEdited = useRef(false);
  useEffect(() => {
    let active = true;
    void invoke<DesktopHostStatus>("desktop_host", { action: "status" }).then(host => {
      const name = hostNameSchema.safeParse(host?.hostName);
      if (active && !nameEdited.current && name.success) setHostName(name.data);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const start = async () => {
    const name = hostNameSchema.safeParse(hostName);
    if (!name.success || busy) return;
    nameEdited.current = true;
    setBusy(true); setError(""); let device: Identity | undefined;
    try {
      const host = await invoke<DesktopHostStatus>("desktop_host", { action: "start", device: { hostName: name.data } });
      // A newer database is refused before any Hub starts; retrying cannot help.
      if (!host.running && host.startIssue) throw new Error(localHostStartIssueMessage(host.startIssue));
      if (!host.running || !host.url || !host.publicKey) throw new Error(`desktop_host_operation_failed${host.directoryState ? `|reason=state_${host.directoryState}` : ""}`);
      const authoritativeName = hostNameSchema.safeParse(host.hostName);
      const savedName = authoritativeName.success ? authoritativeName.data : name.data;
      await beforePair?.(host.publicKey);
      device = await createIdentity(savedName, [{ name: "Direct", url: host.url }]);
      device.hubPublicKey = host.publicKey; device.deployment = "computer";
      await invoke("desktop_host", { action: "pair", device: { deviceId: device.deviceId, keyRef: device.keyRef, name: device.name, platform: device.platform, publicKey: device.publicKey } });
      if (save) await save(device, savedName); else await cache.saveIdentity(device);
      remote();
    } catch (e) {
      if (device) { if (discard) await discard(device).catch(() => undefined); else if (device.keyRef) await deleteNativeIdentity(device.keyRef).catch(() => undefined); }
      const diagnostic = startupAttempt("start", e), directoryIssue = diagnostic.reason?.startsWith("state_") && diagnostic.reason !== "state_validation_failed" ? diagnostic.reason.slice(6) as LocalControllerIssue : undefined;
      setError(directoryIssue ? localControllerMessage(directoryIssue) : String(e).includes("runtime_missing") ? t("此安装包缺少主机组件，请下载包含主机的桌面版本。") : e instanceof Error && !e.message.startsWith("desktop_host_") ? e.message : t("主机未能启动，请重试。已有数据不会被覆盖。"));
    } finally { setBusy(false); }
  };
  return <main className="pairing-page"><section className="pairing-card desktop-welcome"><BrandMark/>
    <header className="pairing-heading"><h1>{t("从这台电脑开始")}</h1><p>{t("给本机起个名字，之后可以独立使用本机或加入网络。")}</p></header>
    <div className="desktop-host-name">
      <label htmlFor="desktop-host-name">{t("主机名称")}</label>
      <input id="desktop-host-name" value={hostName} maxLength={100} required autoComplete="off" disabled={busy} aria-describedby="desktop-host-name-help" onChange={event => { nameEdited.current = true; setHostName(event.target.value); }}/>
      <small id="desktop-host-name-help">{t("其他设备会用这个名称识别 Bot 所在的主机。")}</small>
    </div>
    <div className="host-choices">
      <button type="button" className="host-role host-role-primary" aria-label={t("开始连接")} disabled={busy || !hostNameSchema.safeParse(hostName).success} onClick={() => void start()}>
        <span className="host-role-icon" aria-hidden="true"><Monitor size={24} strokeWidth={1.6}/></span>
        <span className="host-role-copy"><strong>{busy ? t("正在准备主机…") : t("开始连接")}</strong><small>{t("准备本机后，可以扫码加入网络。")}</small></span>{busy ? <LoaderCircle className="spin" size={18}/> : <ArrowRight size={18} aria-hidden="true"/>}
      </button>
    </div>
    {error && <><p role="alert" className="error-text">{error}</p>{!resume && <><button type="button" disabled={busy} onClick={remote}>{t("先连接已有主机")}</button><p className="muted">{t("此方式先使用远程 Bot，本机尚未加入网络；准备好本机后可继续加入。")}</p></>}</>}
    {resume && <button type="button" className="secondary full" disabled={busy} onClick={resume}>{t("继续连接已有主机")}</button>}
    <p className="host-welcome-note">{t("运行 Bot 的主机需保持在线。手机和仅连接已有主机的电脑无需安装 CLI。")}</p>
    <CloudAccountEntry/>
    <footer><ShieldCheck size={14} aria-hidden="true"/>{t("只有经过你确认的设备才能访问 Bot。")}</footer>
    {cancel && <button type="button" className="pairing-host-cancel pairing-return-conversations" disabled={busy} onClick={cancel}><ArrowLeft size={16} aria-hidden="true"/>{t("返回会话")}</button>}
  </section></main>;
}
