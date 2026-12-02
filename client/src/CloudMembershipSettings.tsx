import { useEffect, useRef, useState } from "react";
import type { CloudAccountSurface, CloudLoginFlow, CloudMembership, CloudOffer, CloudSession } from "./cloud-account.js";
import { bindCloudStore, CloudAccountError, cloudAccountSurface, getCloudMembership, getCloudOffers, loadCloudSession, pollCloudLogin, signOutCloudAccount, startCloudLogin } from "./cloud-account.js";
import { t, localeIntlTag, useLocale } from "./i18n.js";
import "./cloud-membership.css";

export function useCloudAccountSurface() {
  const [surface, setSurface] = useState<CloudAccountSurface>();
  useEffect(() => {
    let live = true;
    void cloudAccountSurface().then(next => { if (live) setSurface(next); });
    return () => { live = false; };
  }, []);
  return surface;
}

export function CloudAccountEntry() {
  const surface = useCloudAccountSurface();
  const [shown, setShown] = useState(false);
  if (!surface) return null;
  return <section className="cloud-membership-entry">
    <button type="button" className="secondary" aria-expanded={shown} onClick={() => setShown(value => !value)}>{t("云账号与会员")}</button>
    {shown && <CloudMembershipSettings surface={surface}/>}
  </section>;
}

type Login = { flow: CloudLoginFlow; until: number };
type Notice = { error?: boolean; key: string };
const active = (member: CloudMembership) => ["active", "grace"].includes(member.subscription?.status ?? "");

function periodText(value: string | undefined, locale: string) {
  const match = /^P([1-9][0-9]{0,2})([DWMY])$/.exec(value ?? "");
  if (!match) return;
  const units = { D: "day", W: "week", M: "month", Y: "year" } as const;
  const unit = units[match[2] as keyof typeof units];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(Number(match[1]));
}

function issue(error: unknown): Notice {
  if (error instanceof CloudAccountError && error.status === 429) return { error: true, key: "操作过于频繁，请稍后重试。" };
  return { error: true, key: "云账号暂不可用，请重试。" };
}

export function CloudMembershipSettings({ surface }: { surface: CloudAccountSurface }) {
  const { account, store } = surface;
  const locale = useLocale();
  const [session, setSession] = useState<CloudSession | null>();
  const [member, setMember] = useState<CloudMembership>();
  const [login, setLogin] = useState<Login>();
  const [offers, setOffers] = useState<CloudOffer[]>();
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const [awaitingStore, setAwaitingStore] = useState(false);
  const mounted = useRef(false);
  const locked = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function read(current: CloudSession, reconcile = false) {
    try {
      const next = await getCloudMembership(account, current, reconcile);
      if (mounted.current) setMember(next);
      return next;
    } catch (error) {
      if (error instanceof CloudAccountError && [401, 404].includes(error.status) && !reconcile) {
        await account.clearSession();
        await store?.bridge.clear().catch(() => undefined);
        if (mounted.current) { setSession(null); setMember(undefined); }
      }
      throw error;
    }
  }

  useEffect(() => {
    let live = true;
    void loadCloudSession(account).then(async current => {
      if (!live) return;
      setSession(current);
      if (current) await read(current).catch(error => { if (live) setNotice(issue(error)); });
    }).catch(error => {
      if (!live) return;
      setSession(null);
      setNotice(issue(error));
    });
    return () => { live = false; };
  // Hydrate once for a fixed native surface.
  }, [surface]);

  useEffect(() => {
    if (!login) return;
    let live = true;
    let timer: number;
    function schedule(seconds: number) { timer = window.setTimeout(() => { void poll(); }, seconds * 1000 + 150); }
    async function poll() {
      if (!login || !live) return;
      if (Date.now() >= login.until) {
        setLogin(undefined);
        setNotice({ error: true, key: "登录验证码已过期，请重新登录。" });
        return;
      }
      try {
        const result = await pollCloudLogin(account, login.flow);
        if (!live) {
          if (result.status === "authorized") {
            await account.request({ operation: "logout", input: { accessToken: result.accessToken } }).catch(() => undefined);
          }
          return;
        }
        if (result.status === "pending") { schedule(result.interval); return; }
        const credential = { accessToken: result.accessToken, expiresAt: result.expiresAt };
        setBusy(true);
        locked.current = true;
        try { await account.saveSession(credential); }
        catch (error) {
          await account.request({ operation: "logout", input: { accessToken: credential.accessToken } }).catch(() => undefined);
          throw error;
        } finally { locked.current = false; if (live) setBusy(false); }
        if (!live) return;
        setSession(credential);
        setLogin(undefined);
        setNotice(undefined);
        await read(credential).catch(error => { if (mounted.current) setNotice(issue(error)); });
      } catch (error) {
        if (!live) return;
        if (error instanceof CloudAccountError && error.status === 429) {
          schedule(Math.min(60, Math.max(login.flow.interval, error.retryAfter ?? 0)));
        } else if (error instanceof CloudAccountError && ![401, 404, 409, 410].includes(error.status)) {
          schedule(Math.max(8, login.flow.interval));
        } else {
          setLogin(undefined);
          setNotice(error instanceof CloudAccountError && error.status === 410 ? { error: true, key: "登录验证码已过期，请重新登录。" } : issue(error));
        }
      }
    }
    schedule(login.flow.interval);
    return () => { live = false; window.clearTimeout(timer); };
  }, [account, login]);

  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setNotice(undefined);
    try { await action(); }
    catch (error) { if (mounted.current) setNotice(issue(error)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  function start() {
    return run(async () => {
      const flow = await startCloudLogin(account);
      if (mounted.current) setLogin({ flow, until: Date.now() + flow.expiresIn * 1000 });
    });
  }

  async function bind() {
    if (!store || !session || !member) throw new Error();
    return bindCloudStore(store, session, member);
  }

  function restore() {
    if (!session || !store) return;
    void run(async () => {
      const bridge = await bind();
      const result = await bridge.restore();
      if (result.status === "cancelled") return;
      await updateAfterStore(session, true);
    });
  }

  async function updateAfterStore(current: CloudSession, restoration: boolean) {
    setOffers(undefined);
    setAwaitingStore(true);
    const next = await read(current, true).catch(() => read(current));
    if (active(next)) { setAwaitingStore(false); return; }
    if (restoration) setAwaitingStore(false);
    setNotice({ key: restoration ? "暂未找到与当前账号关联的有效订阅。" : "商店已受理，请稍后刷新会员状态。" });
  }

  function purchase(offer: CloudOffer) {
    if (!session || !member || !store) return;
    void run(async () => {
      if (active(await read(session, true))) { setOffers(undefined); return; }
      const bridge = await bind();
      const current = await getCloudOffers(bridge);
      if (!current.some(item => item.id === offer.id && item.productId === offer.productId && item.price === offer.price && item.period === offer.period)) {
        setOffers(current);
        setNotice({ key: "订阅方案已变化，请重新确认。" });
        return;
      }
      const result = await bridge.purchase({ packageId: offer.id });
      if (result.status === "cancelled") return;
      // A provider lookup may race the store notification. An unconfirmed
      // purchase has a status path and never changes the local entitlement.
      await updateAfterStore(session, false);
    });
  }

  if (session === undefined) return <p role="status">{t("正在读取会员状态…")}</p>;
  const expiry = member?.entitlement.expiresAt;
  const source = member?.subscription?.store;
  const storeLabel = (key: string) => key === "app_store" ? "App Store" : "Google Play";
  const status = member?.entitlement.status;

  return <div className="cloud-membership">
    {session ? <>
      {member && <dl className="cloud-member-state">
        <div><dt>{t("TaroBird 账号")}</dt><dd>…{member.id.slice(-8)}</dd></div>
        <div><dt>{t("会员状态")}</dt><dd>{status === "active" ? t("有效") : status === "grace" ? t("宽限期") : status === "expired" ? t("已到期") : status === "revoked" ? t("已停用") : t("未开通")}</dd></div>
        {expiry && <div><dt>{t("有效期至")}</dt><dd><time dateTime={expiry}>{new Intl.DateTimeFormat(localeIntlTag(locale), { dateStyle: "medium" }).format(new Date(expiry))}</time></dd></div>}
        {source && <div><dt>{t("购买来源")}</dt><dd>{storeLabel(source)}</dd></div>}
      </dl>}
      {store && member && <div className="cloud-member-actions">
        {!active(member) && !awaitingStore && !offers && <button type="button" className="primary" disabled={busy} onClick={() => { void run(async () => {
          const next = await read(session);
          if (!active(next)) setOffers(await getCloudOffers(await bindCloudStore(store, session, next)));
        }); }}>{t("查看订阅方案")}</button>}
        {!active(member) && !awaitingStore && offers?.map(offer => {
          const period = periodText(offer.period, localeIntlTag(locale));
          return period && <div key={offer.id} className="cloud-offer">
            <strong>{offer.title}</strong><span>{offer.price} / {period}</span>
            <button type="button" className="primary" disabled={busy} onClick={() => purchase(offer)}>{t("在 {0} 订阅", storeLabel(store.name))}</button>
          </div>;
        })}
        {offers?.length === 0 && <p>{t("商店暂未提供可订阅的方案。")}</p>}
        <button type="button" className="secondary" disabled={busy} onClick={restore}>{t("恢复购买")}</button>
        {source === store.name && <button type="button" className="secondary" disabled={busy} onClick={() => { void run(async () => { await (await bind()).manage(); }); }}>{t("管理订阅")}</button>}
        {source && source !== store.name && <p>{t("请到 {0} 管理订阅。", storeLabel(source))}</p>}
      </div>}
      {!store && member && !active(member) && <p className="settings-note">{t("订阅和恢复购买请使用商店版 TaroBird 手机 App。")}</p>}
      <div className="cloud-member-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => { void run(async () => {
          const next = await read(session, Boolean(store && awaitingStore));
          if (awaitingStore) {
            if (active(next)) setAwaitingStore(false);
            else setNotice({ key: "商店已受理，请稍后刷新会员状态。" });
          }
        }); }}>{t("刷新会员状态")}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { void run(() => account.openMemberSite({ device: false })); }}>{t("管理登录方式")}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { void run(async () => {
          await store?.bridge.clear();
          await signOutCloudAccount(account, session);
          setMember(undefined);
          setSession(null);
          setOffers(undefined);
          setAwaitingStore(false);
        }); }}>{t("退出登录")}</button>
      </div>
    </> : login ? <>
      <p>{t("用浏览器中的 Apple 或 Google 账号登录，然后输入这里显示的验证码。")}</p>
      <div className="cloud-member-code" aria-label={t("登录验证码")}>{login.flow.userCode}</div>
      <div className="cloud-member-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => { void run(() => account.openMemberSite({ device: true })); }}>{t("打开浏览器登录")}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { setLogin(undefined); setNotice(undefined); }}>{t("取消")}</button>
      </div>
    </> : <>
      <p>{t("在手机和电脑上登录同一个 TaroBird 账号，即可同步云会员。")}</p>
      <button type="button" className="primary" disabled={busy} onClick={() => { void start(); }}>{t("使用 Apple 或 Google 登录")}</button>
    </>}
    {busy && <p role="status">{t("正在处理…")}</p>}
    {notice && <p className={notice.error ? "error-text" : "settings-note"} role={notice.error ? "alert" : "status"}>{t(notice.key)}</p>}
  </div>;
}
