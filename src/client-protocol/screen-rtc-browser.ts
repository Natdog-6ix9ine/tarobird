import { screenRtcCandidateAllowed, screenRtcHasRoute, screenRtcHostRoute, screenRtcSdpSchema, type ScreenRtcIce, type ScreenRtcMode } from "./screen-rtc.js";

type RtcCodec = NonNullable<ReturnType<typeof RTCRtpReceiver.getCapabilities>>["codecs"][number];
type CandidateStats = { protocol?: string; candidateType?: string; address?: string };

/** ICE can select peer-reflexive candidates absent from the signed SDP. */
export function screenRtcSelectedRoute(dtlsState?: string, local?: CandidateStats, remote?: CandidateStats) {
  if (dtlsState !== "connected" || local?.protocol !== "udp" || remote?.protocol !== "udp") return;
  if (local.candidateType === "relay" || remote.candidateType === "relay") {
    if (local.candidateType === "relay" && remote.candidateType === "relay") return "udp_vps_relay" as const;
    return;
  }
  if (local.candidateType === "host" && remote.candidateType === "host") {
    const route = screenRtcHostRoute(local.address);
    if (route && route === screenRtcHostRoute(remote.address)) return route;
  }
  const directTypes = ["host", "srflx", "prflx"];
  if (!directTypes.includes(local.candidateType ?? "") || !directTypes.includes(remote.candidateType ?? "")) return "udp_connected" as const;
  if (local.candidateType !== "host" || remote.candidateType !== "host") return "udp_p2p" as const;
  return "udp_direct" as const;
}

/** The current Electron H.264 RTP encoder does not expose each sample's
 * original presentation timestamp. Require VP8 for the capture proof.
 * Leave the browser's negotiated repair codecs available. */
export function screenRtcCodecs(codecs: RtcCodec[] | undefined): RtcCodec[] {
  const usable = codecs?.filter(value => ["video/vp8", "video/rtx", "video/red", "video/ulpfec", "video/flexfec-03"].includes(value.mimeType.toLowerCase())) ?? [];
  return usable.some(value => value.mimeType.toLowerCase() === "video/vp8") ? usable : [];
}

export const SCREEN_RTC_HD_PROBE_MS = 1000;

/** RTP has its own codec capability, independent of the TCP WebCodecs path.
 * A positive probe is provisional: require actual full-size decoded frames.
 * Retry one timeout. MediaCapabilities cannot cancel a native query, so
 * retire the timed-out result and stop waiting on session cancellation. */
export async function screenRtcHdSupported(direction: "encoding" | "decoding", width: number, height: number, bitrate: number, framerate: number, signal: AbortSignal) {
  const config = { type: "webrtc" as const, video: { contentType: "video/VP8", width, height, bitrate, framerate } };
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    try {
      const capabilities = navigator.mediaCapabilities;
      const probe = direction === "encoding" ? capabilities.encodingInfo(config) : capabilities.decodingInfo(config);
      const result = await new Promise<boolean | "timeout">(resolve => {
        let settled = false;
        const finish = (supported: boolean | "timeout") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer); signal.removeEventListener("abort", cancel); resolve(supported);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(() => finish("timeout"), SCREEN_RTC_HD_PROBE_MS);
        signal.addEventListener("abort", cancel, { once: true });
        void probe.then(info => finish(info?.supported === true), cancel);
        if (signal.aborted) cancel();
      });
      if (result !== "timeout") return result && !signal.aborted;
    } catch { return false; }
  }
  return false;
}

export function screenRtcConfiguration(mode: ScreenRtcMode, ice?: ScreenRtcIce): RTCConfiguration {
  if (!ice) return { iceServers: [] };
  if (mode === "p2p") return { iceServers: [{ urls: `stun:${ice.address}:${ice.port}` }] };
  return { iceTransportPolicy: "relay", iceServers: [{ urls: `turn:${ice.address}:${ice.port}?transport=udp`, username: ice.username, credential: ice.credential }] };
}

export async function screenRtcGather(peer: RTCPeerConnection, description: RTCSessionDescriptionInit, mode: ScreenRtcMode, signal: AbortSignal) {
  await peer.setLocalDescription(description);
  if (peer.iceGatheringState !== "complete") await new Promise<void>((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); peer.removeEventListener("icegatheringstatechange", changed); };
    const changed = () => { if (peer.iceGatheringState === "complete") { done(); resolve(); } };
    const abort = () => { done(); reject(signal.reason); };
    const timer = setTimeout(() => { done(); resolve(); }, 2400);
    peer.addEventListener("icegatheringstatechange", changed);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  if (signal.aborted) throw signal.reason;
  const sdp = screenRtcSdpSchema.parse(peer.localDescription?.sdp.split("\n")
    .filter(line => !line.startsWith("a=candidate:") || screenRtcCandidateAllowed(line, mode)).join("\n"));
  if (!screenRtcHasRoute(sdp, mode)) throw new Error("screen_rtc_candidate_unavailable");
  return sdp;
}
