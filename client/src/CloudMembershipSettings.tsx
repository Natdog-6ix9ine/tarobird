import { useEffect, useRef, useState } from "react";
import type { CloudAccountSurface, CloudLoginFlow, CloudMembership, CloudOffer, CloudSession } from "./cloud-account.js";
import { reportPendingCheckout, cancelCloudCheckout, confirmCloudCheckout, bindCloudStore, CloudAccountError, cloudAccountSurface, getCloudMembership, getCloudOffers, loadCloudSession, pollCloudLogin, signOutCloudAccount, startCloudLogin } from "./cloud-account.js";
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
const active = (member: CloudMembership) => Boolean(member.storeSubscriptions?.length) || ["active", "grace"].includes(member.subscription?.status ?? "");
const checkoutProtectionMs = 72 * 3_600_000;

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
  const [pendingReport, setPendingReport] = useState<string>();
  const [awaitingStore, setAwaitingStore] = useState(false);
  const retryCheckoutAt = useRef(0);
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
    if (!restoration) retryCheckoutAt.current = Date.now() + checkoutProtectionMs;
    const next = await read(current, true).catch(() => read(current));
    if (active(next)) { setAwaitingStore(false); return; }
    if (restoration) setAwaitingStore(false);
    setNotice({ key: restoration ? "暂未找到与当前账号关联的有效订阅。" : "商店已受理，请稍后刷新会员状态。" });
  }

  function purchase(offer: CloudOffer) {
    if (!session || !member || !store) return;
    void run(async () => {
      const bridge = await bind();
      const current = await getCloudOffers(bridge);
      if (!current.some(item => item.id === offer.id && item.productId === offer.productId && item.price === offer.price && item.period === offer.period)) {
        setOffers(current);
        setNotice({ key: "订阅方案已变化，请重新确认。" });
        return;
      }
      if (!mounted.current) return;
      const checkout = await confirmCloudCheckout(account, session, store.name);
      if (checkout.account.id !== member.id) throw new Error("cloud_store_account_mismatch");
      if (!mounted.current) return;
      setMember(checkout.account);
      if (!checkout.allowed || active(checkout.account)) {
        setOffers(undefined);
        if (!active(checkout.account) && !checkout.account.checkoutReviewRequired) setNotice({key: !checkout.allowed && checkout.reason === "checkout_in_progress"
          ? "此账号已有购买请求正在处理，请稍后再试。" : "此账号暂时无法订阅，请核对云账号和原购买商店。"});
        return;
      }
      const result = await bridge.purchase({ packageId: offer.id, checkoutId: checkout.checkoutId });
      if (result.status === "pending" && result.paymentPending === true) {
        if (mounted.current) {
          setOffers(undefined);
          setAwaitingStore(true);
          setPendingReport(checkout.checkoutId);
          retryCheckoutAt.current = Date.now() + checkoutProtectionMs;
        }
        try {
          await reportPendingCheckout(account, session, checkout.checkoutId);
          if (mounted.current) {
            setPendingReport(undefined);
            retryCheckoutAt.current = Date.now() + checkoutProtectionMs;
          }
        } catch (error) {
          // A receipt can clear this reservation before the SDK report arrives.
          // Retrying a stale reservation cannot revive it.
          if (error instanceof CloudAccountError && error.status === 409) {
            if (mounted.current) setPendingReport(undefined);
            const next = await read(session);
            if (active(next)) { if (mounted.current) setAwaitingStore(false); return; }
          }
        }
        if (mounted.current) setNotice({key: store.name === "app_store"
          ? "App Store 正在等待付款或审批，请在 App Store 检查进度。"
          : "Google Play 正在等待付款，请在 Google Play 检查进度。"});
        return;
      }
      if (result.status === "cancelled") {
        await cancelCloudCheckout(account, session, checkout.checkoutId);
        return;
      }
      // A provider lookup may race the store notification. An unconfirmed
      // purchase has a status path and never changes the local entitlement.
      await updateAfterStore(session, false);
    });
  }

  if (session === undefined) return <p role="status">{t("正在读取会员状态…")}</p>;
  const expiry = member?.entitlement.expiresAt;
  const sources = member?.storeSubscriptions?.length ? member.storeSubscriptions.map(item => item.store)
    : member?.subscription?.store ? [member.subscription.store] : [];
  const storeLabel = (key: string) => key === "app_store" ? "App Store" : "Google Play";
  const status = member?.entitlement.status;

  return <div className="cloud-membership">
    {session ? <>
      {member && <dl className="cloud-member-state">
        <div><dt>{t("TaroBird 账号")}</dt><dd>…{member.id.slice(-8)}</dd></div>
        <div><dt>{t("会员状态")}</dt><dd>{status === "active" ? t("有效") : status === "grace" ? t("宽限期") : status === "expired" ? t("已到期") : status === "revoked" ? t("已停用") : t("未开通")}</dd></div>
        {expiry && <div><dt>{t("有效期至")}</dt><dd><time dateTime={expiry}>{new Intl.DateTimeFormat(localeIntlTag(locale), { dateStyle: "medium" }).format(new Date(expiry))}</time></dd></div>}
        {sources.length > 0 && <div><dt>{t("购买来源")}</dt><dd>{sources.map(storeLabel).join(" · ")}</dd></div>}
      </dl>}
      {member && active(member) && <p className="settings-note">{t("这份订阅可在同一云账号的 iPhone、Android 和电脑上使用。")}</p>}
      {member?.checkoutReviewRequired && <p className="settings-note" role="status">
        {t("上一笔购买仍待核对。请查看原商店订单，必要时联系 TaroBird 支持。")}
      </p>}
      {sources.length > 1 && <>
        <p>{t("两个商店都有有效订阅，请分别检查自动续费。")}</p>
        <dl className="cloud-member-state">{member?.storeSubscriptions?.map(item => <div key={item.store}>
          <dt>{storeLabel(item.store)}</dt>
          <dd>{item.state === "grace" ? t("宽限期") : t("有效")} · <time dateTime={item.expiresAt}>
            {new Intl.DateTimeFormat(localeIntlTag(locale), {dateStyle: "medium"}).format(new Date(item.expiresAt))}
          </time></dd>
        </div>)}</dl>
      </>}
      {store && member && <div className="cloud-member-actions">
        {!active(member) && !member.checkoutReviewRequired && !awaitingStore && !offers && <button type="button" className="primary" disabled={busy} onClick={() => { void run(async () => {
          const next = await read(session);
          if (!active(next) && !next.checkoutReviewRequired) setOffers(await getCloudOffers(await bindCloudStore(store, session, next)));
        }); }}>{t("查看订阅方案")}</button>}
        {!active(member) && !member.checkoutReviewRequired && !awaitingStore && offers?.map(offer => {
          const period = periodText(offer.period, localeIntlTag(locale));
          return period && <div key={offer.id} className="cloud-offer">
            <strong>{offer.title}</strong><span>{offer.price} / {period}</span>
            <button type="button" className="primary" disabled={busy} onClick={() => purchase(offer)}>{t("在 {0} 订阅", storeLabel(store.name))}</button>
          </div>;
        })}
        {offers?.length === 0 && <p>{t("商店暂未提供可订阅的方案。")}</p>}
        <button type="button" className="secondary" disabled={busy} onClick={restore}>{t("恢复购买")}</button>
        {sources.includes(store.name) && <button type="button" className="secondary" disabled={busy} onClick={() => { void run(async () => { await (await bind()).manage(); }); }}>{t("管理订阅")}</button>}
        {sources.filter(source => source !== store.name).map(source => <p key={source}>{t("请到 {0} 管理订阅。", storeLabel(source))}</p>)}
      </div>}
      {!store && member && !active(member) && <p className="settings-note">{t("订阅和恢复购买请使用商店版 TaroBird 手机 App。")}</p>}
      <p className="settings-note">{t("要换用另一种登录方式，请在当前账号内关联 Apple 或 Google。")}</p>
      <div className="cloud-member-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => { void run(async () => {
          if (pendingReport) {
            try {
              await reportPendingCheckout(account, session, pendingReport);
              retryCheckoutAt.current = Date.now() + checkoutProtectionMs;
            } catch (error) {
              if (!(error instanceof CloudAccountError && [404, 409, 410].includes(error.status))) throw error;
              retryCheckoutAt.current = 0;
            }
            setPendingReport(undefined);
          }
          const next = await read(session, Boolean(store && (awaitingStore || member?.checkoutReviewRequired)));
          if (awaitingStore) {
            if (active(next) || Date.now() >= retryCheckoutAt.current) setAwaitingStore(false);
            else setNotice({ key: "商店已受理，请稍后刷新会员状态。" });
          }
        }); }}>{t("刷新会员状态")}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { void run(() => account.openMemberSite({ device: false })); }}>{t("管理登录方式")}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { void run(async () => {
          await store?.bridge.clear();
          await signOutCloudAccount(account, session);
          setMember(undefined);
          setSession(null);
          setPendingReport(undefined);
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
      <p>{t("已经订阅？请先使用购买时登录的 Apple 或 Google 身份，取回已有会员。")}</p>
      <button type="button" className="primary" disabled={busy} onClick={() => { void start(); }}>{t("使用 Apple 或 Google 登录")}</button>
    </>}
    {busy && <p role="status">{t("正在处理…")}</p>}
    {notice && <p className={notice.error ? "error-text" : "settings-note"} role={notice.error ? "alert" : "status"}>{t(notice.key)}</p>}
  </div>;
}
