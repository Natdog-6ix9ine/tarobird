import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScreenRtcReceiver } from "../client/src/screen-rtc-receiver.js";
import { SCREEN_RTC_HD_PROBE_MS } from "../src/client-protocol/screen-rtc-browser.js";
import type { ScreenJoin } from "../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_SEQUENCE_START, type ScreenRtcFrame } from "../src/client-protocol/screen-rtc.js";

const session = {
  id: "screen_fixture", generation: "generation_fixture", desktopId: "desktop_fixture", deviceId: "viewer_fixture",
  deviceName: "Fixture", state: "viewing", controlAllowed: false, createdAt: 1,
  display: { id: "display", nativeId: "1", name: "Fixture", revision: 1, x: 0, y: 0, width: 1280, height: 720, scale: 1, rotation: 0 },
} satisfies ScreenJoin["session"];
const join: ScreenJoin = { session, controlTicket: "c".repeat(43), mediaTicket: "m".repeat(43), expiresAt: 2, serverTime: 1, rtc: true };
const nonce = "a".repeat(43);
const signature = "A".repeat(86) + "==";
const sdp = (direction: "recvonly" | "sendonly") => [
  "v=0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  `a=${direction}`,
  `a=fingerprint:sha-256 ${Array(32).fill("00").join(":")}`,
  "a=candidate:1 1 udp 123 127.0.0.1 5555 typ host",
].join("\n");
const stamp = (rtpTimestamp: number, attemptNonce = nonce): ScreenRtcFrame => ({
  type: "rtc-frame", sessionId: session.id, nonce: attemptNonce,
  streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START + rtpTimestamp, rtpTimestamp, captureMs: 1,
});

function fixture(currentJoin = join) {
  let callback: VideoFrameRequestCallback;
  let nextCallback = 0;
  const video = {
    style: {}, srcObject: null, setAttribute: vi.fn(), remove: vi.fn(),
    requestVideoFrameCallback: vi.fn((next: VideoFrameRequestCallback) => {
      callback = next;
      return ++nextCallback;
    }),
    cancelVideoFrameCallback: vi.fn(),
  };
  const scratchContext = { drawImage: vi.fn() };
  const scratch = { width: 0, height: 0, getContext: () => scratchContext };
  let dtlsState = "connected";
  class FakePeer {
    iceGatheringState = "complete";
    connectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createOffer = async () => ({ type: "offer", sdp: sdp("recvonly") });
    setLocalDescription = async (value: RTCSessionDescriptionInit) => { this.localDescription = value; };
    setRemoteDescription = vi.fn(async (_value: RTCSessionDescriptionInit) => {});
    close = vi.fn();
    getStats = async () => new Map<string, Record<string, string | number>>([
      ["video", { type: "inbound-rtp", kind: "video", transportId: "transport", codecId: "codec", bytesReceived: 120, framesDropped: 1 }],
      ["transport", { dtlsState, selectedCandidatePairId: "pair" }],
      ["pair", { localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["remote", { protocol: "udp", candidateType: "host", address: "127.0.0.1" }],
      ["codec", { mimeType: "video/VP8" }],
    ]);
  }
  const peer = new FakePeer();
  vi.stubGlobal("RTCPeerConnection", function () { return peer; });
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) });
  vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: (tag: string) => tag === "video" ? video : scratch });
  let releaseClose!: () => void;
  const closeReply = new Promise<void>(resolve => { releaseClose = resolve; });
  const request = vi.fn(async (value: Record<string, unknown>) => {
    if (value.type === "prepare") return { nonce, mode: value.mode };
    if (value.type === "offer") return { sdp: sdp("sendonly"), signature };
    if (value.type === "close") return closeReply;
    throw new Error("Unexpected signaling request");
  });
  const draw = vi.fn(), receipt = vi.fn(), stats = vi.fn(), fallback = vi.fn();
  const receiver = new ScreenRtcReceiver(currentJoin, { request, signOffer: async () => signature, verifyAnswer: () => true }, draw, receipt, stats, fallback);
  const tickFrame = (rtpTimestamp: number, width = 640, height = 360) => {
    const deliver = callback;
    const meta = { rtpTimestamp, presentationTime: 0, expectedDisplayTime: 0, mediaTime: 0, presentedFrames: 1, width, height };
    deliver(performance.now(), meta);
    return () => deliver(performance.now(), meta);
  };
  return { receiver, peer, video, scratch, scratchContext, draw, receipt, stats, fallback, request, releaseClose, tickFrame,
    loseRoute: () => { dtlsState = "failed"; } };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([true, false])("takes over only with a matching stamp and first picture (stamp first: %s)", async stampFirst => {
  const f = fixture();
  try {
    f.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.peer.setRemoteDescription).toHaveBeenCalledOnce();
    f.receiver.receive(stamp(10, "b".repeat(43)));
    if (stampFirst) f.receiver.receive(stamp(10));
    else f.tickFrame(10);
    expect(f.draw).not.toHaveBeenCalled();
    if (stampFirst) f.tickFrame(10);
    else f.receiver.receive(stamp(10));

    expect(f.draw).toHaveBeenCalledExactlyOnceWith({ picture: stampFirst ? f.video : f.scratch, width: 640, height: 360, route: "udp_lan_direct", stamp: stamp(10) });
    expect(f.receipt).not.toHaveBeenCalled();
    expect(f.scratchContext.drawImage).toHaveBeenCalledTimes(stampFirst ? 0 : 1);

    f.tickFrame(11);
    expect(f.draw).toHaveBeenCalledTimes(2);
    f.receiver.receive(stamp(11));
    expect(f.receipt).toHaveBeenCalledExactlyOnceWith(stamp(11));
    expect(f.draw).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50);
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it("falls back to TCP once after a painted route fails and discards late frames during close", async () => {
  const f = fixture();
  try {
    f.receiver.start();
    await vi.advanceTimersByTimeAsync(250);
    f.receiver.receive(stamp(30));
    const lateFrame = f.tickFrame(30);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.stats).toHaveBeenCalledExactlyOnceWith({ bytes: 120, dropped: 1, codec: "vp8" });

    f.loseRoute();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.fallback).toHaveBeenCalledOnce();
    expect(f.peer.close).toHaveBeenCalledOnce();
    expect(f.video.cancelVideoFrameCallback).toHaveBeenCalledOnce();

    lateFrame();
    f.receiver.receive(stamp(30));
    f.receiver.receive(stamp(31));
    f.receiver.stop();
    f.receiver.stop();
    f.releaseClose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.request.mock.calls.map(([request]) => request.type)).toEqual(["prepare", "offer", "close"]);
    expect(f.request.mock.calls[2]?.[0]).toEqual({ type: "close", sessionId: session.id, generation: session.generation, nonce });
    expect(f.draw).toHaveBeenCalledOnce();
    expect(f.receipt).not.toHaveBeenCalled();
    expect(f.fallback).toHaveBeenCalledOnce();
    expect(f.peer.close).toHaveBeenCalledOnce();
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it("keeps HD TCP until a full-size UDP picture and retires UDP when it shrinks", async () => {
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: async () => ({ supported: true }) } });
  const f = fixture({ ...join, quality: "sharp" });
  try {
    f.receiver.start({ width: 3072, height: 1920 });
    await vi.advanceTimersByTimeAsync(250);
    f.receiver.receive(stamp(1));
    f.tickFrame(1, 1920, 1200);
    expect(f.draw).not.toHaveBeenCalled();
    f.receiver.receive(stamp(2));
    f.tickFrame(2, 3072, 1920);
    expect(f.draw).toHaveBeenCalledOnce();
    f.tickFrame(3, 1920, 1200);
    expect(f.draw).toHaveBeenCalledOnce();
    expect(f.fallback).toHaveBeenCalledOnce();
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});

it.each([[2560, 1440], [1440, 2560]])("probes only the actual HD stream size %i×%i", async (width, height) => {
  const f = fixture({ ...join, quality: "qhd" });
  const decodingInfo = vi.fn(async (config: MediaDecodingConfiguration) => ({
    supported: config.video?.width === width && config.video?.height === height,
  }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    await expect(f.receiver.start({ width, height })).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(decodingInfo).toHaveBeenCalledExactlyOnceWith({
      type: "webrtc", video: expect.objectContaining({ contentType: "video/VP8", width, height, framerate: 30 }),
    });
    expect(f.request).toHaveBeenCalledWith(expect.objectContaining({ type: "prepare" }), expect.any(AbortSignal));
  } finally {
    f.receiver.stop(); f.releaseClose();
  }
});

it.each(["unsupported", "timeout", "stop", "stop during retry"] as const)("keeps HD UDP idle on %s and ignores a late decoder result", async reason => {
  const f = fixture({ ...join, quality: "sharp" });
  let settle!: (supported: boolean) => void;
  const probe = new Promise<object>(resolve => { settle = supported => resolve({ supported }); });
  const decodingInfo = vi.fn(() => probe);
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    const starting = f.receiver.start({ width: 3072, height: 1920 });
    expect(f.request).not.toHaveBeenCalled();
    if (reason === "stop") f.receiver.stop();
    else if (reason === "unsupported") settle(false);
    else {
      await vi.advanceTimersByTimeAsync(SCREEN_RTC_HD_PROBE_MS);
      expect(decodingInfo).toHaveBeenCalledTimes(2);
      if (reason === "stop during retry") f.receiver.stop();
      else await vi.advanceTimersByTimeAsync(SCREEN_RTC_HD_PROBE_MS);
    }
    await expect(starting).resolves.toBe(false);
    expect(decodingInfo).toHaveBeenCalledTimes(reason === "timeout" || reason === "stop during retry" ? 2 : 1);
    settle(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    f.receiver.stop(); f.releaseClose();
  }
});

it("retries a transient HD decoder timeout and still requires a stamped full-size frame", async () => {
  const f = fixture({ ...join, quality: "qhd" });
  let settleFirst!: (value: { supported: boolean }) => void;
  const decodingInfo = vi.fn(async () => ({ supported: true }))
    .mockImplementationOnce(() => new Promise(resolve => { settleFirst = resolve; }));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  try {
    const starting = f.receiver.start({ width: 2560, height: 1440 });
    expect(f.request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SCREEN_RTC_HD_PROBE_MS);
    await expect(starting).resolves.toBe(true);
    expect(decodingInfo).toHaveBeenCalledTimes(2);
    settleFirst({ supported: false });
    await vi.advanceTimersByTimeAsync(250);
    expect(f.request.mock.calls.filter(([call]) => call.type === "prepare")).toHaveLength(1);

    f.receiver.receive(stamp(1));
    f.tickFrame(1, 1280, 720);
    f.tickFrame(2, 2560, 1440);
    expect(f.draw).not.toHaveBeenCalled();
    f.receiver.receive(stamp(2));
    expect(f.draw).toHaveBeenCalledExactlyOnceWith({
      picture: f.scratch, width: 2560, height: 1440, route: "udp_lan_direct", stamp: stamp(2),
    });
  } finally {
    f.receiver.stop();
    f.releaseClose();
  }
});
