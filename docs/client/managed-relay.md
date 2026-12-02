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
