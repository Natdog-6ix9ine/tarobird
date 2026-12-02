# Experimental UDP screen transport

[Issue #80](https://github.com/cloveric/tarobird/issues/80) adds an opt-in
Host policy. New viewers and capture services negotiate the feature when a
screen session opens. The existing **UDP boost (experimental)** checkbox is
off by default and uses the saved Host preference. Off means TCP at every
quality. On applies to 720p, 1080p, 2K and Up to 3K alike. A session upgrades
only after both peers support its selected quality and UDP delivers a verified
picture. Turning the checkbox off retires UDP for the current viewing session
and keeps it on TCP. To use UDP again, turn the checkbox on and reopen screen
viewing to start a new session. The existing screen grant, device membership,
capture permission and control lease apply on every route.

The viewer starts with TCP while it attempts LAN, Tailscale, UDP hole punching
through the configured VPS STUN endpoint, and paired VPS UDP forwarding in
that order. The Hub accepts offers only for an active screen session. It
verifies a device signature over the attempt, viewer and SDP, including the
DTLS fingerprint. The authenticated Hub returns its signature over both
descriptions and the exact viewer and target identities. Signaling uses the
existing pinned Hub API and the private target service socket. WebRTC
authenticates the advertised certificates and carries the video over DTLS-SRTP.

The viewer switches after painting a video frame matched to the target's RTP
timestamp, with UDP confirmed by the selected ICE pair. A receipt for that
frame goes through the existing control connection. The target confirms its
original capture time and geometry before a control lease can use the frame.
The interactive picture stays in the same canvas during a transport change.
If UDP stalls after a frame stamp was forwarded, the Hub requests a fresh TCP
keyframe even if the UDP frame was never confirmed. Control then requires a
fresh confirmed frame of the new generation. The HUD classifies the selected
ICE pair when the browser exposes sufficient evidence. The Hub can confirm UDP
playback without observing the exact path. Older peers and unavailable WebRTC
runtimes use TCP.

720p and 1080p can use the original VP8/WebRTC capability. 2K and Up to 3K
keep H.264/WebCodecs as their TCP codec and independently negotiate VP8 over
WebRTC. The Hub, capture App and viewer must all support HD UDP, and the
opt-in applies to both paths. Old peers and runtimes without the required
VP8 encoding or decoding capability keep the H.264 TCP stream. The initial
visible picture is always TCP. Only an opted-in HD session probes the viewer's
VP8 decoder, after that first picture and at its exact dimensions and orientation.
The capture App checks its VP8 encoder for each HD UDP offer. Each decoder or
encoder check waits up to one second per query, with at most two queries. Only
a timeout triggers a retry. An explicit unsupported result ends the check
immediately. TCP carries the picture throughout both queries. Retiring the
viewer or capture attempt cancels the wait and discards late results.
The viewer switches to HD UDP only when a verified frame matches that session's
TCP dimensions. The capture App requests a 30 fps ceiling for HD UDP (or the
lower accepted capture rate) and prioritizes retaining resolution under load.
If Chromium scales the picture below the agreed dimensions, the viewer uses
the TCP stream at the same quality. A smaller source may have smaller dimensions at either
quality, since capture uses the display's available physical pixels.
VP8 preserves the input capture timestamp needed for the encoded RTP frame
proof. The current Electron H.264 RTP path does not provide that same proof.

## Relay and operations

The relay runs inside the existing service on the same numeric IPv4 UDP port
as the TCP mTLS tunnel. Its STUN/TURN-compatible exchange supports only two
allocations for a Hub-authorized pair. The relay forwards opaque datagrams to
that pair and limits traffic across each Host's pairs. A Host issues individual
credentials over its authenticated mTLS control channel. They expire when its
lease ends, the control channel is lost or it stops renewing for 90 seconds.
Configure one pilot Host with the relay's fingerprint allowlist.
When the external TCP port is mapped to a different relay port, TCP forwarding
continues and the mismatched UDP endpoint is ignored.

An online authenticated TCP ingress without UDP may use one ready alternate.
The Host requires the same configured VPS address, local Hub TLS listener,
relay CA and Host client certificate. Each tunnel verifies its own server name.
Only an online tunnel that received an eligible UDP endpoint on its own mTLS
connection is a candidate. The VPS will announce it only to a Host allowed by
its screen UDP policy.

The ingress takes precedence when it advertises UDP. A lease refusal or
outage on a known UDP ingress stays on TCP. A TCP-only ingress uses its
unique eligible alternate automatically. With several eligible alternates it
stays on TCP and Host settings show the ambiguity. The Host administrator
can set `screenUdpFallbackRelayId` on that ingress to an existing alternate
entry's ID. An unavailable or mismatched explicit selection stays on TCP
without automatic substitution.

The viewer retains its HTTPS address and pairing. TCP and signaling stay on
the original route. A supporting viewer can try the nominated relay first
after the TCP picture appears. The actual media socket's authenticated
origin governs lease allocation. The lease and first confirmed-relay-picture
audit records include the selected relay ID and selection mode. Host settings
show the mode or failure reason without addresses or credentials, and older
viewers can continue using the original session and status shapes.

Standard VPS deployment keeps one HTTPS entry for each Host. For an in-place
upgrade, reuse its deployment file and existing certificates. Apply without
transport flags uses the choice in the file or checks the installed preference
over read-only SSH before any fresh-install prompt. If that preference changes
before apply, review the current setting and rerun deployment. The server
administrator handles UDP on the shared tunnel port. Viewer setup only needs
the existing HTTPS entry.
A dry run uses the local file and leaves any installed preference unknown.

This ordering draws on [RustDesk's path-aware connect and relay retry](https://github.com/rustdesk/rustdesk/blob/1210eb292c7b91b2435b7f53b5e4ae57a3805cca/src/client.rs#L1399).
Its rendezvous and simultaneous candidate sessions do not fit the Host's
single authorized RTC attempt, so they are not part of this change.
[Moonlight's IDR recovery](https://github.com/moonlight-stream/moonlight-common-c/blob/b618ef257573b49d779ed8bf47ff1f46deca7154/src/VideoDepacketizer.c#L132)
was compared with the existing TCP generation and keyframe recovery.
The recovery changes no timers or frame admission here. No upstream source is
incorporated.

[English deployment guide](vps-relay-manual.md#optional-udp-boost-for-remote-screens) ·
[中文部署指南](vps-relay-manual.zh-CN.md#可选的远程屏幕-udp-加速)

## Reproduce with an isolated synthetic source

Install the repository's root and client dependencies. Use the Electron
version pinned in `client/package.json` on macOS, OpenSSL and the Playwright
browser engines. The executable exposes a synthetic window to the production
capture renderer and records native input calls in the fixture. It creates
private Hub/relay state and ephemeral certificates under a physical
`.noindex` path.

```sh
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser chromium
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser webkit
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser chromium --quality qhd
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser chromium --quality sharp
```

The default relay check requires a selected UDP pair, rendered synthetic
frames, increasing per-Host relay bytes, an authorized control lease and
continued TCP frames on the same viewing session after UDP loss. A second
enrolled device without a screen grant must receive HTTP 403. Use
`--mode lan` to exercise local ICE instead of relay-only ICE. The WebKit run
uses a 390×844 touch viewport. The HD runs require full-size changing synthetic
video (2560×1440 or 3072×1920), a selected UDP candidate pair, increasing decoded
frames and media bytes, and full-size H.264 on the original TCP session
after relay interruption. Run either HD command with `--legacy-peer viewer`
or `--legacy-peer target` to exercise the previous capability contract. Use
`--no-hd-encoder` to exercise TCP when the target rejects the HD encoder probe.
Use `--udp-disabled` to verify TCP with the default-off Host policy,
`--disable-while-playing` to test a live switch-off while the relay remains
reachable, and `--deny-all-udp` to exercise all four rejected UDP routes while TCP continues.
Add `--retry-hd-probes` to either HD Chromium command to stall the first
decoder and encoder queries. The smoke run checks for TCP first, then a
full-size moving VP8 picture on UDP after the retries and full-size H.264
on the same session after relay interruption. Use `--stall-hd-decoder` to
exhaust both decoder queries and keep the same TCP session with no UDP
prepare requests. With `--udp-disabled` the decoder must never be queried.
Add `--sustain-seconds 20` to either HD media run or the default-off control
run to sample full-size, progressing pictures and isolated Electron CPU.
CPU readings cover the synthetic capture renderer and target process group.
They do not measure the viewer, device thermals, or high-motion workloads.
These are isolated macOS Electron and Chromium checks. Native App acceptance
requires the installed viewer on the intended platform.

For the first-frame race, run the Chromium command with `--before-confirm drop`
and then with `--before-confirm timeout`. Both variants withhold only the Hub's
UDP frame confirmation and exercise the receiver without the modern
`AbortSignal` helpers. They require a new confirmed TCP generation, changed
canvas pixels and authorized synthetic input on the original session.

## Cross-network pilot

1. Use a pilot Host and a display that shows only a generated moving test
   pattern. Record the exact Host, relay and viewer builds. Allow only the
   pilot tunnel certificate and pair an explicitly authorized viewer.
2. Run the relay UDP check from the viewer's network. Start the screen across
   separate networks, then record the HUD route and sustained FPS, jitter,
   capture-to-display latency, bitrate and dropped frames. For the VPS path,
   require per-Host forwarded bytes to increase while the viewer renders.
3. Test the same screen from a device with no view grant. Test a view-only
   device and verify it cannot obtain control. With an authorized control
   device, confine input to the synthetic test window.
4. With the operator's coordination, interrupt UDP for the test viewer while
   leaving its existing Hub control/TCP connection online. Record the last UDP
   and first TCP frames, how long the displayed image held, and whether the
   session ID and connection persisted. Restore the test network rule.
5. Repeat on desktop and physical iOS/Android with the same pattern. Verify
   background closes the media, foreground makes a new viewing session if
   needed, and old clients still see TCP. Collect the corresponding LAN,
   Tailscale and separate-network hole-punch measurements where available.
