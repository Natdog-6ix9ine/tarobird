import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_CLI_HELP, runHostCli } from "../src/host-cli/cli.js";
import * as management from "../src/host-cli/management.js";
import * as hostPaths from "../src/host-cli/paths.js";
import * as setup from "../src/host-cli/setup.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function mockCliSetup() {
  vi.spyOn(hostPaths, "resolveHostDirectory").mockResolvedValue("C:\\fixture-host");
  vi.spyOn(setup, "requireInitialized").mockResolvedValue(undefined as never);
}

describe("removed project workflow CLI commands", () => {
  it("no longer advertises workflows, runs, catalog or reuse options in help", () => {
    expect(HOST_CLI_HELP).not.toMatch(/projects (?:workflows|run|catalog)\b/);
    expect(HOST_CLI_HELP).not.toContain("--reuse-if-similar");
    expect(HOST_CLI_HELP).not.toMatch(/handoff workflow/);
    expect(HOST_CLI_HELP).toContain("projects bots PROJECT");
    expect(HOST_CLI_HELP).toContain("handoff directory CONVERSATION");
    expect(HOST_CLI_HELP).toContain("handoff send|wait CONVERSATION --from FILE");
  });

  it("rejects removed projects subcommands, handoff workflow and the old reuse option", async () => {
    mockCliSetup();
    const withManagement = vi.spyOn(management, "withHostManagement").mockImplementation(async (_dir, work) => work({ client: { request: vi.fn() } } as never));
    const projectId = "prj_0123456789abcdef0123456789abcdef";
    for (const sub of ["run", "workflows", "catalog"]) {
      await expect(runHostCli(["projects", sub, projectId, "--state-dir", "C:\\fixture-host"])).rejects.toThrow(
        `projects ${sub} 已移除。请使用 tarobird projects --help。`,
      );
    }
    await expect(runHostCli(["handoff", "workflow", "chat_1", "--state-dir", "C:\\fixture-host"])).rejects.toThrow(
      "handoff workflow 已移除。请使用 tarobot handoff --help。",
    );
    await expect(runHostCli(["projects", "run", projectId, "--reuse-if-similar", "--state-dir", "C:\\fixture-host"])).rejects.toThrow(
      /--reuse-if-similar/,
    );
    await expect(runHostCli(["projects", "workflows", projectId, "--from", "plan.json", "--state-dir", "C:\\fixture-host"])).rejects.toThrow();
    expect(withManagement).toHaveBeenCalled();
  });

  it("keeps handoff directory, send and wait wired to their matched routes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "handoff-cli-"));
    try {
      mockCliSetup();
      vi.spyOn(hostPaths, "resolveHostDirectory").mockResolvedValue(root);
      const request = vi.fn(async (route: string, method = "GET") => ({ route, method }));
      vi.spyOn(management, "withHostManagement").mockImplementation(async (_dir, work) => work({ client: { request } } as never));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await runHostCli(["handoff", "directory", "chat_1", "--state-dir", root, "--json"]);
      expect(request).toHaveBeenLastCalledWith("/api/conversations/chat_1/agent-handoff/directory?scope=all", "GET", undefined);
      const sendFile = path.join(root, "send.json");
      const sendBody = { sourceBotId: "source", targetHostId: "hub_" + "a".repeat(64), targetBotId: "target", text: "Review this", requestId: "handoff_case" };
      await writeFile(sendFile, JSON.stringify(sendBody));
      await runHostCli(["handoff", "send", "chat_1", "--from", sendFile, "--state-dir", root, "--json"]);
      expect(request).toHaveBeenLastCalledWith("/api/conversations/chat_1/agent-handoff/send", "POST", sendBody);
      const waitFile = path.join(root, "wait.json");
      const waitBody = { sourceBotId: "source", requestId: "handoff_case" };
      await writeFile(waitFile, JSON.stringify(waitBody));
      await runHostCli(["handoff", "wait", "chat_1", "--from", waitFile, "--state-dir", root, "--json"]);
      expect(request).toHaveBeenLastCalledWith("/api/conversations/chat_1/agent-handoff/wait", "POST", waitBody);
      expect(log).toHaveBeenCalledTimes(3);
      await expect(runHostCli(["handoff", "send", "chat_1", "--state-dir", root])).rejects.toThrow("请使用 tarobot handoff --help。");
      await expect(runHostCli(["handoff", "directory", "--state-dir", root])).rejects.toThrow("请使用 tarobot handoff --help。");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
