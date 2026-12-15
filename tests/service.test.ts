import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessError, generateService, type ServiceOptions } from "@harness/core";
import { runAutoCommand } from "@harness/cli/automations";
import { createWorkspace } from "./helpers.js";

const base: ServiceOptions = {
  platform: "linux",
  nodePath: "/usr/local/bin/node",
  cliPath: "/opt/harness/packages/cli/dist/index.js",
  workspace: "/home/dev/project",
  intervalMs: 45_000,
};

function stubStdout(): { output(): string; restore(): void } {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string) => {
    chunks.push(String(chunk));
    return true;
  };
  return { output: () => chunks.join(""), restore: () => void (process.stdout.write = write) };
}

describe("automation service definitions", () => {
  it("renders a systemd unit with working directory, command and restart policy", () => {
    const service = generateService(base);

    expect(service.kind).toBe("systemd");
    expect(service.filename).toBe("harness-automations.service");
    expect(service.content).toContain("Type=simple");
    expect(service.content).toContain("WorkingDirectory=/home/dev/project");
    expect(service.content).toContain(
      'ExecStart="/usr/local/bin/node" "/opt/harness/packages/cli/dist/index.js" "auto" "daemon" "--interval" "45s" "--cwd" "/home/dev/project"',
    );
    expect(service.content).toContain("Restart=on-failure");
    expect(service.content).toContain("WantedBy=default.target");
  });

  it("renders a launchd plist with arguments, working directory and keep-alive", () => {
    const service = generateService({ ...base, platform: "darwin" });

    expect(service.kind).toBe("launchd");
    expect(service.filename).toBe("ai.harness.harness-automations.plist");
    expect(service.content).toContain("<key>Label</key>");
    expect(service.content).toContain("<string>ai.harness.harness-automations</string>");
    expect(service.content).toContain("<key>WorkingDirectory</key>");
    expect(service.content).toContain("<string>/home/dev/project</string>");
    expect(service.content).toContain("<string>auto</string>");
    expect(service.content).toContain("<string>daemon</string>");
    expect(service.content).toContain("<key>KeepAlive</key>");
    expect(service.content).toContain("<key>RunAtLoad</key>");
  });

  it("renders a PowerShell schtasks registration with restart settings", () => {
    const service = generateService({ ...base, platform: "win32", workspace: "C:\\dev\\project" });

    expect(service.kind).toBe("schtasks");
    expect(service.filename).toBe("harness-automations.ps1");
    expect(service.content).toContain("New-ScheduledTaskAction");
    expect(service.content).toContain("-WorkingDirectory $workingDirectory");
    expect(service.content).toContain("$workingDirectory = 'C:\\dev\\project'");
    expect(service.content).toContain("New-ScheduledTaskSettingsSet -RestartCount 3");
    expect(service.content).toContain("Register-ScheduledTask");
    expect(service.content).toContain("auto daemon --interval 45s");
  });

  it("rejects an unsupported platform with an actionable error", () => {
    try {
      generateService({ ...base, platform: "aix" });
      throw new Error("expected generateService to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(HarnessError);
      expect((error as HarnessError).code).toBe("service_platform_unsupported");
      expect((error as HarnessError).message).toContain('platform "aix"');
      expect((error as HarnessError).message).toContain("linux, darwin, win32");
    }
  });

  it("prints by default and refuses to overwrite an existing file without --force", async () => {
    const workspace = createWorkspace();
    try {
      const target = join(workspace.dir, "harness-automations.service");
      const env = { ...process.env, HARNESS_SERVICE_PLATFORM: "linux" } as NodeJS.ProcessEnv;
      const restoreEnv = process.env.HARNESS_SERVICE_PLATFORM;
      process.env.HARNESS_SERVICE_PLATFORM = "linux";
      try {
        const printed = stubStdout();
        try {
          expect(await runAutoCommand(["install-service"])).toBe(0);
        } finally {
          printed.restore();
        }
        expect(printed.output()).toContain("ExecStart=");
        expect(existsSync(target)).toBe(false);

        expect(await runAutoCommand(["install-service", "--write", target])).toBe(0);
        expect(readFileSync(target, "utf8")).toContain("ExecStart=");

        // second write without --force must not clobber the file
        const before = readFileSync(target, "utf8");
        expect(await runAutoCommand(["install-service", "--write", target])).toBe(1);
        expect(readFileSync(target, "utf8")).toBe(before);

        expect(await runAutoCommand(["install-service", "--write", target, "--force"])).toBe(0);
      } finally {
        if (restoreEnv === undefined) delete process.env.HARNESS_SERVICE_PLATFORM;
        else process.env.HARNESS_SERVICE_PLATFORM = restoreEnv;
        void env;
      }
    } finally {
      workspace.cleanup();
    }
  });
});
