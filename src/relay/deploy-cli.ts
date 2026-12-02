import { isIPv4 } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { probeScreenUdp } from "./screen-udp-probe.js";
import { defaultHubDirectory } from "../hub/config.js";
import { deployRelayWithReceipt, inspectRemoteRelay, prepareRelayDeployment, readInstalledScreenTransport, runRelaySsh, validateSshHost } from "./deploy.js";
import { prepareRelayWatchdogInstall } from "./watchdog.js";

const verifyScreenMedia = "On the controlled computer, enable Screen control → UDP boost (experimental). In an authorized viewer, open … → Performance overlay → Active route and look for UDP · VPS relay while frames render.";
const viewerEntry = "Viewers keep their existing HTTPS address and pairing on upgrade. New viewers enter only the Host HTTPS address. UDP setup belongs to the server administrator.";
const screenChoices = `Screen transport for a new relay:
  TCP only (default): used on a fresh relay. Pass --tcp-only to choose it explicitly.
  TCP + experimental screen UDP: use --screen-udp <VPS public IPv4> or relay.screenUdp.
Apply without a flag uses the file's choice or checks the installed preference over read-only SSH. A dry run cannot resolve the installed preference.
For screen UDP, allow IPv4 UDP on the shared tunnel port in the VPS firewall and cloud security group. Each host's HTTPS entry and the existing tunnel still use TCP.
Every quality uses the existing UDP boost checkbox, off by default. 2K and Up to 3K require compatible HD UDP endpoints and keep H.264/TCP as fallback.
${viewerEntry}
${verifyScreenMedia}`;

function isPublicVpsIpv4(value: string): boolean {
  if (!isIPv4(value)) return false;
  const [a, b, c] = value.split(".").map(Number);
  // Reject private, carrier-grade NAT, link-local, loopback and special-use
  // ranges that cannot be used as a public VPS address.
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113));
}

async function chooseScreenUdpAddress(): Promise<string | undefined> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  input.once("SIGINT", () => input.close());
  const lines = input[Symbol.asyncIterator]();
  const ask = async (prompt: string): Promise<string> => {
    process.stdout.write(prompt);
    const answer = await lines.next();
    if (answer.done || answer.value.trim().toLowerCase() === "q") {
      throw Object.assign(new Error("Relay deployment cancelled."), { exitCode: 130 });
    }
    return answer.value.trim();
  };
  try {
    console.log(`Choose screen transport before applying the relay:
  1. TCP only (default). Ordinary connections and screen viewing use TCP.
  2. TCP + experimental screen UDP. Open IPv4 UDP on the shared tunnel port. Each viewer keeps its HTTPS address. All qualities require compatible endpoints and the Host's UDP boost checkbox.`);
    while (true) {
      const choice = await ask("Screen transport [1/2, Enter for 1, q to cancel]: ");
      if (!choice || choice === "1") return;
      if (choice === "2") break;
      console.log("Enter 1, 2 or q.");
    }
    while (true) {
      const address = await ask("VPS public IPv4 [q to cancel]: ");
      if (isPublicVpsIpv4(address)) return address;
      console.log("Enter a public IPv4 address for the VPS.");
    }
  } finally {
    input.close();
  }
}

export async function runRelayDeploymentCli(argv: string[]): Promise<void> {
  const args = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      host: { type: "string" },
      config: { type: "string" },
      "state-dir": { type: "string" },
      unit: { type: "string" },
      "health-port": { type: "string" },
      "dry-run": { type: "boolean" },
      "screen-udp": { type: "string" },
      "tcp-only": { type: "boolean" },
      human: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command] = args.positionals;
  if (args.values.help || !args.values.host) {
    console.log(`hub relay deploy --host <SSH alias> [--config <relay-deploy.json>] [--tcp-only | --screen-udp <public IPv4>] [--dry-run] [--human | --json]
hub relay status --host <SSH alias>
hub relay watchdog --host <SSH alias> --unit <existing relay.service> --health-port <existing loopback port> [--dry-run]
Dedicated Debian/Ubuntu VPS with systemd; known SSH host and root/passwordless sudo required.
Dry run validates inputs without connecting to SSH and prints JSON by default. Use --human for a readable plan or receipt, or --json for a single JSON document on apply.
Without a saved choice or transport flag, apply checks the VPS before prompting for a fresh interactive install.

${screenChoices}`);
    return;
  }
  if (command === "watchdog") {
    const { host, unit, "health-port": port, "dry-run": dryRun } = args.values;
    if (!unit || !port || !/^\d{1,5}$/.test(port)) throw new Error("Specify --unit and --health-port for the existing relay");
    validateSshHost(host);
    const plan = prepareRelayWatchdogInstall(unit, Number(port));
    if (dryRun) {
      console.log(JSON.stringify({ unit, healthPort: Number(port), timer: plan.timer, check: plan.check }, null, 2));
      return;
    }
    const script = 'if test "$(id -u)" = 0; then sh -s; else sudo -n sh -s; fi';
    const result = (await runRelaySsh(host, script, plan.script)).trim().split("\n").at(-1);
    if (result === `TAROBIRD_WATCHDOG ${plan.timer} enabled`) console.log(`Enabled ${plan.timer} for ${unit}.`);
    else if (result === `TAROBIRD_WATCHDOG ${plan.timer} already-installed`) console.log(`${plan.timer} is already installed. Its enablement was preserved.`);
    else throw new Error("The watchdog installer returned no verified receipt");
    return;
  }
  if (args.values.unit || args.values["health-port"]) throw new Error("--unit and --health-port apply to relay watchdog");
  if (command === "status") { console.log(JSON.stringify(await inspectRemoteRelay(args.values.host), null, 2)); return; }
  if (command !== "deploy") throw new Error("Unknown relay deployment command");
  const { host, human, json } = args.values;
  const { "dry-run": dryRun, "tcp-only": tcpOnly, "screen-udp": screenUdpAddress } = args.values;
  if (human && json) throw new Error("Choose either --human or --json");
  if (tcpOnly && screenUdpAddress !== undefined) throw new Error("Choose either --tcp-only or --screen-udp");
  validateSshHost(host);
  const config = path.resolve(args.values.config ?? path.join(args.values["state-dir"] ?? defaultHubDirectory(), "relay-deploy.json"));
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !dryRun && !json && !tcpOnly && screenUdpAddress === undefined;
  const plan = await prepareRelayDeployment(config, fileURLToPath(new URL("../../relay-runtime.mjs", import.meta.url)), undefined, {
    screenUdpAddress,
    tcpOnly,
    selectScreenUdpAddress: interactive ? chooseScreenUdpAddress : undefined,
    promptForFreshInstall: interactive,
    readInstalledScreenTransport: dryRun ? undefined : () => readInstalledScreenTransport(host),
  });
  const { revision, ports, screenTransport, screenTransportResolved } = plan.summary;
  const udp = plan.udpCheck;
  const mode = udp ? "TCP + experimental screen UDP" : "TCP only";
  if (dryRun) {
    const plannedTransport = screenTransportResolved ? mode
      : "unknown offline. Apply preserves the installed VPS preference. A fresh install defaults to TCP, with a choice on an interactive terminal";
    if (human) console.log(`Relay plan for ${host} (revision ${revision})
Planned screen transport: ${plannedTransport}.
Per-host HTTPS (TCP): ${[ports.public, ...(ports.additionalPublic ?? [])].join(", ")}.
Shared tunnel: TCP ${ports.tunnel}${udp ? `, screen UDP ${udp.port}` : ""}.

${screenChoices}`);
    else console.log(JSON.stringify({ host, ...plan.summary }, null, 2));
    return;
  }

  const { output, health } = await deployRelayWithReceipt(host, plan);
  if (!human && !json) console.log(output);
  const reachable = udp ? await probeScreenUdp(udp.address, udp.port) : null;
  const screenUdp = {
    configured: !!udp,
    ...(udp ? { port: udp.port } : {}),
    reachableFromOperator: reachable,
    media: "not-tested",
  };
  if (json) {
    console.log(JSON.stringify({ host, revision, health, screenTransport, screenUdp }, null, 2));
    return;
  }
  if (!human && udp) console.log(JSON.stringify({ screenUdpReachableFromOperator: reachable, port: udp.port }));
  if (!human && !process.stdout.isTTY) {
    if (reachable === false) console.error("UDP probe timed out. Check the VPS security group and firewall for the shared tunnel port.");
    return;
  }
  const message = [
    `Relay deployed (revision ${revision}). Host tunnel: ${health.connected ? "connected" : "not connected"}.`,
    `Configured screen transport: ${mode}.`,
    viewerEntry,
    ...(udp ? [
      `Shared tunnel UDP ${udp.port}: ${reachable ? "reachable from this operator (STUN reply)" : "no verified reply from this operator; check the VPS firewall and cloud security group"}.`,
      `Screen UDP media: not tested. ${verifyScreenMedia}`,
    ] : []),
  ].join("\n");
  if (human) console.log(message);
  else console.error(message);
}
