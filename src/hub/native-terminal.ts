import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "../codex/process-tree.js";

export const MAX_SCROLLBACK_BYTES = 256 * 1024;

export interface TerminalProcessHandle {
  pid?: number;
  shell: string;
  backend: "node-pty" | "pty-script" | "pipe";
  write(data: string): void;
  resize?(cols: number, rows: number): void;
  kill(): Promise<void>;
  onData(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
}

export function createBufferedProcessEmitter() {
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(code: number | null) => void>();
  const earlyChunks: string[] = [];
  let earlyBytes = 0;
  let exited = false;
  let exitCode: number | null = null;

  return {
    emitData(text: string): void {
      if (!text) return;
      if (dataListeners.size === 0) {
        const bytes = Buffer.byteLength(text, "utf8");
        earlyChunks.push(text);
        earlyBytes += bytes;
        while (earlyBytes > MAX_SCROLLBACK_BYTES && earlyChunks.length > 1) {
          earlyBytes -= Buffer.byteLength(earlyChunks.shift()!, "utf8");
        }
        return;
      }
      for (const cb of dataListeners) cb(text);
    },
    emitExit(code: number | null): void {
      if (exited) return;
      exited = true;
      exitCode = code;
      for (const cb of exitListeners) cb(code);
    },
    onData(cb: (chunk: string) => void): void {
      dataListeners.add(cb);
      if (earlyChunks.length > 0) {
        const buffered = earlyChunks.splice(0);
        earlyBytes = 0;
        for (const chunk of buffered) cb(chunk);
      }
    },
    onExit(cb: (code: number | null) => void): void {
      exitListeners.add(cb);
      if (exited) cb(exitCode);
    },
  };
}

interface NativeTerminalOptions {
  command: string;
  args: string[];
  label: string;
  cwd: string;
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
}

export function windowsTerminalLauncherPath(moduleUrl = new URL(import.meta.url)): string {
  const sourceRoot = new URL("../../", moduleUrl);
  // A checkout named dist can also run directly from src.
  const compiled = moduleUrl.pathname.endsWith("/dist/src/hub/native-terminal.js")
    && !existsSync(new URL("package.json", sourceRoot));
  const root = compiled ? new URL("../", sourceRoot) : sourceRoot;
  return fileURLToPath(new URL("bin/tarobot-host-launcher.exe", root));
}

export function bindWindowsTerminal(child: ChildProcess, shell: string): Promise<TerminalProcessHandle | undefined> {
  const { stdin, stdout, stderr } = child;
  const readiness = child.stdio[3];
  child.on("error", () => { /* a missing launcher is handled when its streams close */ });
  if (!stdin || !stdout || !stderr || !(readiness instanceof Readable)) {
    stdin?.destroy();
    return Promise.resolve(undefined);
  }

  const emitter = createBufferedProcessEmitter();
  const decoder = new StringDecoder("utf8");
  let started = false;
  let closing = false;
  let settleStartup!: (terminal: TerminalProcessHandle | undefined) => void;
  let acknowledgeClose!: () => void;
  const startup = new Promise<TerminalProcessHandle | undefined>((resolve) => { settleStartup = resolve; });
  const closed = new Promise<void>((resolve) => { acknowledgeClose = resolve; });

  stdout.on("data", (data: Buffer) => emitter.emitData(decoder.write(data)));
  stderr.on("data", (data: Buffer) => { process.stderr.write(data); });
  stdin.on("error", () => { /* the launcher can exit before a pending write */ });
  child.once("exit", () => { closing = true; });
  child.once("close", (code) => {
    closing = true;
    emitter.emitData(decoder.end());
    acknowledgeClose();
    if (!started) {
      settleStartup(undefined);
      return;
    }
    // ConPTY exit status is a Win32 DWORD. Keep the signed 32-bit form used by node-pty.
    emitter.emitExit(code === null ? null : code | 0);
  });

  const send = (frame: Buffer) => {
    if (!closing && stdin.writable) stdin.write(frame);
  };
  const requestClose = () => {
    if (!closing) {
      closing = true;
      stdin.end(Buffer.from([0x78, 0, 0, 0, 0])); // x = close the session
    }
  };
  const terminal: TerminalProcessHandle = {
    pid: child.pid,
    shell,
    // host.terminal.v1 uses this value for native PTYs, including Windows.
    backend: "node-pty",
    write: (data) => {
      const bytes = Buffer.from(data);
      const frame = Buffer.allocUnsafe(5 + bytes.length);
      frame[0] = 0x69; // i + byte length + UTF-8 data
      frame.writeUInt32LE(bytes.length, 1);
      bytes.copy(frame, 5);
      send(frame);
    },
    resize: (cols, rows) => {
      const frame = Buffer.allocUnsafe(5);
      frame[0] = 0x72; // r + columns + rows
      frame.writeUInt16LE(cols, 1);
      frame.writeUInt16LE(rows, 3);
      send(frame);
    },
    kill: () => {
      requestClose();
      return closed;
    },
    onData: emitter.onData,
    onExit: emitter.onExit,
  };
  // This inherited pipe carries one byte from the launcher after ConPTY attach,
  // job assignment and thread resume. Neither terminal output stream can signal readiness.
  readiness.once("data", (status: Buffer) => {
    if (status.length !== 1 || status[0] !== 1) {
      requestClose();
      return;
    }
    started = true;
    settleStartup(terminal);
  });
  readiness.on("error", () => { if (!started) requestClose(); });
  return startup;
}

export async function spawnNativeTerminal(options: NativeTerminalOptions): Promise<TerminalProcessHandle | undefined> {
  const { command, args, label, cols, rows, cwd } = options;
  const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", ...options.env };

  try {
    if (process.platform === "win32") {
      const launcher = windowsTerminalLauncherPath();
      const child = spawn(launcher, ["--terminal", String(cols), String(rows), command, ...args], {
        cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true,
        // Keep libuv from killing the launcher before it can handle controller EOF.
        detached: true,
      });
      return await bindWindowsTerminal(child, label);
    }

    const specifier = "node-pty";
    // Keep the optional POSIX backend optional for source builds as well.
    const mod = await import(/* @vite-ignore */ specifier) as {
      spawn?: (file: string, args: string[], options: Record<string, unknown>) => {
        pid: number;
        write(data: string): void;
        resize(cols: number, rows: number): void;
        kill(): void;
        onData(listener: (data: string) => void): void;
        onExit(listener: (event: { exitCode: number }) => void): void;
      };
    };
    if (typeof mod.spawn !== "function") return undefined;
    const pty = mod.spawn(command, args, { name: "xterm-256color", cols, rows, cwd, env });
    const emitter = createBufferedProcessEmitter();
    pty.onData((chunk) => emitter.emitData(chunk));
    pty.onExit(({ exitCode }) => emitter.emitExit(exitCode));
    return {
      pid: pty.pid,
      shell: label,
      backend: "node-pty",
      write: (data) => pty.write(data),
      resize: (c, r) => pty.resize(c, r),
      kill: async () => {
        if (pty.pid) await killProcessTree(pty.pid).catch(() => undefined);
        try { pty.kill(); } catch { /* already gone */ }
      },
      onData: emitter.onData,
      onExit: emitter.onExit,
    };
  } catch {
    return undefined;
  }
}
