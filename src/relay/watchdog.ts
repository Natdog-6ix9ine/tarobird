import { createHash } from "node:crypto";

const unitPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,79})?\.service$/;

export function relayWatchdog(unit: string, port: number, layout: { name: string; script: string; lock: string }, companionCheck = "") {
  if (!unitPattern.test(unit)) throw new Error("Specify an exact relay systemd service name ending in .service");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Specify the relay's existing loopback health port");
  const { name, script, lock } = layout;
  const check = `#!/bin/sh
set -eu
umask 077
unit='${unit}'
port=${port}

active_pid() {
  properties=$(systemctl show --property=Id,LoadState,UnitFileState,ActiveState,SubState,MainPID,InvocationID "$unit") || return 1
  id= load= enabled= active= sub= pid= invocation=
  while IFS='=' read -r key value; do
    case "$key" in
      Id) id=$value;; LoadState) load=$value;; UnitFileState) enabled=$value;;
      ActiveState) active=$value;; SubState) sub=$value;; MainPID) pid=$value;;
      InvocationID) invocation=$value;;
    esac
  done <<EOF
$properties
EOF
  test "$id" = "$unit" && test "$load" = loaded && test "$active" = active && test "$sub" = running || return 1
  case "$enabled" in enabled|enabled-runtime) ;; *) return 1;; esac
  case "$pid" in ''|0|*[!0-9]*) return 1;; esac
  case "$invocation" in ''|*[!0-9a-f]*) return 1;; esac
  test "\${#invocation}" = 32 || return 1
  printf '%s %s\\n' "$pid" "$invocation"
}

owns_endpoint() {
  sockets=$(ss -H -4 -ltnp "sport = :$port") || return 1
  printf '%s\\n' "$sockets" | awk -v endpoint="127.0.0.1:$port" -v owner="pid=$1," '
    $4 == endpoint && index($0, owner) && gsub(/pid=/, "&") == 1 { verified++ }
    END { exit !(NR == 1 && verified == 1) }
  '
}

is_relay_process() {
  # The supported units run the bundle directly. A different program's
  # listener or a wrapper that owns MainPID is insufficient evidence.
  args=$(tr '\\000' '\\n' < "/proc/$1/cmdline") || return 1
  printf '%s\\n' "$args" | awk '
    NR <= 2 { count = split($0, path, "/"); base = path[count] }
    NR == 1 { node = base ~ /^node(js)?$/ }
    NR == 2 { bundle = base ~ /^relay(-runtime)?[.]mjs$/ }
    NR == 3 { option = $0 == "--config" }
    NR == 4 { config = substr($0, 1, 1) == "/" }
    END { exit !(node && bundle && option && config) }
  '
}

verified_instance() {
  identity=$(active_pid) || return 1
  main="\${identity%% *}"
  is_relay_process "$main" && owns_endpoint "$main" || return 1
  printf '%s\\n' "$identity"
}

if test "\${1:-}" = --validate; then
  verified_instance >/dev/null || { echo 'The enabled relay process must own the specified IPv4 loopback health listener' >&2; exit 1; }
  exit 0
fi

check_relay() {
  state="\${RUNTIME_DIRECTORY:?}"
  if ! instance=$(verified_instance); then
    rm -f "$state/failures"
    return
  fi
  if code=$(curl -q --noproxy '*' --silent --max-time 5 --max-filesize 16384 --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:$port/health") && test "$code" = 200; then
    rm -f "$state/failures" "$state/restarted"
    return
  fi
  # Rearm only after this listener serves health again. Never loop on an
  # unsuccessful restart or restart a new PID based on an old PID's timeouts.
  test ! -e "$state/restarted" || return 0
  previous= failures=0
  if test -f "$state/failures"; then
    IFS= read -r previous < "$state/failures" || previous=
    case "$previous" in
      "$instance 1") failures=1;;
      "$instance 2"|"$instance 3") failures=2;;
    esac
  fi
  failures=$((failures + 1))
  printf '%s %s\\n' "$instance" "$failures" > "$state/failures" || return 1
  test "$failures" = 3 || return 0
  test "$(verified_instance)" = "$instance" || return 0
  # Queue at most one recovery per outage. A concurrent stop job wins.
  touch "$state/restarted" || return 1
  systemctl --no-block --job-mode=fail try-restart "$unit"
}

check_relay
${companionCheck}`;
  const service = `[Unit]
Description=Check the TaroBird relay process
[Service]
Type=oneshot
RuntimeDirectory=${name}
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
TimeoutStartSec=30s
ExecStart=/usr/bin/flock -n -E 0 ${lock} ${script}
`;
  const timer = `[Unit]
Description=TaroBird relay health interval
[Timer]
OnBootSec=60s
OnUnitInactiveSec=60s
RandomizedDelaySec=5s
AccuracySec=5s
[Install]
WantedBy=timers.target
`;
  return { check, service, timer };
}

/** Install only a per-service watchdog. The operator selects the existing unit and port. */
export function prepareRelayWatchdogInstall(unit: string, port: number) {
  if (unit === "tarocub-relay.service") throw new Error("Update the managed watchdog with hub relay deploy and its existing deployment file");
  const id = createHash("sha256").update(unit).digest("hex").slice(0, 16);
  const name = "tarobird-relay-watchdog-" + id;
  const directory = "/etc/tarobird-relay-watchdog";
  const watchdog = relayWatchdog(unit, port, { name, script: `${directory}/${name}`, lock: `/run/lock/${name}.lock` });
  const timer = name + ".timer", check = name + ".service";
  const script = `#!/bin/sh
set -eu
umask 077
test "$(id -u)" = 0 || { echo 'Root or passwordless sudo is required' >&2; exit 1; }
for tool in flock ss curl; do
  command -v "$tool" >/dev/null || { echo 'The relay watchdog requires flock, ss and curl' >&2; exit 1; }
done
exec 9>>/run/lock/${name}.lock
flock -n 9 || { echo 'The selected watchdog is busy' >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cat > "$stage/check" <<'TAROBIRD_RELAY_CHECK'
${watchdog.check}TAROBIRD_RELAY_CHECK
cat > "$stage/service" <<'TAROBIRD_RELAY_SERVICE'
${watchdog.service}TAROBIRD_RELAY_SERVICE
cat > "$stage/timer" <<'TAROBIRD_RELAY_TIMER'
${watchdog.timer}TAROBIRD_RELAY_TIMER
sh "$stage/check" --validate
previous_timer='${unit.slice(0, -8)}-health.timer'
timer_state=$(systemctl is-enabled "$previous_timer" 2>/dev/null || true)
if { test -n "$timer_state" && test "$timer_state" != not-found; } || systemctl is-active --quiet "$previous_timer"; then
  echo 'This relay already has a health timer. Review it before attaching another watchdog.' >&2
  exit 1
fi
test ! -L ${directory} || { echo 'Unexpected watchdog directory' >&2; exit 1; }
check_path=${directory}/${name}
service_path=/etc/systemd/system/${check}
timer_path=/etc/systemd/system/${timer}
existing=0
for file in "$check_path" "$service_path" "$timer_path"; do
  test ! -L "$file" || { echo 'Unexpected watchdog file' >&2; exit 1; }
  if test -e "$file"; then existing=1; fi
done
if test "$existing" = 1; then
  cmp -s "$stage/check" "$check_path" && cmp -s "$stage/service" "$service_path" && cmp -s "$stage/timer" "$timer_path" ||
    { echo 'Existing watchdog differs. Review its files before replacing it.' >&2; exit 1; }
  state=already-installed
else
  if ! (install -d -o root -g root -m 0755 ${directory} &&
    install -o root -g root -m 0755 "$stage/check" "$check_path" &&
    install -o root -g root -m 0644 "$stage/service" "$service_path" &&
    install -o root -g root -m 0644 "$stage/timer" "$timer_path" &&
    systemctl daemon-reload && systemctl enable --now ${timer}); then
    systemctl disable --now ${timer} || true
    rm -f "$timer_path" "$service_path" "$check_path"
    systemctl daemon-reload || true
    exit 1
  fi
  state=enabled
fi
printf 'TAROBIRD_WATCHDOG %s %s\\n' '${timer}' "$state"
`;
  return { script, timer, check };
}
