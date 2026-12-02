// README documentation fixture only (served by scripts/capture-readme-screen-upgrade.mjs, never shipped).
// Production RemoteScreenPanel / RemoteScreenSettings with simulated transports:
// - mode=phone: the Capacitor bridge and native-plugin double of client/e2e/fixtures/screen-mobile.tsx (iOS);
// - mode=desktop: the Electron IPC double of client/e2e/fixtures/readme-screen.tsx;
// - mode=settings: the screen-control settings of a paired computer, as in client/e2e/fixtures/screen-settings.tsx.
// The remote frame is a synthetic App capture. No screen is captured, no network is used and no input is sent.
import type { HubConnection } from "../client/src/connection.js";

const params = new URLSearchParams(location.search), mode = params.get("mode");
const fixture = (window as unknown as { readmeScreen: { locale: "zh" | "en" | "ja"; image: string; host: string; display: string } }).readmeScreen;
const sample = new Image(); sample.src = fixture.image; await sample.decode();
const width = Math.round(sample.naturalWidth / 2), height = Math.round(sample.naturalHeight / 2);
const frameCanvas = document.createElement("canvas"); frameCanvas.width = width; frameCanvas.height = height;
frameCanvas.getContext("2d")!.drawImage(sample, 0, 0, width, height);
class Decoder {
  static async isConfigSupported(config: unknown) { return { supported: true, config }; }
  state = "unconfigured";
  constructor(private readonly handlers: { output: (frame: VideoFrame) => void }) {}
  configure() { this.state = "configured"; }
  close() { this.state = "closed"; }
  decode(chunk: EncodedVideoChunk) { queueMicrotask(() => { if (this.state === "configured") this.handlers.output(new VideoFrame(frameCanvas, { timestamp: chunk.timestamp })); }); }
}
Object.defineProperty(window, "VideoDecoder", { value: Decoder });
const display = { id: "demo-display", nativeId: "1", name: fixture.display, revision: 1, x: 0, y: 0, width, height, scale: 1, rotation: 0 };
const desktop = { desktopId: "desktop_demo", instanceId: "demo", loginSession: "demo", platform: "macos", capture: "granted", accessibility: true, locked: false, displays: [display] };
let opens = 0;
const session = (deviceName: string) => ({ id: `screen_readme_${++opens}`, desktopId: desktop.desktopId, deviceId: "readme_viewer", deviceName, generation: `readme_generation_${opens}`, display, controlAllowed: true, state: "viewing", createdAt: Date.now() });
const join = (quality: string | undefined, deviceName: string) => ({ quality, session: session(deviceName), controlTicket: "a".repeat(43), mediaTicket: "b".repeat(43), expiresAt: Date.now() + 30_000, serverTime: Date.now() });

if (mode === "phone") {
  // Capacitor's own JS dispatch, answered by a native-plugin double (screen-mobile.tsx), on an iOS-shaped page.
  const groups = new Map<string, { join: any; delivery: number; frame: number; generation: number; timer: number; packets: Map<number, Uint8Array> }>();
  let socketListener = (_value: unknown) => {}, allocation = 0;
  const doc = "ios-screen-document";
  const event = (id: string, value: unknown) => { const group = groups.get(id); if (group) socketListener({ id, document: doc, kind: "screen", deliverySequence: ++group.delivery, value }); };
  Object.assign(window, { webkit: { messageHandlers: { bridge: {} } }, Capacitor: {
    PluginHeaders: [{ name: "TaroCubHubTransport", methods: [..."document allocate cancel screenOpen screenSend screenRead screenAck screenClose".split(" ").map(name => ({ name, rtype: "promise" })), { name: "addListener", rtype: "callback" }] }, { name: "App", methods: [{ name: "getState", rtype: "promise" }, { name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" }] }],
    nativePromise: async (plugin: string, method: string, args: any = {}) => {
      if (plugin === "App") return method === "getState" ? { isActive: true } : {};
      if (method === "document") return { value: doc };
      if (method === "allocate") return { value: `screen-${++allocation}` };
      if (method === "screenOpen") {
        const group = { join: args.join, delivery: 0, frame: 0, generation: 1, timer: 0, packets: new Map<number, Uint8Array>() }; groups.set(args.id, group);
        setTimeout(() => { event(args.id, { type: "attached", sessionId: args.join.session.id }); state(args.id); stream(args.id); }, 10);
        group.timer = window.setInterval(() => frame(args.id), 400);
        return {};
      }
      const group = groups.get(args.id);
      if (method === "screenClose") { if (group) { clearInterval(group.timer); groups.delete(args.id); } return { value: true }; }
      if (!group) throw Error("screen_inactive");
      if (method === "screenRead") { const bytes = group.packets.get(args.deliverySequence)!; return { data: btoa(String.fromCharCode(...bytes.slice(args.offset, args.offset + args.maxBytes))) }; }
      if (method === "screenAck") { group.packets.delete(args.deliverySequence); return {}; }
      if (method === "screenSend") {
        if (args.command.type === "ack") event(args.id, { type: "frame-ready", sessionId: group.join.session.id, generation: group.join.session.generation, streamGeneration: group.generation, frameSequence: args.command.frameSequence, expiresAt: Date.now() + 2000 });
        return {};
      }
      throw Error("unexpected_native_call");
    },
    nativeCallback: (plugin: string, _method: string, _args: unknown, callback: (value: unknown) => void) => { if (plugin !== "App") socketListener = callback; return `${plugin}-listener`; },
  } });
  const { writeScreenFrame } = await import("../src/client-protocol/screen-wire.js");
  function frame(id: string) { const group = groups.get(id); if (!group) return; const bytes = writeScreenFrame({ key: true, codec: "h264", sequence: ++group.frame, geometryRevision: 1, streamGeneration: group.generation, captureMs: Date.now(), width, height }, new Uint8Array([1, 2, 3])); const deliverySequence = ++group.delivery; group.packets.set(deliverySequence, bytes); socketListener({ id, document: doc, kind: "binary", deliverySequence, byteLength: bytes.byteLength }); }
  function stream(id: string) { const group = groups.get(id); if (group) { event(id, { type: "stream", streamGeneration: group.generation, geometryRevision: 1, codec: "h264", codecString: "avc1.42001f", width, height, contentRect: { x: 0, y: 0, width, height } }); frame(id); } }
  function state(id: string) { const group = groups.get(id); if (group) event(id, { type: "state", session: { ...group.join.session, state: "viewing" }, streamGeneration: group.generation, serverTime: Date.now() }); }
  document.documentElement.dataset.platform = "ios";
}
if (mode === "desktop" || mode === "settings") {
  // The Electron preload double of readme-screen.tsx: a MessagePort per viewer channel stands in for the native
  // viewer, so a reconnect at another quality gets its own channel while the previous one is torn down.
  const [{ writeScreenFrame }, { screenH264Codec, screenQualityProfile }] = await Promise.all([import("../src/client-protocol/screen-wire.js"), import("../src/client-protocol/screen-quality.js")]);
  const views = new Map<string, { port: MessagePort; timer: number; active: boolean; sequence: number }>();
  let generation = 0;
  window.tarobotDesktop = { version: 1, engine: "electron", platform: "darwin", on: () => () => {}, openSocket: async () => {},
    invoke: async (command: string, args: { channelId?: string; sessionId?: string; join?: { quality?: string; session: ReturnType<typeof session> } }) => {
      if (command === "desktop_window_read") return { fullscreen: false, fullscreenTransitioning: false };
      if (command === "screen_viewer_open") {
        const channel = new MessageChannel(), streamGeneration = ++generation, viewing = args.join!.session;
        // As a Host would: H.264 for the 2K and 3K profiles, VP8 otherwise.
        const h264 = !!args.join!.quality && screenQualityProfile(args.join!.quality as never).h264Only, codec = h264 ? "h264" : "vp8", codecString = h264 ? screenH264Codec(width, height)! : "vp8";
        const view = { port: channel.port1, timer: 0, active: true, sequence: 0 }; views.set(viewing.id, view);
        const frame = () => { if (view.active) view.port.postMessage(writeScreenFrame({ key: true, codec, sequence: ++view.sequence, geometryRevision: 1, streamGeneration, captureMs: Date.now(), width, height }, new Uint8Array([1, 2, 3])).buffer); };
        const stream = () => { view.port.postMessage({ type: "stream", streamGeneration, geometryRevision: 1, codec, codecString, width, height, contentRect: { x: 0, y: 0, width, height } }); frame(); };
        view.port.onmessage = ({ data }) => {
          if (data.type === "ack") view.port.postMessage({ type: "frame-ready", sessionId: viewing.id, generation: viewing.generation, streamGeneration, frameSequence: data.frameSequence, expiresAt: Date.now() + 2000 });
          else if (data.type === "visibility") { view.active = data.visible; if (view.active) stream(); }
          else if (data.type === "disconnect") view.active = false;
        };
        window.postMessage({ type: "tarobot:screen-port:v1", channelId: args.channelId, sessionId: viewing.id }, location.origin, [channel.port2]);
        setTimeout(() => { view.port.postMessage({ type: "state", session: viewing, streamGeneration, serverTime: Date.now() }); stream(); }, 20);
        view.timer = window.setInterval(frame, 500); return { sessionId: viewing.id };
      }
      if (command === "screen_viewer_close") for (const [id, view] of views) if (id === args.sessionId) { view.active = false; clearInterval(view.timer); view.port.close(); views.delete(id); }
      return null;
    },
  } as unknown as NonNullable<Window["tarobotDesktop"]>;
}

const [{ createRoot }, { useEffect, useRef }, { RemoteScreenPanel }, { RemoteScreenSettings }, { setLocale }, { applyAppearance }] = await Promise.all([
  import("react-dom/client"), import("react"), import("../client/src/RemoteScreenPanel.js"), import("../client/src/RemoteScreenSettings.js"), import("../client/src/i18n.js"), import("../client/src/appearance.js")]);
setLocale(fixture.locale);
await Promise.all([import("../client/src/styles.css"), import("../client/src/brand-theme.css"), import("../client/src/palette-tokens.css"), import("../client/src/side-conversation.css"),
  ...(mode === "phone" ? [import("../client/src/mobile-im.css"), import("../client/src/mobile-shell.css"), import("../client/src/safe-area.css"), import("../client/src/viewport.css")] : [])]);
applyAppearance({ theme: "light", palette: "mono", monoAccent: "warm-gray", animations: true } as never);
const listeners = new Set<() => void>();
const connection = {
  state: { status: "online", screenAvailable: true, screenQualityAvailable: true, screenQhdAvailable: true, screenUdpBoostAvailable: true, user: { role: "owner", id: "owner" }, route: { name: "Direct", url: "https://example.invalid" } },
  identity: { hubPublicKey: "readme_fixture", deviceId: "readme_viewer", routes: [] },
  subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  screenStatus: async () => mode === "settings"
    ? { supported: true, enabled: true, canManage: true, permission: "control", policy: { revision: 3, enabled: true, grants: [], udpBoost: true }, devices: [], desktop, sessions: [], serverTime: Date.now() }
    : { supported: true, enabled: true, canManage: false, permission: "control", desktop, sessions: [], serverTime: Date.now() },
  screenOpen: async (input: { quality?: string }) => ({ join: join(input.quality, mode === "phone" ? "Demo phone" : "Demo viewer"), network: { url: "https://example.invalid", publicKey: "readme_fixture", ...(mode === "phone" ? { certificateAuthority: "PUBLIC_FIXTURE_CA" } : {}) } }),
  screenStop: async () => {},
  screenConfigure: async () => {},
} as unknown as HubConnection;
function Desktop() {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="preferences-dialog is-movable settings-detail connection-dialog screen-connection-dialog"><RemoteScreenPanel connection={connection} hostName={fixture.host} visible standalone close={() => dialog.current?.close()}/></dialog>;
}
const root = createRoot(document.getElementById("root")!);
root.render(mode === "phone" ? <RemoteScreenPanel connection={connection} hostName={fixture.host} visible standalone close={() => {}}/>
  : mode === "settings" ? <div className="readme-screen-settings"><RemoteScreenSettings connection={connection} local={false}/></div> : <Desktop/>);
