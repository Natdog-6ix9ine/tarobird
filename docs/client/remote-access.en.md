# Remote phone access: Agent-assisted or manual setup

[中文](remote-access.md) · [Manual commands](vps-relay-manual.md) · [Home](../../README.md)

An address entered in the app does not deploy a relay. Set up a reachable route
first, then save it on the phone and complete device pairing if needed.

| What you want | Deployment | Keep online |
| --- | --- | --- |
| Access your computer's existing Bots, files, logins and history | Computer runs the Hub and Bots; VPS relays encrypted traffic | Computer and VPS |
| Connect without operating a VPS | Tailscale on both devices, plus TaroBot pairing | Computer and both Tailscale connections |
| Run Bots while your computer is off | [Full Hub and engine deployment on a VPS](host-deployment.md) | Host VPS |

This guide defaults to the first option. Creating a new Hub on the VPS creates a
separate host; it does not recover the computer's existing history or pairing.

## Ask an Agent to configure it

Use a terminal-capable Agent such as Codex or Claude Code on the Bot host. It
needs access to the repository and your authorized SSH connection. A chat-only
assistant cannot deploy the service. In the app's Connection settings, expand
**VPS relay instructions for a deployment Bot** to copy the prompt. You can
also replace the placeholders in the full prompt below and give it to the Agent:

```text
Configure TaroBird remote phone access through my VPS to my existing computer.
Repository: https://github.com/cloveric/tarobird
Bot host OS and app/source path: <fill in>
Existing Hub state directory: <path, or inspect the running host to find it>
VPS SSH alias and local private-key path: <paths only; never paste key contents>
VPS OS/public IPv4 and existing services: <fill in, or inventory services first>
This project's relay already on the VPS: <yes / no; inspect if unsure>
Public entry: <existing domain, or IPv4 with a trusted IP certificate>
Screen transport for a new relay: <TCP only (default) / TCP + experimental screen UDP; ask me if blank>

Read AGENTS.md, docs/entrypoint-map.md, docs/client/remote-access.en.md,
docs/client/vps-relay-manual.md and docs/client/relay-deployment.md first.
The VPS is only a relay. Preserve the existing Hub identity, Bots, history and
device enrollment. Do not create a replacement Hub or migrate the Bots.

Inventory and back up the existing configuration. Verify SSH host identity.
If the VPS already runs this project's relay, add this computer to it (manual
step 8): reuse its tunnel port, add one public port, install no second relay and
leave the existing computers' configuration, ports and routes unchanged.
Otherwise use unused public HTTPS and mutual-TLS tunnel ports. On a shared VPS,
preserve existing services and do not run the dedicated-VPS firewall installer.
Before creating a relay, ask me to choose TCP only (default, regular connections
and screen viewing) or TCP + experimental screen UDP. Wait for my answer before
deploying. Retain the existing transport settings when adding a host to a relay.
If I choose UDP, allow IPv4 UDP on the shared tunnel port in the VPS firewall
and cloud security group. Per-host HTTPS and the existing mTLS tunnel still use
TCP. Compatible endpoints can negotiate UDP at 720p/1080p. 2K and Up to 3K
require HD UDP support from the Host, capture App and viewer. Otherwise
they use H.264/TCP. Follow the UDP section of the manual for a shared relay pilot.
Keep the Hub identity/TLS private keys, API credentials and chat data on the
original computer. Only the explicit relay server credentials belong on the VPS.
Configure a trusted public certificate, renewal, safe delivery and loading on
the host, service startup and recovery. Certificate issuance alone is not renewal.
Verify public TLS, certificate-bound Hub identity, signed device authentication,
history sync, unauthorized access rejection and relay restart recovery without
sending test jobs to real Bots. A successful /health response is not completion.
With several computers on one relay, confirm that each public port answers as its
own host and that the other computers stay connected.
Provide the actual phone HTTPS address and settings steps, required online
machines, verified results and remaining physical-device checks.
Report the relay configuration result, the network used to check UDP reachability
on the shared tunnel port, and whether screen UDP media was connected. For UDP,
show me Screen control → UDP boost (experimental) on the controlled computer,
then … → Performance overlay → Active route in the authorized viewer on a
different network. Check for UDP · VPS relay while frames render. Mark untested
items as unverified. If the external screen-udp-check only got a STUN reply,
report reachability alone. For TCP only, mark UDP checks as not applicable.
Keep secrets and real infrastructure configuration out of GitHub. Ask only for
missing inputs needed to finish the authorized deployment.
```

The built-in `hub relay deploy` command installs a **dedicated** relay server and
manages its firewall. It is not a safe default for a VPS already running a website
or other service. The [manual guide](vps-relay-manual.md) covers a separate service
without that dedicated-server firewall policy.

**Several computers on one VPS.** One relay process serves several computers. They
all connect to the same tunnel port and the relay tells them apart by their tunnel
certificates; each computer still has its own public port for its phones. Use the
same prompt for the next computer and state that the VPS already runs a relay; see
[Add another computer to an existing relay](vps-relay-manual.md#8-add-another-computer-to-an-existing-relay).

## Set it up manually

Follow [the command-by-command guide](vps-relay-manual.md): locate the existing
Hub, verify SSH, create separate tunnel and public TLS credentials, install the
VPS relay, append the host listener/tunnel configuration, arrange renewal and
verify the phone connection. Commands are labelled by the machine that runs them.
The examples target macOS/Linux hosts and a Debian/Ubuntu VPS. Windows requires
its native service/task setup instead of the Unix service commands. To add a
computer to a relay that already exists, follow step 8 instead of reinstalling.

## Configure an already-paired phone

These steps describe current `main`, awaiting packaging. Published App 1.0.83
still uses **Me → Settings → Connection** and the local-computer deployment choice.

1. Open **Me → Connection → Edit routes** on the existing host. Connection is
   immediately above **My network**.
2. Keep the existing direct route, or leave it blank to use relays only. There is
   no deployment-mode selector.
3. Choose **Add VPS relay address**, enter the deployed HTTPS address such as
   `https://192.0.2.10:8443`, and choose **Save routes**. The address here is only
   an example; use the one returned by your deployment.
4. Wait for **Connected** and the VPS route name. Turn off Wi-Fi to check cellular
   access. Routes are saved per device, not automatically pushed to other clients.

Do not remove/re-pair an already trusted host just to add a route. Phones need
neither the SSH private key nor engine API credentials. A new device still needs
the trusted Hub identity from the original host's **Settings → Devices & security
→ Add device**, then owner approval of its pairing code. Update a LAN-only QR
address to the deployed public endpoint in the pairing form before connecting;
never trust a new Hub key merely because an unverified `/health` returned it.

Multiple hosts can share a cloud server, one relay process and one tunnel port,
but each still needs its own relay endpoint (its own public port). An endpoint
forwarding to your Mac cannot also identify your Windows host.

## Common failures and security

- Relay `connected: false`: the service runs but has no host tunnel. Check the
  host, tunnel port, certificate name and allowed client fingerprint.
- TLS error: check hostname/IP, validity, chain, clock and both renewal stages.
  Do not disable certificate checking.
- Wrong Hub identity: correct the route; do not reset trusted identity to bypass it.
- Works on Wi-Fi only: check cloud and OS firewalls, the route and host tunnel.
- Computer off: a relay cannot run its Bots or serve an offline history/file copy.

In the examples, 8443 is the phone HTTPS port, 7443 is the host's tunnel port and
22 is SSH. Several computers on one relay share the tunnel port and each has its
own phone port. The public address is not a password: unfamiliar devices still need
approval and device signatures. Do not approve unknown requests. Public services
remain exposed to traffic attacks and software vulnerabilities despite limits.
Separate process health, authenticated Internet access and physical-phone
acceptance; see [the live IP relay evidence](ip-relay-2026-10-12.md).
