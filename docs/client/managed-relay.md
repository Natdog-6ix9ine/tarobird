# Managed TLS relay

A managed node shares one HTTPS listener across registered Hosts. It selects an exact TLS SNI name, authenticates Host tunnels with a trusted certificate chain and the leaf fingerprint in the signed node manifest, and keeps traffic encrypted between the device and its Host. Devices continue to verify the target Hub identity and use the existing pairing authorization.

Start the node with the standalone relay runtime or the TaroBird CLI.

```sh
tarobird relay managed --config managed-relay.json
```

```json
{
  "controlOrigin": "https://control.example.test",
  "nodeId": "bf727b7c-1894-4fe1-9bd0-324c00b46002",
  "credentialFile": "secrets/node.token",
  "stateDirectory": "state",
  "signingKeys": [
    { "id": "test-1", "publicKeyFile": "manifest-public.pem" }
  ],
  "tls": {
    "ca": "tunnel-ca.pem",
    "cert": "tunnel-node.pem",
    "key": "secrets/tunnel-node.key"
  },
  "publicPort": 443,
  "tunnelPort": 7443,
  "maxConnections": 4096,
  "maxConnectionsPerHost": 128
}
```

Use a dedicated control origin with HTTPS, a private node credential file, and a state directory on durable local storage. Relative file paths resolve next to the configuration file. Configure DNS records for the device SNI routes and the node tunnel name to point at the assigned node. The tunnel server certificate must cover the node tunnel name. Hosts need an issued client certificate chaining to the configured tunnel CA. Domain certificates and their private keys for device traffic are kept on their corresponding Hosts.

Issue one node credential per node and provision the manifest public keys through an authenticated deployment channel. Store signing private keys at the issuer. Restrict filesystem and network access around the managed process. Run the process as an unprivileged account with permission to bind its configured ports.

## Linux VPS installation

Use the checked-in [systemd unit](../../deploy/managed-relay/tarobird-managed-relay.service) and [deployment config](../../deploy/managed-relay/managed-relay.example.json) with a systemd version that supports `LoadCredential=` (for example, Ubuntu 22.04 or later). This layout keeps the existing device and tunnel addresses.

| Location | Ownership and purpose |
| --- | --- |
| `/opt/tarobird-managed-relay/releases/<revision>` | Root-owned program. The service can read the selected release via `current`. |
| `/etc/tarobird-managed-relay` | Root-owned configuration and public verification material. `secrets` is root-only. systemd exposes the node token and tunnel key only to this service while it runs. |
| `/var/lib/tarobird-managed-relay` | Mode `0700`, writable by the dedicated account. Keep the identity, signed snapshot cache and pending usage journal here across releases. |

On startup the unit applies mode `0400` to a copy of the node token in its private `/run/tarobird-managed-relay` directory. This satisfies the CLI's private-file check on systemd versions that present credentials with group ACLs. systemd removes this runtime directory when the unit stops.

Install a trusted Node.js 24 runtime at `/usr/bin/node` and build or obtain the matching standalone `relay-runtime.mjs` (`npm run build`). Stage the unit, edited example, bundle and the issued credential files in a root-only directory. Run the following from that directory on a new node. Replace `install-1` with the release identifier you intend to use.

```sh
sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin tarobird-managed-relay
sudo install -d -o root -g root -m 0755 /opt/tarobird-managed-relay/releases/install-1
sudo install -o root -g root -m 0644 relay-runtime.mjs /opt/tarobird-managed-relay/releases/install-1/relay-runtime.mjs
sudo /usr/bin/node --check /opt/tarobird-managed-relay/releases/install-1/relay-runtime.mjs
sudo ln -s releases/install-1 /opt/tarobird-managed-relay/current
sudo install -d -o root -g tarobird-managed-relay -m 0750 /etc/tarobird-managed-relay
sudo install -d -o root -g root -m 0700 /etc/tarobird-managed-relay/secrets
sudo install -o root -g root -m 0600 node.token tunnel-node.key /etc/tarobird-managed-relay/secrets/
sudo install -o root -g tarobird-managed-relay -m 0640 managed-relay.json manifest-public.pem tunnel-ca.pem tunnel-node.pem /etc/tarobird-managed-relay/
sudo install -o root -g root -m 0644 tarobird-managed-relay.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/tarobird-managed-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now tarobird-managed-relay.service
```

For a node already in service, prepare the new paths first and keep its node ID, token, certificates, host names and ports. Stop the old process before transferring the complete state directory to the dedicated account. Retain a root-only backup and confirm the old service stays stopped while the new unit is active. In a redundant deployment, confirm the sibling route is healthy, migrate one node at a time, and verify its Cloud heartbeat, attached tunnels and a device connection before moving to the next node.

During a program update, stage a fresh root-owned release, verify it and replace the `current` symlink with a same-directory atomic rename (`mv -Tf`). Restart the service to load it. On failure, switch back to the previous program and restart using the current credentials and state. A credential rotation also requires a service restart to refresh the systemd credential copies. Successful starts are visible in the unit journal. Confirm the Cloud heartbeat and a paired device connection before retiring the previous release.

The checked-in unit was tested on Ubuntu 24.04 for startup, low-port binding, read-only releases, credential scope and state retention through a service restart. The node contract and mTLS path have separate loopback integration tests.

## Node contract

- `POST /v1/node/snapshot` returns `{snapshot}`. The compact EdDSA JWT has type `tarobird-relay-snapshot+jwt`, issuer `tarobird-cloud`, audience of the node UUID, a 120-second lifetime, contract version 1, and an increasing decimal-string `generation`. Each tenant gives a Host UUID, exact SNI, tunnel certificate fingerprint, grant epoch, individual expiry in Unix seconds, and an optional rate limit represented by a positive integer or `null`.
- `GET /v1/node/state` returns the node UUID and the last accepted heartbeat sequence. The relay submits a complete observation list to `POST /v1/node/heartbeat`, including the observed grant epoch for each connected Host.
- `POST /v1/node/usage` accepts finalized UTC-minute chunks with Host UUID and exact decimal-string byte counts in both directions. Repeating a finalized minute report sends the same values. Reports remain local until accepted or until they age beyond the receipt window.

The relay persists each verified snapshot before activating its routes. On restart it uses a still-valid cached snapshot and retains the generation floor after expiry. Tenant expiry closes tunnels and device connections. Policy updates remove tenant sessions whose grant or certificate changed. A node authorization refusal also clears its active routes. Repeated heartbeats preserve sequence ordering.

The v1 compact signature and claims are capped at 768,000 bytes for up to 1,000 Hosts, including maximum-length DNS names. The HTTP reader and on-disk cache enforce this budget. Upgrade a node and verify it accepts and persists its snapshot before raising its assigned Host limit. Keep nodes running the previous 512,000-byte reader at a conservative maximum of 650 Hosts each until upgraded.

The usage journal checkpoints the current minute every five seconds during regular operation and seals completed minutes before delivery. A process loss can discard bytes since its previous checkpoint. Keep the state directory across restarts. Track filesystem failures, rejected snapshots, and missed usage checkpoints. When changing manifest signers, provision the next public key first, allow the new signature to reach the persisted cache, then remove the previous public key.

## Compatibility

Managed mode is opt-in. A dedicated relay can still use `tarobird relay --config relay.json`. Host tunnels use the existing control and data protocol, and traffic reaches the Host as ordinary TLS. Managed mode uses TLS streams for screen traffic and leaves the existing self-hosted UDP relay mode available separately. Sharing an address with a phone still uses the normal Host pairing flow.

## Connect a registered Host

After enrolling the Host and issuing its tunnel and device TLS certificates,
point the Host CLI at its managed configuration. The Host must already have a
loopback Hub HTTPS listener serving certificates valid for both route names.

```sh
tarobird host managed-relay --config cloud-host.json --json
tarobird host managed-relay --config cloud-host.json --apply --json
```

`cloud-host.json` contains `apiOrigin`, `relayBaseDomain`, `hostId`,
`hostTokenFile`, `tunnelCaFile`, `tunnelCertFile`, `tunnelKeyFile`,
`targetPort`, and optional `targetHost` and `hubCaFile`. It uses the Host's
existing local identity. All paths in the JSON resolve beside the file. The CLI
checks the scoped service response against the local identity, current tunnel
certificate, configured target listener and both assigned TLS route names.
`--apply` adds or updates the managed entries with an ownership check. The
output reports whether the running Host reloads the tunnel configuration.
An updated Hub applies tunnel changes on its maintenance tick, retaining
unchanged tunnels. Install the business certificate for any new name on the
running loopback HTTPS listener before testing its route.

Add `--watch` to `--apply` to let the running Hub retrieve assignments and
verify staged replacements using this profile. The Host pins the profile to
its configured HTTPS control origin and identity. `--stop-watch` turns off
assignment polling and leaves the last applied local tunnels available.

```sh
tarobird host managed-relay --config cloud-host.json --apply --watch --json
tarobird host managed-relay --stop-watch --json
```

During an operator-staged replacement, the CLI adds a temporary candidate
tunnel while retaining the assigned routes. Automatic verification, or a
manual `--verify-replacement`, checks the public HTTPS name, the business
certificate configured on the Host, and the original Hub public key. The
verification request goes to the control origin. Run a manual verification
again if the new tunnel has yet to attach. After promotion, the next
assignment update publishes the new active route and removes the old
tunnel. A verified candidate keeps the same tunnel ID.

The `routes` array in the JSON result uses the existing VPS route format. Write
that array to a file and pass it to `tarobird host pair --routes FILE` to share
a new pairing code with the phone App. Once a paired owner device connects to
the Hub, it can discover the active routes through authenticated route sync.
If all of its cached routes are unreachable, restore a known route through
the device's route settings first.
Use the optional Hub CA only when the phone needs a private trust root for the
Host's business certificate. The tunnel CA covers the separate mTLS service.
