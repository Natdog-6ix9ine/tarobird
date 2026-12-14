import { anySignal, timeoutSignal } from "./abort-signals.js";
import { pairingClockOffset, pairingRemaining } from "./pairing-time.js";
import { defaultDeviceName } from "./device-presentation.js";
import { isDirectRoute, isRelayRoute } from "../../src/client-protocol/routes.js";
import { rememberRouteTrust } from "./route-trust.js";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { ArrowLeft, ChevronLeft, ClipboardPaste, ImagePlus, LoaderCircle, Monitor, QrCode, ShieldCheck, Smartphone } from "lucide-react";
import type { BrowserPairingImport, PairingProps } from "./HostApp.js";
import type { HubConnection } from "./connection.js";
import { BrandMark, PairingIntro } from "./BrandScenes.js";
import { connectionConfiguration, multipathConfiguration } from "./connection-routes.js";
import { orderedRoutes, type Deployment } from "../../src/client-protocol/routes.js";
import { sameWorkspacePairingScope, workspaceJoinedSchema, workspacePairingScopeSchema, type WorkspacePairingScope } from "../../src/client-protocol/pairing-invites.js";
import { WORKSPACE_PAIRING_SUBMIT_PATH } from "../../src/client-protocol/workspace-pairing-transport.js";
import { createIdentity, randomNonce } from "./identity.js";
import { cache, type Route, type Identity, type PendingPairing } from "./storage.js";
import { nativePlatform, deleteNativeIdentity } from "./native.js";
import { t, useLocale } from "./i18n.js";
import { hubFetch, usesPinnedTransport } from "./transport.js";
import { connectionDiagnosticCode, connectionErrorMessage, connectionVerificationFailure, connectionVerificationMessage, nativeLifecycleErrorCode, preferredVerificationDiagnostic, validHubPublicKey } from "./connection-verification.js";
import { classifyRouteKind, diagnoseRouteFailures, routeDiagnosisMessage, type RouteDiagnosis, type RouteFailureAttempt } from "./route-diagnostics.js";
import { pairingInviteError } from "./pairing-invite-errors.js";
import { inspectBrowserPairingHash, stripBrowserPairingHash, type ConnectPayload } from "./web-browser.js";
import { PairingCandidateRaceError, racePairingCandidates, type PairingProbeSuccess } from "./pairing-candidate-race.js";
import { CloudAccountEntry } from "./CloudMembershipSettings.js";
import { raceWorkspaceRoutes, sealWorkspacePairingRequest, tryWorkspaceRoutes } from "./workspace-pairing.js";
import { proposeWorkspaceSharing, workspaceDeviceReceipt } from "./workspace-sharing.js";
import { BackoffGate } from "./retry-backoff.js";
import { DesktopHostInvite } from "./DesktopHostInvite.js";
import { prepareLocalNetworkSharing } from "./useDesktopHostAccess.js";

const PairingCode = lazy(() => import("./PairingCode.js").then(module => ({ default: module.PairingCode })));
const PairingScanner = lazy(() => import("./PairingCode.js").then(module => ({ default: module.PairingScanner })));
const PairingRouteOptions = lazy(() => import("./PairingRouteOptions.js").then(module => ({ default: module.PairingRouteOptions })));
const DesktopWelcome = lazy(() => import("./DesktopWelcome.js").then(module => ({ default: module.DesktopWelcome })));
const RepairHostRoute = lazy(() => import("./RepairHostRoute.js").then(module => ({ default: module.RepairHostRoute })));

class PairingRequestError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) { super(message); }
}
class PairingDiagnosticError extends Error {
  constructor(message: string, readonly diagnostic?: string) { super(message); }
}
const idle = { status: "offline" as const, error: undefined as string | undefined, awaitingApproval: false, routeDiagnosis: undefined };
const noopSubscribe = () => () => undefined;
export function Pairing({ connected, save, beforePair, discard, cancel, pendingConnection, manage, localConnection, manageConnections, existingHostStatus, existingWorkspaceDeviceName, browserImport, consumeBrowserImport, localHostReady = false }: PairingProps) {
  useLocale();
  const [preparedLocal, setPreparedLocal] = useState<Identity>();
  const [preparingLocal, setPreparingLocal] = useState(false);
  const saveLocal = async (identity: Identity, name: string) => {
    if (save) await save(identity, name); else await cache.saveIdentity(identity);
    if (preparingLocal) await connected(identity);
    setPreparedLocal(identity); setName(name);
  };
  const platform = nativePlatform(), desktop = platform === "macos" || platform === "windows", phone = platform === "ios" || platform === "android";
  const [remoteFallback, setRemoteFallback] = useState(false), [manual, setManual] = useState(platform === "web");
  const savedRequest = !!pendingConnection?.identity.pendingPairing;
  const remote = !preparingLocal && (localHostReady || !!preparedLocal || savedRequest || remoteFallback);
  const [hostName, setHostName] = useState(t("我的主机"));
  const [scan, setScan] = useState(false), [inputMode, setInputMode] = useState<"scan" | "text" | "image">("scan"), [optionsOpen, setOptionsOpen] = useState(false), [expectedKey, setExpectedKey] = useState<string>();
  const [invite, setInvite] = useState<string>();
  const [workspace, setWorkspace] = useState<WorkspacePairingScope>();
  const [directJoin, setDirectJoin] = useState<true>();
  const [workspaceRoutes, setWorkspaceRoutes] = useState<Route[]>();
  const [shareHost, setShareHost] = useState(false), [sharingNotice, setSharingNotice] = useState(""), [preparingSharing, setPreparingSharing] = useState(false);
  const localState = useSyncExternalStore(localConnection ? notify => localConnection.subscribe(notify) : noopSubscribe, () => localConnection?.state);
  const localManifest = localState?.network?.membership?.manifest;
  const sameWorkspace = workspace && localManifest?.v === 3 && localManifest.id === workspace.networkId
    && localManifest.authorityKey === workspace.authorityKey && workspace.authorityKey !== localConnection?.identity.hubPublicKey;
  const shareAvailable = desktop && !!localConnection && !!localState?.workspaceSharingAvailable
    && (!localManifest || !!sameWorkspace && localConnection.workspaceRejoinAvailable);
  const [requestError, setRequestError] = useState<string>();
  const [manualKey, setManualKey] = useState(""); const trustedKey = expectedKey ?? (manualKey.replace(/\s/g, "") || undefined);
  const [deployment, setDeployment] = useState<Deployment>(), [legacyDirect, setLegacyDirect] = useState<Route>(), [importedDirects, setImportedDirects] = useState<Route[]>([]), [importedRoutes, setImportedRoutes] = useState<Route[]>([]);
  const [address, setAddress] = useState(nativePlatform() === "web" && location.origin.startsWith("http") ? location.origin : ""), [relays, setRelays] = useState<Route[]>([]);
  const [editedName, setName] = useState<string>();
  const name = editedName ?? (workspace && existingWorkspaceDeviceName?.(workspace))
    ?? (workspace && desktop ? localState?.hostProfile?.name : undefined) ?? defaultDeviceName(platform);
  const [fromBrowserLink, setFromBrowserLink] = useState(false);
  const pairButton = useRef<HTMLButtonElement>(null), imported = useRef(false), failure = useRef<HTMLParagraphElement>(null);
  const handledBrowserImport = useRef(0);
  useEffect(() => {
    if (scan || !imported.current) return;
    imported.current = false;
    // The scanner restores its previous focus while closing. Reveal the next
    // explicit action afterwards, without opening the keyboard or submitting.
    const frame = requestAnimationFrame(() => {
      pairButton.current?.focus({ preventScroll: true });
      pairButton.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [scan, expectedKey, invite, fromBrowserLink]);
  const [createdIdentity, setIdentity] = useState<Identity>(), [alert, setAlert] = useState<{ message: string; diagnostic?: string }>(), [routeFailure, setRouteFailure] = useState<{ attempts: RouteFailureAttempt[]; configuredRoutes: Route[]; online: boolean; pendingConfirm?: boolean }>(), [busy, setBusy] = useState(false);
  const error = alert?.message ?? "", diagnostic = alert?.diagnostic;
  const clearError = () => setAlert(undefined);
  const showError = (message: string, diagnosticCode?: string) => setAlert(message ? { message, diagnostic: diagnosticCode } : undefined);
  const displayedError = routeFailure
    ? `${routeFailure.pendingConfirm ? `${t("配对申请结果待确认，请核对上次申请，不要重复创建设备。")} ` : ""}${diagnoseRouteFailures(routeFailure.attempts, { context: "pairing", configuredRoutes: routeFailure.configuredRoutes, online: routeFailure.online }).message}`
    : error;
  // On a short phone screen or desktop viewport the action sits near the bottom edge,
  // so a refusal below it would look like nothing happened. Reveal it; focus stays put.
  const revealFailure = () => { failure.current?.scrollIntoView({ block: "nearest", behavior: "instant" }); };
  useEffect(() => { if (displayedError) revealFailure(); }, [displayedError]);
  // "Connect a different host" sets the unanswered request aside without
  // touching it; the page only uses a pending connection of the shown identity.
  const [another, setAnother] = useState(false);
  const identity = createdIdentity ?? (another ? undefined : pendingConnection?.identity);
  const connection = pendingConnection && identity && pendingConnection.identity.deviceId === identity.deviceId ? pendingConnection : undefined;
  const joiningDesktop = desktop && (localHostReady || !!preparedLocal);
  const pending = identity?.pendingPairing;
  const pendingWorkspace = pending?.request?.workspace;
  const pendingSharing = pending?.request?.sharing;
  const legacyDesktopJoin = joiningDesktop && !pendingWorkspace;
  // Native phones: connection details were read, nothing is connected yet.
  // Derived only; the user still starts pairing and approves it elsewhere.
  const reviewing = phone && !!expectedKey && !pending;
  const trimmedAddress = address.trim();
  const parsedAddress = (() => { try { return trimmedAddress ? new URL(trimmedAddress) : undefined; } catch { return undefined; } })();
  const matchedLegacyDirect = legacyDirect && parsedAddress && legacyDirect.url === parsedAddress.origin ? legacyDirect : undefined;
  const directHost = parsedAddress?.hostname ?? "";
  const directRouteKind = trimmedAddress ? classifyRouteKind({ name: matchedLegacyDirect?.name ?? "Direct", url: trimmedAddress }) : undefined;
  const routeHosts = [
    ...(address ? [directHost || address] : []),
    ...relays.map((route) => { try { return new URL(route.url).hostname || route.url; } catch { return route.url; } }).filter(Boolean),
  ].filter((host, index, all) => all.indexOf(host) === index);
  const routeSummary = routeHosts.length ? routeHosts.join(" · ") : t("VPS 中转");
  const existingStatus = expectedKey && !pending ? existingHostStatus?.(expectedKey) : undefined;
  const tailscaleRoute = matchedLegacyDirect?.name === "Tailscale" || directRouteKind === "tailscale";
  const lanRoute = directRouteKind === "lan";
  const status = useSyncExternalStore(connection ? (notify) => connection.subscribe(notify) : noopSubscribe, () => connection?.state ?? idle);
  const statusError = routeDiagnosisMessage(status.routeDiagnosis) ?? status.error;
  const [now, setNow] = useState(Date.now), completing = useRef(false), admission = useRef(false);
  // A failed completion while still online retries with backoff.
  const completionBackoff = useRef(new BackoffGate(3_000, 60_000)), [completionRetry, setCompletionRetry] = useState(0);
  const activeAttempt = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => activeAttempt.current?.abort(), []);
  const remaining = pending ? pairingRemaining(pending.expiresAt, now, pending.serverTimeOffset) : 0;
  useEffect(() => { if (!pending) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [pending]);
  const renewPendingConnection = (targetConnection: HubConnection, targetPending: PendingPairing, payload: ConnectPayload) => {
    if (payload.hubPublicKey !== targetConnection.identity.hubPublicKey) throw new Error(t("这不是当前主机的二维码。请扫描此主机显示的连接二维码。"));
    const workspace = "workspace" in payload ? payload.workspace : undefined;
    if (!sameWorkspacePairingScope(workspace, targetPending.request?.workspace)) throw new Error(t("此邀请属于其他工作室。请扫描当前工作室的邀请。"));
    if (admission.current) throw new Error(t("正在核对上一份申请，请稍候。"));
    admission.current = true; setBusy(true); clearError(); setRouteFailure(undefined); setRequestError(undefined);
    void (async () => {
      const snapshot = { ...targetConnection.identity };
      const requestId = randomNonce();
      const sharing = workspace && targetPending.request?.sharing && localConnection
        ? await proposeWorkspaceSharing(localConnection, workspace, snapshot, requestId)
        : undefined;
      const directJoin = "directJoin" in payload ? payload.directJoin : undefined;
      const next: PendingPairing = { code: "", expiresAt: 0, request: { invite: payload.invite!, requestId, ...(workspace ? { workspace, ...(directJoin ? { directJoin } : {}) } : {}), ...(sharing ? { sharing } : {}) } };
      const scannedDirects = payload.routes.filter(isDirectRoute);
      const unchanged = !scannedDirects.length || scannedDirects.every(direct =>
        snapshot.routes.some(route => isDirectRoute(route) && route.url === direct.url && route.certificateAuthority === direct.certificateAuthority)
      );
      let repair;
      if (!unchanged) {
        const { renewedPairingRoutes } = await import("./RepairHostRoute.js");
        repair = renewedPairingRoutes(snapshot, payload);
      }
      await targetConnection.updateRoutes(repair?.routes ?? snapshot.routes, {
        expected: snapshot.routes, deployment: repair ? repair.deployment : snapshot.deployment, reason: "user",
        pairing: { next, expected: { code: targetPending.code, requestId: targetPending.request?.requestId } },
      });
    })()
      .then(() => { setAnother(false); setFromBrowserLink(false); setIdentity(targetConnection.identity); setNow(Date.now()); targetConnection.refreshCache(); })
      .catch(cause => showError(cause instanceof Error && cause.message === "pairing_route_confirmation_required" ? t("新连接码包含不同的公网地址或证书。请先通过「更新主机地址」核对并保存，再扫描此连接码。") : t("配对状态已变化，请重新检查连接。")))
      .finally(() => { admission.current = false; setBusy(false); });
  };
  const applyBrowserImport = (item: BrowserPairingImport) => {
    if (item.error) { showError(item.error); return; }
    const payload = item.payload;
    if (!payload) return;
    const activePendingConnection = connection?.identity.pendingPairing ? connection : pendingConnection?.identity.pendingPairing ? pendingConnection : undefined;
    if (activePendingConnection?.identity.pendingPairing) {
      if (payload.hubPublicKey === activePendingConnection.identity.hubPublicKey) {
        try { renewPendingConnection(activePendingConnection, activePendingConnection.identity.pendingPairing, payload); }
        catch (e) { showError(e instanceof Error ? e.message : t("连接失败")); }
        return;
      }
      // Switch cleanly to the new-host flow without wiping the imported payload.
      setAnother(true); setIdentity(undefined); setRequestError(undefined);
    }
    imported.current = true;
    setFromBrowserLink(true);
    setInvite(payload.invite);
    setWorkspace("workspace" in payload ? payload.workspace : undefined);
    setDirectJoin("workspace" in payload ? payload.directJoin : undefined);
    setWorkspaceRoutes("workspace" in payload ? payload.routes : undefined);
    setShareHost(false);
    setSharingNotice("");
    setDeployment(payload.deployment);
    // Same bookkeeping as a scanned code: the candidate list always belongs to
    // the details shown, never to an earlier scan of another host.
    const directRoutes = payload.routes.filter(isDirectRoute);
    setImportedRoutes(payload.routes);
    setImportedDirects(directRoutes);
    setLegacyDirect(directRoutes[0]);
    setAddress(directRoutes[0]?.url ?? "");
    setRelays(payload.routes.filter(isRelayRoute));
    setExpectedKey(payload.hubPublicKey);
    setManual(false);
    setOptionsOpen(false);
    clearError();
  };
  const applyBrowserImportRef = useRef(applyBrowserImport);
  applyBrowserImportRef.current = applyBrowserImport;
  useEffect(() => {
    if (!browserImport || handledBrowserImport.current === browserImport.serial) return;
    handledBrowserImport.current = browserImport.serial;
    consumeBrowserImport?.(browserImport.serial);
    applyBrowserImportRef.current(browserImport);
  }, [browserImport, consumeBrowserImport]);
  useEffect(() => {
    if (platform !== "web" || consumeBrowserImport) return;
    const capture = () => {
      const result = inspectBrowserPairingHash(window.location.hash, window.location.origin);
      if (result.kind === "none") return;
      stripBrowserPairingHash();
      if (result.kind === "valid") applyBrowserImportRef.current({ serial: 0, payload: result.payload });
      else if (result.kind === "origin_mismatch") applyBrowserImportRef.current({ serial: 0, error: t("此浏览器配对链接与当前访问地址不匹配，请使用目标主机生成的链接。") });
      else applyBrowserImportRef.current({ serial: 0, error: t("浏览器配对链接无效或不完整，请在已配对设备重新生成并打开。") });
    };
    capture();
    window.addEventListener("hashchange", capture);
    return () => window.removeEventListener("hashchange", capture);
  }, [platform, consumeBrowserImport]);
  // Actual authenticated readiness is the only success signal. Keep the code
  // durable across backgrounding/reload, and never enter a disconnected chat.
  useEffect(() => {
    if (desktop && !remote) return;
    if (status.status !== "online") { completing.current = false; return; }
    if (!identity || !pending || completing.current) return;
    completing.current = true;
    void (async () => {
      const scope = pending.request?.workspace;
      if (scope && connection) await workspaceDeviceReceipt(connection, scope).catch(() => { throw new Error(t("无法验证此设备已加入网络，请检查连接后重试。")); });
      await connected(identity);
      completionBackoff.current.succeeded("completion");
    })().catch((e: unknown) => {
      showError(e instanceof Error ? e.message : t("连接失败"));
      const delay = completionBackoff.current.failed("completion");
      setTimeout(() => { completing.current = false; setCompletionRetry(value => value + 1); }, delay);
    });
  }, [identity, pending, connection, status.status, connected, desktop, remote, completionRetry]);

  const requestPair = async (device: Identity, route: Route, key: string, request: NonNullable<PendingPairing["request"]>, signal: AbortSignal, encryptionKey?: CryptoKey): Promise<PendingPairing> => {
    const payload = { deviceId: device.deviceId, name: device.name, platform: device.platform ?? "web", publicKey: device.publicKey, ...request };
    const body = encryptionKey ? await sealWorkspacePairingRequest(payload, encryptionKey) : payload;
    const response = await hubFetch(route.url, encryptionKey ? WORKSPACE_PAIRING_SUBMIT_PATH : "/api/pair", key,
      { method: "POST", signal: anySignal([signal, timeoutSignal(request.workspace ? 6_000 : usesPinnedTransport() ? 15_000 : 10_000)]), body: JSON.stringify(body) });
    if (request.workspace && response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new PairingRequestError("pair_unavailable", t("配对请求失败"), true);
    }
    const result = await response.json().catch(error => {
      if (request.workspace && response.status >= 400 && response.status < 500) throw new PairingRequestError("pair_failed", t("配对请求失败"));
      throw error;
    }) as { code: string; expiresAt: number; hubPublicKey: string; serverTime?: number; error?: string; workspace?: unknown };
    if (!response.ok) {
      const code = result?.error;
      const invitationError = pairingInviteError(code); if (invitationError) throw new PairingRequestError(code!, invitationError);
      if (code === "pairing_already_pending") throw new PairingRequestError(code, t("主机上仍有这台设备的申请，但这里尚未收到配对码。旧申请最多 5 分钟后过期；请稍后重新扫码，或先用「核对上次申请」重试。"));
      if (response.status === 429) throw new PairingRequestError("rate_limited", t("操作过于频繁，请稍后重试。"));
      throw new PairingRequestError(code ?? "pair_failed", code === "device_already_registered" ? code : t("配对请求失败"));
    }
    if (key !== result.hubPublicKey) throw new Error("tls_identity_mismatch");
    const returnedWorkspace = workspacePairingScopeSchema.optional().parse(result.workspace);
    if (!sameWorkspacePairingScope(request.workspace, returnedWorkspace)) throw new Error("workspace_invitation_mismatch");
    const { invite: _invite, ...receipt } = request;
    if (request.directJoin) {
      workspaceJoinedSchema.parse(result);
      return { code: "", expiresAt: 0, joined: true, request: receipt };
    }
    if (!/^\d{8}$/.test(result.code) || !Number.isFinite(result.expiresAt)) throw new Error(t("配对请求失败"));
    return { code: result.code, expiresAt: result.expiresAt, request: receipt, serverTimeOffset: Number.isFinite(result.serverTime) ? result.serverTime! - Date.now() : pairingClockOffset(response.headers.get("date"), Date.now()) };
  };
  const workspaceRouteError = (error: unknown) => {
    if (!(error instanceof Error)) return;
    if (error.message === "workspace_routes_upgrade_required") return t("请更新协调主机后再使用工作室邀请。");
    if (error.message === "workspace_sharing_upgrade_required") return t("请更新协调主机后再申请共享本机。");
    if (error.message === "workspace_route_unavailable") return t("无法连接工作室。请确认协调主机正在运行，并连接邀请所用的网络后重试。");
  };
  const probeHealth = async (route: Route, key: string | undefined, signal?: AbortSignal) => {
    const response = await hubFetch(route.url, "/health", key, {
      // Pinned native probes run the 12 s TLS identity check first; stay above it.
      signal: signal ? anySignal([signal, timeoutSignal(usesPinnedTransport() ? 15_000 : 4000)]) : timeoutSignal(usesPinnedTransport() ? 15_000 : 4000),
      cache: "no-store",
    });
    const health = await response.json() as { ok?: boolean; publicKey?: string; pairingInvites?: number };
    if (!response.ok || health.ok !== true || typeof health.publicKey !== "string") throw new Error("hub_unavailable");
    if (key && health.publicKey !== key) throw new Error("tls_identity_mismatch");
    return { route, publicKey: health.publicKey, supportsInvites: health.pairingInvites === 1 };
  };
  const pair = async (event: FormEvent) => {
    event.preventDefault(); if (admission.current || preparingSharing) return; admission.current = true; setBusy(true); clearError(); setRouteFailure(undefined); setSharingNotice(""); let created: Identity | undefined, persisted = false;
    const attempt = new AbortController(); activeAttempt.current = attempt;
    try {
      if (!invite) throw new Error(pairingInviteError("invite_required"));
      const keepImportedDirects = importedDirects.length > 1
        && address.trim() === (legacyDirect?.url ?? "")
        && deployment !== "vps-relay";
      const { routes, deployment: routeDeployment } = workspaceRoutes ? { routes: workspaceRoutes, deployment } : keepImportedDirects
        ? multipathConfiguration(importedDirects, relays, importedRoutes, deployment)
        : connectionConfiguration(address, relays, deployment, legacyDirect);
      if (usesPinnedTransport() && routes.some((route) => route.url.startsWith("https:")) && !trustedKey) throw new Error(t("请扫描可信设备上的 Hub 二维码，或填写主机身份公钥。"));
      if (usesPinnedTransport() && trustedKey && !validHubPublicKey(trustedKey)) throw new Error("invalid_hub_key");
      rememberRouteTrust(routes, trustedKey);
      let key: string;
      let verifiedNetworkId: string | undefined;
      let identityRoutes = routes;
      if (workspace) {
        key = workspace.authorityKey;
        if (key !== trustedKey || !validHubPublicKey(key)) throw new Error("invalid_hub_key");
        const verified = await raceWorkspaceRoutes(routes, key, attempt.signal, shareHost && shareAvailable && !!localConnection?.workspaceRejoinAvailable, workspace.networkId);
        verifiedNetworkId = verified.networkId;
      } else {
        const pageOrigin = platform === "web" && location.origin.startsWith("http") ? location.origin : undefined;
        const ordered = orderedRoutes(routes);
        const pageOriginIndex = pageOrigin ? ordered.findIndex((route) => {
          try { return new URL(route.url).origin === pageOrigin; } catch { return false; }
        }) : -1;
        if (fromBrowserLink && (!pageOrigin || pageOriginIndex < 0)) {
          throw new Error(t("此浏览器配对链接与当前访问地址不匹配，请使用目标主机生成的链接。"));
        }
        let available: PairingProbeSuccess;
        if (pageOriginIndex >= 0) {
          // A browser page served by one of the routes pairs through that route
          // or not at all, so there is nothing to race: every probe is awaited
          // and the page's own address decides.
          const probes = await Promise.allSettled(ordered.map((route) => probeHealth(route, trustedKey, attempt.signal)));
          const pageProbe = probes[pageOriginIndex];
          if (!pageProbe || pageProbe.status !== "fulfilled") {
            const reason = pageProbe?.status === "rejected" ? pageProbe.reason : undefined;
            throw new PairingDiagnosticError(connectionVerificationMessage(connectionVerificationFailure(reason)) ?? t("当前页面的主机地址不可用或身份不匹配，已阻止切换到其他地址。"), connectionDiagnosticCode(reason));
          }
          if (fromBrowserLink) {
            const mismatch = probes.find((result) => result.status === "rejected" && connectionVerificationFailure(result.reason) === "identity-mismatch");
            if (mismatch && mismatch.status === "rejected") throw mismatch.reason;
          }
          available = pageProbe.value;
        } else {
          try {
            available = await racePairingCandidates(ordered, {
              probe: (route, signal) => probeHealth(route, trustedKey, signal),
            });
          } catch (raceError) {
            if (!(raceError instanceof PairingCandidateRaceError)) throw raceError;
            // No candidate answered as this host. The race kept what each one
            // failed with, so the reason shown is the one that was observed.
            const attempts: RouteFailureAttempt[] = [...raceError.attempts];
            const localCode = attempts.map((attempt) => nativeLifecycleErrorCode(attempt.error)).find(Boolean);
            if (localCode) throw new Error(connectionErrorMessage(localCode));
            const online = typeof navigator === "undefined" ? true : navigator.onLine;
            const diagnosis = diagnoseRouteFailures(attempts, { context: "pairing", configuredRoutes: routes, online });
            setRouteFailure({ attempts, configuredRoutes: routes, online });
            throw new PairingDiagnosticError(diagnosis.message, preferredVerificationDiagnostic(attempts.map((attempt) => attempt.error)).code);
          }
        }
        if (!available.supportsInvites) throw new Error(t("请先更新此主机，才能使用限时连接码配对新设备。"));
        key = available.publicKey;
        identityRoutes = [available.route, ...routes.filter(route => route.url !== available.route.url)];
      }
      if (attempt.signal.aborted) return;
      const replacement = await beforePair?.(key, workspace, verifiedNetworkId);
      if (attempt.signal.aborted) return;
      if (workspace && directJoin && shareHost && shareAvailable && localConnection) {
        try { if (!await prepareLocalNetworkSharing(localConnection, attempt.signal)) return; }
        catch { throw new Error(t("本机共享尚未准备好。可以先获得设备访问，再到设备与网络中开启共享。")); }
      }
      if (attempt.signal.aborted) return;
      const device = await createIdentity(name.trim(), identityRoutes); device.deployment = routeDeployment; device.hubPublicKey = key; created = device;
      if (attempt.signal.aborted) throw attempt.signal.reason;
      const requestId = randomNonce();
      let sharing: NonNullable<PendingPairing["request"]>["sharing"];
      if (workspace && shareHost && shareAvailable && localConnection) {
        try { sharing = await proposeWorkspaceSharing(localConnection, workspace, device, requestId); }
        catch {
          if (directJoin) throw new Error(t("本机共享尚未准备好。可以先获得设备访问，再到设备与网络中开启共享。"));
          setSharingNotice(t("本机共享尚未准备好。可以先获得设备访问，再到设备与网络中开启共享。"));
        }
      }
      if (attempt.signal.aborted) throw attempt.signal.reason;
      device.pendingPairing = { code: "", expiresAt: 0, request: { invite, requestId, ...(workspace ? { workspace, ...(directJoin ? { directJoin } : {}) } : {}), ...(sharing ? { sharing } : {}) } };
      if (save) await save(device, hostName, replacement || undefined); else await cache.saveIdentity(device);
      persisted = true;
      setIdentity(device); setNow(Date.now());
    } catch (e) {
      if (created && !persisted) { if (discard) await discard(created).catch(() => undefined); else if (created.keyRef) await deleteNativeIdentity(created.keyRef).catch(() => undefined); }
      if (!attempt.signal.aborted) showError(connectionVerificationMessage(connectionVerificationFailure(e)) ?? workspaceRouteError(e) ?? (e instanceof Error ? e.message : t("连接失败")), e instanceof PairingDiagnosticError ? e.diagnostic : connectionDiagnosticCode(e));
    } finally { if (activeAttempt.current === attempt) activeAttempt.current = undefined; admission.current = false; if (!attempt.signal.aborted) setBusy(false); }
  };
  const submitPending = async () => {
    const pendingConnection = connection;
    if (!identity?.hubPublicKey || !pendingConnection || admission.current || pendingConnection.identity.deviceId !== identity.deviceId || pendingConnection.identity.hubPublicKey !== identity.hubPublicKey) return;
    const request = identity.pendingPairing?.request; if (!request) return;
    const expected = { requestId: request.requestId, code: identity.pendingPairing!.code };
    admission.current = true; setBusy(true); clearError(); setRouteFailure(undefined); setRequestError(undefined);
    const failedAttempts: RouteFailureAttempt[] = [];
    const attempt = new AbortController(); activeAttempt.current = attempt;
    try {
      const active = identity.routes.find(route => route.url === pendingConnection.state.route?.url && route.certificateAuthority === pendingConnection.state.route?.certificateAuthority);
      const ordered = orderedRoutes(identity.routes);
      let fastWinner: Route | undefined;
      if (!request.workspace && !active && ordered.length > 1) {
        fastWinner = await racePairingCandidates(ordered, {
          probe: (route, signal) => probeHealth(route, identity.hubPublicKey, signal),
        }).then(winner => winner.route, () => undefined);
      }
      const routes = [active, fastWinner, ...ordered].filter((route): route is Route => !!route);
      let next: PendingPairing | undefined, failure: unknown;
      if (request.workspace) {
        const key = identity.hubPublicKey;
        rememberRouteTrust(identity.routes, key);
        const proposal = request.sharing?.proposal;
        const signal = anySignal([attempt.signal, timeoutSignal(24_000)]);
        next = await tryWorkspaceRoutes(identity.routes, key, signal,
          ({ route, encryptionKey }) => requestPair(identity, route, key, request, signal, encryptionKey),
          error => !(error instanceof PairingRequestError) || error.retryable,
          proposal?.v === 2 && !!proposal.admissionKey);
      } else {
        for (const route of routes.filter((route, index) => routes.findIndex(other => other.url === route.url) === index)) {
          try { next = await requestPair(identity, route, identity.hubPublicKey, request, attempt.signal); break; }
          catch (e) { if (attempt.signal.aborted || e instanceof PairingRequestError) throw e; failure = e; failedAttempts.push({ route, error: e }); }
        }
      }
      if (!next) throw failure ?? new Error("pairing_response_unknown");
      if (attempt.signal.aborted) return;
      await pendingConnection.cache.savePendingPairing(identity, next, expected);
      identity.pendingPairing = next; pendingConnection.identity.pendingPairing = next;
      setNow(Date.now()); pendingConnection.refreshCache(); pendingConnection.resume(true);
    } catch (e) {
      if (attempt.signal.aborted) return;
      if (e instanceof Error && e.message === "device_already_registered") { showError(t("已批准，正在重新连接。无需再次配对。")); pendingConnection.resume(true); }
      else if (!(e instanceof Error && e.message === "pairing_request_changed")) {
        if (e instanceof PairingRequestError && ["pairing_invite_invalid", "pairing_invite_expired", "pairing_invite_used"].includes(e.code)) {
          const { invite: _invite, ...receipt } = request;
          const cleared = { ...identity.pendingPairing!, request: receipt };
          try {
            await pendingConnection.cache.savePendingPairing(identity, cleared, expected);
            identity.pendingPairing = cleared; pendingConnection.identity.pendingPairing = cleared;
            pendingConnection.refreshCache();
          } catch { return; /* A newer request or approval must never be overwritten. */ }
        }
        setRequestError(e instanceof PairingRequestError ? e.code : undefined);
        const verification = connectionVerificationMessage(connectionVerificationFailure(e));
        if (verification) showError(verification, connectionDiagnosticCode(e));
        else if (workspaceRouteError(e)) showError(workspaceRouteError(e)!);
        else if (e instanceof PairingRequestError) showError(e.message);
        else if (failedAttempts.length) {
          const localCode = failedAttempts.map((attempt) => nativeLifecycleErrorCode(attempt.error)).find(Boolean);
          if (localCode) {
            showError(connectionErrorMessage(localCode));
          } else {
            const online = typeof navigator === "undefined" ? true : navigator.onLine;
            const diagnosis = diagnoseRouteFailures(failedAttempts, { context: "pairing", configuredRoutes: identity.routes, online });
            setRouteFailure({ attempts: failedAttempts, configuredRoutes: identity.routes, online, pendingConfirm: true });
            showError(`${t("配对申请结果待确认，请核对上次申请，不要重复创建设备。")} ${diagnosis.message}`, preferredVerificationDiagnostic(failedAttempts.map((attempt) => attempt.error)).code);
          }
        } else {
          showError(t("配对申请结果待确认，请核对上次申请，不要重复创建设备。"), connectionDiagnosticCode(e));
        }
      }
    } finally { if (activeAttempt.current === attempt) activeAttempt.current = undefined; admission.current = false; if (!attempt.signal.aborted) setBusy(false); }
  };
  const attempted = useRef(new Set<string>()), submitRef = useRef(submitPending); submitRef.current = submitPending;
  useEffect(() => {
    const requestId = pending?.request?.requestId;
    if (!busy && !admission.current && !(desktop && !remote) && connection?.identity.deviceId === identity?.deviceId && connection?.identity.hubPublicKey === identity?.hubPublicKey && !pending?.code && !pending?.joined && requestId && !attempted.current.has(requestId)) {
      attempted.current.add(requestId); void submitRef.current();
    }
  }, [connection, pending?.code, pending?.joined, pending?.request?.requestId, busy, desktop, remote]);
  // A different host starts from an empty form: details read for this request
  // (its invite, address and key) must not be submitted for another host.
  const startAnother = () => {
    setAnother(true); setIdentity(undefined); clearError(); setRouteFailure(undefined); setRequestError(undefined);
    setFromBrowserLink(false);
    setInvite(undefined); setExpectedKey(undefined); setManualKey(""); setDeployment(undefined); setLegacyDirect(undefined); setImportedDirects([]); setImportedRoutes([]); setRelays([]);
    setAddress(nativePlatform() === "web" && location.origin.startsWith("http") ? location.origin : ""); setManual(platform === "web"); setOptionsOpen(false); setHostName(t("我的主机"));
  };
  const relaySummary = (() => {
    const hasCf = relays.some(route => route.name === "Cloudflare");
    const hasVps = relays.some(route => route.name === "VPS");
    if (hasCf && hasVps) return t("VPS 中转 · Cloudflare Tunnel");
    if (hasCf) return "Cloudflare Tunnel";
    return t("VPS 中转");
  })();
  const routeHint = !workspace && expectedKey && (tailscaleRoute || lanRoute) && <p className="pairing-route-hint">{tailscaleRoute ? t("此连接使用 Tailscale。这台设备也需连接同一 Tailscale 网络，并允许访问目标主机；仅复制地址不会自动建立连接。") : t("此连接包含局域网地址。人在外面时需有可用的 Tailscale 或 VPS 线路；家里的 Wi-Fi 地址通常无法从外部直接访问。")}</p>;
  const useLocal = cancel ?? (preparedLocal ? () => { void Promise.resolve(connected(preparedLocal)).catch(e => showError(String(e))); } : undefined);
  const canReturnToSetup = desktop && !localHostReady && !preparedLocal && (remoteFallback || savedRequest);
  if (desktop && !remote) return <Suspense fallback={<div className="loading-screen"><BrandMark/><LoaderCircle className="spin" size={16}/></div>}><DesktopWelcome save={saveLocal} beforePair={beforePair} discard={discard} cancel={cancel} resume={preparingLocal ? () => setPreparingLocal(false) : undefined} remote={() => { setPreparingLocal(false); setRemoteFallback(true); }}/></Suspense>;
  return <main className="pairing-page"><div className="pairing-layout"><div className={`pairing-card${!pending && phone ? " pairing-phone-welcome" : ""}`}>
    {(canReturnToSetup || useLocal || another && !createdIdentity && savedRequest) && <nav className="pairing-navigation">
      {canReturnToSetup && <button type="button" className="pairing-host-cancel" disabled={busy} onClick={() => { setPreparingLocal(savedRequest); setRemoteFallback(false); showError(""); }}><ChevronLeft size={16}/>{t("返回开始")}</button>}
      {another && !createdIdentity && pendingConnection?.identity.pendingPairing && <button type="button" className="pairing-host-cancel" disabled={busy} onClick={() => { setAnother(false); showError(""); }}><ChevronLeft size={16}/>{t("返回配对申请")}</button>}
      {useLocal && <button type="button" className="pairing-host-cancel pairing-return-conversations" disabled={busy} onClick={useLocal}><ArrowLeft size={16} aria-hidden="true"/>{desktop && joiningDesktop && !pending ? t("暂不加入，使用本机") : t("返回会话")}</button>}
    </nav>}
    <BrandMark/>{joiningDesktop && pending && !pendingWorkspace && <ol className="pairing-journey" aria-label={t("加入步骤")}><li>{t("准备电脑")}</li><li aria-current="step">{t("手机确认连接")}</li><li>{t("确认加入网络")}</li></ol>}<h1>{pending ? t("用已配对设备确认") : platform === "web" && !workspace ? t("连接你的 TaroBird") : t("加入网络")}</h1>
    {sharingNotice && <p role="status">{sharingNotice}</p>}
    {pending?.request?.sharing && <p role="status">{t("设备访问和本机共享等待同一配对码的确认。")}</p>}
    {pending ? <section className="pairing-waiting">
      <p>{pending.joined ? t("已加入网络，正在连接…") : pending.request?.directJoin ? t("正在加入网络…") : !pending.code ? t("正在核对这台设备的配对申请。回执丢失时会复用原申请，设备身份不会重新生成。")
        : legacyDesktopJoin ? t("打开已配对手机的「设备与网络 › 输入配对码确认」，输入下方 8 位配对码。手机确认后，这里会继续设置本机线路并确认加入网络。")
        : pendingWorkspace ? t("在发送邀请的设备上打开「网络与连接 → 邀请设备」，输入下方 8 位配对码并确认。")
        : t("打开已配对手机或电脑的「设备与网络」，选择「输入配对码确认」，输入下方 8 位配对码。无需回到主机旁，确认后这里会自动进入聊天。")}</p>
      {pendingWorkspace ? <p className="muted">{t("网络「{0}」", pendingWorkspace.networkName)}</p> : identity?.hubPublicKey && <p className="muted">{t("目标主机身份尾号：{0}。请与手机上显示的尾号核对。", identity.hubPublicKey.slice(-8))}</p>}
      <p className="muted">{t("新设备：{0}", identity?.name ?? name)}</p>
      {pending.code && <><div className="pair-code" aria-label={t("配对码")}>{pending.code}</div>
      <p className="pairing-countdown">{remaining ? t("有效时间 {0}:{1}", Math.floor(remaining / 60), String(remaining % 60).padStart(2, "0")) : t("配对码已过期，请扫描新的限时连接码。")}</p></>}
      {!pending.request?.directJoin && <div role="status" className="pairing-connection-status">{remaining > 0 && <LoaderCircle className="spin" size={18}/>}<span>{status.status === "online"
        ? legacyDesktopJoin ? t("已连接，正在继续加入网络…")
          : pendingWorkspace ? t("已连接，正在验证工作室授权…") : t("已连接，正在打开聊天…")
        : !pending.code ? busy ? t("正在核对申请…") : t("配对申请结果待确认，请核对上次申请。") : !remaining ? t("配对码已过期，请扫描新的限时连接码。") : status.awaitingApproval ? t("等待已配对设备确认…") : t("正在连接主机…")}</span></div>}
      {displayedError && <p ref={failure} className="error-text" role="alert">{displayedError}</p>}
      <button className="secondary full" disabled={busy || status.status === "connecting"} onClick={() => { showError(""); completing.current = false; connection?.resume(true); }}>{t("重新检查连接")}</button>
      {!pending.code && !pending.joined && pending.request && <button className="primary full" disabled={busy} onClick={() => void submitPending()}>{pending.request.directJoin ? busy ? t("正在加入网络…") : t("重试") : busy ? t("正在核对申请…") : t("核对上次申请")}</button>}
      {((!!pending.code && !remaining) || ["pairing_invite_invalid", "pairing_invite_expired", "pairing_invite_used", "pairing_invite_required"].includes(requestError ?? "")) && <>
        <button className="secondary full" disabled={busy} onClick={() => { setInputMode("scan"); setScan(true); }}>{t("扫描新的连接码")}</button>
        <button className="secondary full" disabled={busy} onClick={() => { setInputMode("text"); setScan(true); }}>{t("粘贴连接信息")}</button>
      </>}
      {/* Pairing another host never cancels or renews this request. The desktop
          network-join journey keeps its own guided steps. */}
      {!joiningDesktop && <button className="secondary full" disabled={busy} onClick={startAnother}>{t("连接其他主机")}</button>}
      {!pending.code && requestError && <p className="settings-note">{t("若主机地址也已改变，请先在下方「无法连接？更新主机地址」更新线路。")}</p>}
      {pending.code && <details className="pairing-options"><summary>{t("其他确认方式")}</summary>
        {remaining > 0 && identity?.hubPublicKey && <Suspense fallback={null}><PairingCode payload={{ v: 1, kind: "approve", code: pending.code, hubPublicKey: identity.hubPublicKey }}/></Suspense>}
        <p className="muted">{t("也可以用已配对手机扫描此码，核对后点「确认配对」。")}</p>
        <p className="muted">{pendingWorkspace
          ? t("也可以用已授权的 CLI 运行 tarobird devices review {0} 核对申请，再运行 tarobird devices approve {0} --review-digest <确认摘要>。", pending.code)
          : t("CLI 主机也支持手机确认；没有已配对设备时，可在主机终端运行 tarobot devices approve 加上上方的配对码。")}</p>
      </details>}
      {connection && <details className="pairing-options"><summary>{t("无法连接？更新主机地址")}</summary><Suspense fallback={null}><RepairHostRoute connection={connection} online={status.status === "online"} busyChange={setBusy}/></Suspense>{manage && <button type="button" disabled={busy} onClick={manage}>{t("设备与网络")}</button>}</details>}
    </section> : <>
      {/* New users look for the QR code here; say where it comes from in the eye line, not only in the side guide. */}
      {!reviewing && !fromBrowserLink && <div className="pairing-qr-source" role="note"><Smartphone size={20} aria-hidden="true"/><div>
        <strong>{t("先在已连接的手机或电脑上打开「网络与连接 → 邀请设备」")}</strong>
        <p>{t("那里会显示连接二维码（未组网主机可在「设置 → 设备与安全 → 添加设备」打开），用下方「扫描连接二维码」扫它，或点「粘贴连接信息」。")}</p>
      </div></div>}
      {/* A repeated identical refusal leaves `error` unchanged, so the effect
          above stays quiet: reveal the message after every attempt as well. */}
      <form className={reviewing ? "pairing-review" : undefined} onSubmit={(e) => { void pair(e).then(revealFailure); }}>
        {/* Phone review step: the entry points give way to the summary below;
            "Change connection details" reopens the same scanner dialog. */}
        {!reviewing && !fromBrowserLink && <div className="pairing-import-actions">
        <button type="button" className="primary full" disabled={busy} onClick={() => { setInputMode("text"); setScan(true); }}><ClipboardPaste size={18}/>{t("粘贴连接信息")}</button>
        <button type="button" className="pairing-scan full" disabled={busy} onClick={() => { setInputMode("image"); setScan(true); }}><ImagePlus size={18}/>{t("导入二维码图片")}</button>
        <button type="button" className="pairing-scan full" disabled={busy} onClick={(event) => { event.currentTarget.focus(); setInputMode("scan"); setScan(true); }}><QrCode size={20} aria-hidden="true"/>{t("扫描连接二维码")}</button>
        </div>}
        {expectedKey && <div className="pairing-import" role="status"><Monitor size={18}/><div><strong>{workspace ? t("网络「{0}」", workspace.networkName) : fromBrowserLink ? t("已读取浏览器配对链接") : t("已读取主机信息")}</strong>{!workspace && <p className="muted">{importedDirects.length > 1 ? t("{0} 等 {1} 个候选地址{2}", directHost || address, importedDirects.length, relays.length ? " + 中转" : "") : routeSummary}</p>}{reviewing && <p className="pairing-import-state">{t("尚未连接，请继续完成下方配对。")}</p>}</div><button type="button" disabled={busy} onClick={() => { setInputMode("text"); setScan(true); }}>{t("更换连接信息")}</button></div>}
        {!workspace && existingStatus && <div className="pairing-existing-host" role="status">
          <p>{platform === "web" ? existingStatus === "revoked"
            ? t("此浏览器在该主机上的旧授权已失效。请先在「此设备的连接」中移除旧连接，再点击下方「配对此设备」。")
            : t("此浏览器已配对这台主机。如需重新配对，请先在「此设备的连接」中移除旧连接，或返回会话继续使用。")
            : existingStatus === "revoked" ? t("请先在「此设备的连接」移除此旧连接，再重新配对。历史和草稿会在移除前提示。")
              : t("此主机已经添加。请在「设置 → 网络与设备」中打开主机详情并更新地址。")}</p>
          {manageConnections && <button type="button" className="secondary" disabled={busy} onClick={manageConnections}>{t("打开此设备的连接")}</button>}
        </div>}
        {workspace && shareAvailable && <div className="workspace-sharing-option">
          <label><input type="checkbox" checked={shareHost} disabled={busy || preparingSharing} onChange={event => setShareHost(event.target.checked)}/>{t("共享本机 Agent")}</label>
          <p className="muted">{shareHost ? t("网络中的设备可以使用本机的 Bot。") : t("可选。不勾选时仅作为设备加入网络，加入后仍可随时开启。")}</p>
          {!directJoin && shareHost && localConnection?.identity.hubPublicKey && !localState?.network?.host.routes.length &&
            <DesktopHostInvite hubKey={localConnection.identity.hubPublicKey} connection={localConnection} purpose="network" compact confirmRestart automatic busyChange={setPreparingSharing}/>}
        </div>}
        {!reviewing && routeHint}
        {(manual || expectedKey) && <>
          <label>{t("设备名称")}<input value={name} required maxLength={100} disabled={busy} aria-describedby="pairing-device-name-help" onChange={(e) => setName(e.target.value)}/></label><p id="pairing-device-name-help" className="settings-note muted">{t("确认一个其他设备也能认出的名称，例如 MacBook Pro 或 vivo 手机。")}</p>
          {!workspace && <details className="pairing-options" open={manual} onToggle={(e) => setManual(e.currentTarget.open)}><summary>{t("手动连接与高级选项")}</summary>
            {save && <label>{t("主机名称")}<input value={hostName} required maxLength={100} disabled={busy} onChange={(e) => setHostName(e.target.value)}/></label>}
            <label>{t("Hub 地址")}<input type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={busy} value={address} placeholder="https://192.168.1.100:8788" onChange={(e) => { setFromBrowserLink(false); setAddress(e.target.value); }}/></label>
            {usesPinnedTransport() && !expectedKey && <label>{t("主机身份公钥")}<input disabled={busy} value={manualKey} maxLength={120} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setManualKey(e.target.value)} placeholder="MCowBQYDK2VwAyEA…"/></label>}
            <details className="pairing-options" open={optionsOpen} onToggle={(e) => setOptionsOpen(e.currentTarget.open)}><summary>{t("连接选项与备用中转（可选）")}</summary>{optionsOpen && <Suspense fallback={null}><PairingRouteOptions relays={relays} busy={busy} setRelays={setRelays}/></Suspense>}</details>
          </details>}
          {reviewing && !directJoin && <p id="pairing-next-help" className="pairing-next-hint">{t("之后会显示 8 位配对码，需在已连接的手机或电脑上确认，才会完成连接。")}</p>}
          <button ref={pairButton} className="primary full" disabled={busy} aria-describedby={reviewing && !directJoin ? "pairing-next-help" : undefined}>{busy ? <LoaderCircle className="spin" size={17}/> : <ShieldCheck size={17}/>}{directJoin ? busy ? t("正在加入网络…") : t("加入网络") : busy ? t("正在请求连接…") : reviewing ? t("下一步：配对此设备") : t("配对此设备")}</button>
        </>}
        {!manual && !expectedKey && <button type="button" className="pairing-manual full" disabled={busy} onClick={() => setManual(true)}>{t("手动连接与高级选项")}</button>}
      </form>
    </>}
    {!pending && displayedError && <p ref={failure} role="alert" className="error-text">{displayedError}</p>}
    {!pending && displayedError && diagnostic && <details className="pairing-options pairing-diagnostic"><summary>{t("技术诊断")}</summary><p className="muted">{t("诊断码：{0}", diagnostic)}</p></details>}
    {!pending && reviewing && !displayedError && routeHint}
    {!pending && !reviewing && !fromBrowserLink && <CloudAccountEntry/>}
    <footer><ShieldCheck size={13} aria-hidden="true"/>{t("只有经过你确认的设备才能访问 Bot。")}</footer>
  </div>{!pending && <PairingIntro/>}</div>
  {scan && <Suspense fallback={null}><PairingScanner initialMode={inputMode} close={() => setScan(false)} receive={(payload) => {
    if (payload.kind !== "connect") throw new Error(t("请扫描已信任设备显示的 Hub 二维码"));
    if (!payload.invite) throw new Error(pairingInviteError("invite_required"));
    const pendingConnection = connection;
    if (pending && identity && pendingConnection) {
      renewPendingConnection(pendingConnection, pending, payload);
      return;
    }
    imported.current = true;
    setFromBrowserLink(false);
    const directRoutes = payload.routes.filter(isDirectRoute);
    setInvite(payload.invite);
    setWorkspace("workspace" in payload ? payload.workspace : undefined);
    setDirectJoin("workspace" in payload ? payload.directJoin : undefined);
    setWorkspaceRoutes("workspace" in payload ? payload.routes : undefined);
    setShareHost(false); setSharingNotice("");
    setDeployment(payload.deployment); setImportedRoutes(payload.routes); setImportedDirects(directRoutes); setLegacyDirect(directRoutes[0]); setAddress(directRoutes[0]?.url ?? ""); setRelays(payload.routes.filter(isRelayRoute)); setExpectedKey(payload.hubPublicKey); setManual(false); setOptionsOpen(false); clearError(); setRouteFailure(undefined);
  }}/></Suspense>}</main>;
}
