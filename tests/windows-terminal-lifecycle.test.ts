import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { bindWindowsTerminal, windowsTerminalLauncherPath } from "../src/hub/native-terminal.js";

function fixture(program: string) {
  return spawn(process.execPath, ["-e", `
    const fs = require('node:fs');
    function ready() { fs.writeSync(3, Buffer.from([1])); fs.closeSync(3); }
    ${program}
  `], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
}

describe("Windows native terminal launcher lifecycle", () => {
  it("falls back after a launcher that spawned exits before shell readiness", async () => {
    const child = fixture(`
      // Neither a ready-looking byte in shell output nor one in diagnostics is a handshake.
      process.stdout.write(Buffer.from([1]));
      process.stderr.write('\\x01 not a readiness frame\\n');
      process.exitCode = 1;
    `);
    const launched = once(child, "spawn");
    const terminal = bindWindowsTerminal(child, "cmd.exe");
    await launched;
    expect(await terminal).toBeUndefined();
    expect(child.exitCode).toBe(1);
  });

  it("falls back when the configured launcher executable is missing", async () => {
    const child = spawn(process.execPath + ".missing-terminal-launcher", [], {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    expect(await bindWindowsTerminal(child, "cmd.exe")).toBeUndefined();
  });

  it("drains early and tail output before publishing and replaying a ready shell's original exit code", async () => {
    const child = fixture(`
      process.stdout.write('early ');
      ready();
      process.stdout.write(Buffer.from([0xe7, 0xbb]));
      setTimeout(() => {
        process.stdout.write(Buffer.from([0x88]));
        process.stdout.write(' tail', () => { process.exitCode = 37; });
      }, 15);
    `);
    const pending = bindWindowsTerminal(child, "cmd.exe");
    let racedClose: Promise<void> | undefined;
    child.once("exit", () => { void pending.then((terminal) => { racedClose = terminal?.kill(); }); });
    const terminal = await pending;
    assert(terminal);
    const order: string[] = [];
    terminal.onData((data) => order.push(data));
    await new Promise<void>((resolve) => terminal.onExit((code) => {
      order.push(`exit=${code}`);
      resolve();
    }));
    expect(order.pop()).toBe("exit=37");
    expect(order.join("")).toBe("early 终 tail");
    expect(terminal.kill()).toBe(racedClose);
    await racedClose;
    terminal.onExit((code) => expect(code).toBe(37));
  });

  it("keeps real shell stderr in PTY output and launcher diagnostics off the PTY stream", async () => {
    const child = fixture(`
      ready();
      process.stdout.write('shell stderr via ConPTY');
      process.stderr.write('launcher diagnostic fixture\\n');
      process.exitCode = 23;
    `);
    const terminal = await bindWindowsTerminal(child, "cmd.exe");
    assert(terminal);
    let output = "";
    terminal.onData((data) => { output += data; });
    expect(await new Promise((resolve) => terminal.onExit(resolve))).toBe(23);
    expect(output).toBe("shell stderr via ConPTY");
  });

  it("shares a single close, sends framed input and resize, and waits for the launcher's tail", async () => {
    const child = fixture(`
      ready();
      const chunks = [];
      process.stdin.on('data', chunk => chunks.push(chunk));
      process.stdin.on('end', () => {
        const received = Buffer.concat(chunks);
        setTimeout(() => process.stdout.write(received.toString('hex')), 15);
        process.exitCode = 17;
      });
    `);
    const terminal = await bindWindowsTerminal(child, "cmd.exe");
    assert(terminal);
    let output = "";
    terminal.onData((data) => { output += data; });
    const codes: Array<number | null> = [];
    terminal.onExit((code) => { codes.push(code); });
    terminal.write("a中");
    terminal.resize?.(93, 27);
    const first = terminal.kill();
    expect(terminal.kill()).toBe(first);
    terminal.write("after close");
    terminal.resize?.(99, 29);
    await first;
    expect(output).toBe("690400000061e4b8ad725d001b007800000000");
    expect(codes).toEqual([17]);
    expect(terminal.kill()).toBe(first);
  });

  it("resolves launcher paths inside the package or source checkout", async () => {
    const root = path.resolve("fixture with spaces");
    const expected = path.join(root, "bin", "tarobot-host-launcher.exe");
    for (const entry of ["src/hub/native-terminal.ts", "src/hub/native-terminal.js", "dist/src/hub/native-terminal.js"]) {
      expect(windowsTerminalLauncherPath(pathToFileURL(path.join(root, entry)))).toBe(expected);
    }
    const temporary = await mkdtemp(path.join(tmpdir(), "tarobird-pty-launcher-"));
    try {
      const checkout = path.join(temporary, "dist");
      await mkdir(checkout);
      await writeFile(path.join(checkout, "package.json"), "{}");
      const entry = pathToFileURL(path.join(checkout, "src/hub/native-terminal.js"));
      expect(windowsTerminalLauncherPath(entry)).toBe(path.join(checkout, "bin/tarobot-host-launcher.exe"));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});
