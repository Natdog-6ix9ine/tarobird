import { useEffect, useState, useSyncExternalStore } from "react";
import { timeoutSignal } from "./abort-signals.js";
import type { HubConnection } from "./connection.js";
import { t } from "./i18n.js";

export function DecisionPairing({ connection, disabled }: { connection: HubConnection; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<{ code: string; expiresAt: number }>();
  const [sponsoring, setSponsoring] = useState(false);
  const [code, setCode] = useState("");
  const [status, setStatus] = useState("");
  const state = useSyncExternalStore(notify => connection.subscribe(notify), () => connection.state);
  const owner = state.user?.role === "owner";
  useEffect(() => {
    if (!challenge) return;
    const timer = setTimeout(() => {
      setChallenge(undefined);
      setStatus(t("验证码已过期，请重新验证。"));
    }, Math.max(0, challenge.expiresAt - Date.now() - (state.serverTimeOffset ?? 0)));
    return () => clearTimeout(timer);
  }, [challenge, state.serverTimeOffset]);

  const verify = async (sponsor: boolean) => {
    if (busy || disabled) return;
    setBusy(true);
    setChallenge(undefined);
    setStatus("");
    const request = { method: "POST", signal: timeoutSignal(20_000) };
    try {
      if (sponsor) {
        await connection.http("/api/devices/decision-pairing/approve", { ...request, body: JSON.stringify({ code }) });
        setCode("");
        setSponsoring(false);
        setStatus(t("已恢复该设备的审批权限。"));
      } else {
        const result = await connection.http<{ verified: true } | { code: string; expiresAt: number }>("/api/devices/decision-pairing", request);
        if ("verified" in result) setStatus(t("此设备已可审批。"));
        else setChallenge(result);
      }
    } catch {
      setStatus(sponsor ? t("验证失败，请检查验证码和当前设备的审批权限。") : t("无法验证此设备，请检查连接和授权。"));
    } finally { setBusy(false); }
  };

  return <div>
    <div className="device-approval-actions">
      <button type="button" className="secondary" disabled={busy || disabled} onClick={() => void verify(false)}>{t("验证此设备的审批权限")}</button>
      {owner && <button type="button" className="secondary" disabled={busy || disabled} aria-expanded={sponsoring}
        onClick={() => { setSponsoring(!sponsoring); setCode(""); setChallenge(undefined); setStatus(""); }}>{t("为其他设备验证审批权限")}</button>}
    </div>
    {challenge && <p role="status" className="settings-note">{t("在同一主机已验证的所有者设备上，选择「为其他设备验证审批权限」，输入临时码：")} <strong aria-label={t("审批验证码")}>{challenge.code}</strong></p>}
    {owner && sponsoring && <form className="pair-approve" onSubmit={event => { event.preventDefault(); void verify(true); }}>
      <label>{t("其他设备的审批验证码")}<input inputMode="numeric" autoComplete="off" required pattern="[0-9]{8}" maxLength={8} value={code}
        disabled={busy || disabled} onChange={event => setCode(event.target.value.replace(/\D/g, ""))}/></label>
      <button type="submit" className="primary" disabled={busy || disabled || code.length !== 8}>{t("确认授予审批权限")}</button>
    </form>}
    {status && <p role="status" className="settings-note">{status}</p>}
  </div>;
}
