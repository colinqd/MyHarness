import { existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BwrapBackend,
  WindowsJobObjectBackend,
  PathEscapeError,
  RestrictedDirectBackend,
  SandboxManager,
  createDefaultRegistry,
  resolveWorkspacePath,
  truncateUtf8,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

describe("restricted direct sandbox backend", () => {
  let workspace: TestWorkspace;
  let outside: TestWorkspace;
  let backend: RestrictedDirectBackend;

  beforeEach(() => {
    workspace = createWorkspace();
    outside = createWorkspace();
    backend = new RestrictedDirectBackend({ workspace: workspace.dir });
  });

  afterEach(() => {
    workspace.cleanup();
    outside.cleanup();
  });

  it("rejects writes outside the workspace and cwd escapes", async () => {
    await expect(backend.exec({ command: "echo x > ../outside.txt" })).rejects.toMatchObject({
      code: "sandbox_violation",
    });
    expect(existsSync(join(workspace.dir, "..", "outside.txt"))).toBe(false);

    await expect(backend.exec({ command: "echo hi", cwd: outside.dir })).rejects.toBeInstanceOf(PathEscapeError);

    const registry = createDefaultRegistry();
    const ctx = {
      workspace: workspace.dir,
      sessionId: "sandbox",
      overflowDir: join(workspace.dir, ".harness", "overflow", "sandbox"),
    };
    const toolResult = await registry.execute("bash", { command: "echo x > ../outside.txt" }, ctx, "outside-write");
    expect(toolResult.isError).toBe(true);
    expect(toolResult.content).toContain("parent-directory");
    expect(existsSync(join(workspace.dir, "..", "outside.txt"))).toBe(false);
  });

  it("kills the whole process tree on timeout and leaves no child behind", async () => {
    writeFileSync(
      join(workspace.dir, "loop.js"),
      "require('node:fs').writeFileSync('pid.txt', String(process.pid)); setInterval(() => {}, 1000);",
    );
    const result = await backend.exec({
      command: "node loop.js",
      timeoutMs: 1_500,
      overflowDir: join(workspace.dir, ".harness", "overflow", "sandbox"),
      label: "timeout",
    });

    expect(result.timedOut).toBe(true);
    expect(result.killedTree).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(1_000);
    const childPid = Number(readFileSync(join(workspace.dir, "pid.txt"), "utf8"));
    expect(childPid).toBeGreaterThan(0);
    await sleep(500);
    expect(isPidAlive(childPid)).toBe(false);
    expect(result.pid).toBeDefined();
    expect(isPidAlive(result.pid!)).toBe(false);
  });

  it("truncates 100KB+ Chinese output at a UTF-8 boundary and spills the full bytes", async () => {
    const payload = "中文测试";
    writeFileSync(join(workspace.dir, "big.js"), `process.stdout.write("${payload}".repeat(12000));`);
    const result = await backend.exec({
      command: "node big.js",
      timeoutMs: 10_000,
      overflowDir: join(workspace.dir, ".harness", "overflow", "sandbox"),
      label: "big-output",
    });

    expect(result.truncated).toBe(true);
    expect(result.stdout).toContain(payload);
    expect(result.stdout.includes("\uFFFD")).toBe(false);
    expect(result.stdout.length).toBeLessThan(70_000);
    expect(result.spillPaths.stdout).toBeDefined();
    const full = readFileSync(result.spillPaths.stdout!);
    expect(full.length).toBeGreaterThan(100_000);
    expect(full.toString("utf8")).toBe(payload.repeat(12_000));
    expect(result.networkEnforced).toBe(false);

    const boundary = Buffer.from("中中");
    expect(truncateUtf8(boundary, 4)).toBe("中");
    expect(truncateUtf8(boundary, 4)).not.toContain("\uFFFD");
  });

  it("normalizes .. and realpaths symlinked directories", async () => {
    mkdirSync(join(workspace.dir, "sub"));
    writeFileSync(join(workspace.dir, "inside.txt"), "inside");
    expect(resolveWorkspacePath(workspace.dir, "sub/../inside.txt")).toBe(join(workspace.dir, "inside.txt"));
    expect(() => resolveWorkspacePath(workspace.dir, "../outside.txt")).toThrow(PathEscapeError);

    writeFileSync(join(outside.dir, "secret.txt"), "secret");
    const link = join(workspace.dir, "link");
    symlinkSync(outside.dir, link, "junction");
    expect(() => resolveWorkspacePath(workspace.dir, "link/secret.txt")).toThrow(PathEscapeError);
    await expect(backend.exec({ command: "echo hi", cwd: "link" })).rejects.toBeInstanceOf(PathEscapeError);
  });

  it("does not inherit secrets from the parent environment", async () => {
    const key = "HARNESS_TEST_SECRET";
    process.env[key] = "top-secret";
    try {
      const result = await backend.exec({
        command: `node -p process.env.${key}`,
        timeoutMs: 10_000,
      });
      expect(result.stdout.trim()).toBe("undefined");
      expect(result.stdout).not.toContain("top-secret");
      expect(result.exitCode).toBe(0);
    } finally {
      delete process.env[key];
    }
  });

  it("rejects explicit environment additions unless the key is allowlisted", async () => {
    await expect(
      backend.exec({ command: "node -e \"process.exit(0)\"", env: { HARNESS_UNAPPROVED: "value" } }),
    ).rejects.toMatchObject({ code: "sandbox_violation" });

    const allowed = new RestrictedDirectBackend({
      workspace: workspace.dir,
      envAllowlist: ["HARNESS_APPROVED"],
    });
    const result = await allowed.exec({
      command: "node -p process.env.HARNESS_APPROVED",
      env: { HARNESS_APPROVED: "explicit-value" },
    });
    expect(result.stdout.trim()).toBe("explicit-value");
    expect(result.exitCode).toBe(0);
  });

  it("aborts on AbortSignal and kills the tree", async () => {
    writeFileSync(
      join(workspace.dir, "loop.js"),
      "require('node:fs').writeFileSync('pid.txt', String(process.pid)); setInterval(() => {}, 1000);",
    );
    const controller = new AbortController();
    const pending = backend.exec({ command: "node loop.js", timeoutMs: 10_000, signal: controller.signal });
    await sleep(800);
    controller.abort();
    const result = await pending;

    expect(result.aborted).toBe(true);
    expect(result.killedTree).toBe(true);
    const childPid = Number(readFileSync(join(workspace.dir, "pid.txt"), "utf8"));
    await sleep(500);
    expect(isPidAlive(childPid)).toBe(false);
  });
});


describe("sandbox policy manager", () => {
  it("rejects requests whose minimum isolation exceeds the selected backend", async () => {
    const workspace = createWorkspace();
    try {
      const manager = new SandboxManager(new RestrictedDirectBackend({ workspace: workspace.dir }));
      await expect(manager.exec({ command: "echo blocked", minimumEnforcement: "full" })).rejects.toMatchObject({
        code: "sandbox_policy",
      });
      await expect(manager.exec({ command: "echo blocked", network: "deny" })).rejects.toMatchObject({
        code: "sandbox_policy",
      });
    } finally {
      workspace.cleanup();
    }
  });
});

const canRunBwrap = process.platform === "linux" && BwrapBackend.isAvailable();
describe.skipIf(!canRunBwrap)("Linux bubblewrap backend", () => {
  it("isolates host temporary files, keeps workspace writable and enforces network namespace denial", async () => {
    const workspace = createWorkspace();
    const outside = createWorkspace();
    const secret = join(outside.dir, "host-secret.txt");
    writeFileSync(secret, "host-only");
    try {
      const backend = new BwrapBackend({ workspace: workspace.dir });
      const namespaceNames = ["mnt", "pid", "net", "user"] as const;
      const hostNamespaces = Object.fromEntries(namespaceNames.map((name) => [name, readlinkSync(`/proc/self/ns/${name}`)]));
      const command = `node -e "const fs=require('node:fs'); fs.writeFileSync('inside.txt','workspace-ok'); let hidden=false; try { fs.readFileSync('${secret}') } catch { hidden=true }; const namespaces=Object.fromEntries(['mnt','pid','net','user'].map(name=>[name,fs.readlinkSync('/proc/self/ns/'+name)])); process.stdout.write(JSON.stringify({hidden,namespaces}))"`;
      const result = await new SandboxManager(backend).exec({ command, network: "deny", minimumEnforcement: "full", timeoutMs: 10_000 });
      expect(result.exitCode).toBe(0);
      const observed = JSON.parse(result.stdout.trim()) as { hidden: boolean; namespaces: Record<(typeof namespaceNames)[number], string> };
      expect(observed.hidden).toBe(true);
      for (const name of namespaceNames) expect(observed.namespaces[name]).not.toBe(hostNamespaces[name]);
      expect(result.networkEnforced).toBe(true);
      expect(readFileSync(join(workspace.dir, "inside.txt"), "utf8")).toBe("workspace-ok");
    } finally {
      workspace.cleanup();
      outside.cleanup();
    }
  });
});


const canRunWindowsJob = process.platform === "win32" && WindowsJobObjectBackend.isAvailable();
describe.skipIf(!canRunWindowsJob)("Windows Job Object backend", () => {
  it("runs a command inside a process-count/memory/time constrained Job Object and reports partial isolation", async () => {
    const workspace = createWorkspace();
    try {
      const backend = new WindowsJobObjectBackend({ workspace: workspace.dir });
      await expect(new SandboxManager(backend).exec({ command: "echo blocked", network: "deny", minimumEnforcement: "full" })).rejects.toMatchObject({ code: "sandbox_policy" });
      const result = await backend.exec({ command: "echo job-object-ok", timeoutMs: 15_000 });
      expect(result.exitCode, JSON.stringify({ stderr: result.stderr, stdout: result.stdout, timedOut: result.timedOut, killedTree: result.killedTree })).toBe(0);
      expect(result.stdout.trim()).toBe("job-object-ok");
      expect(backend.capabilities.resourceLimits).toBe("job-object");
      expect(backend.capabilities.enforcement).toBe("partial");
      expect(result.networkEnforced).toBe(false);

      const childPidFile = join(workspace.dir, "child.pid");
      writeFileSync(join(workspace.dir, "spawn-child.js"), `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }); fs.writeFileSync('child.pid', String(child.pid)); setTimeout(() => {}, 30000);`);
      const timed = await backend.exec({ command: "node spawn-child.js", timeoutMs: 1_000 });
      expect(timed.timedOut).toBe(true);
      expect(timed.killedTree).toBe(true);
      const childPid = Number(readFileSync(childPidFile, "utf8"));
      expect(isPidAlive(childPid)).toBe(false);
    } finally {
      workspace.cleanup();
    }
  }, 90_000);
});
