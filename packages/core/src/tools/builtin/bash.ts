import { z } from "zod";
import { RestrictedDirectBackend } from "../../sandbox/restricted-direct.js";
import { SandboxManager } from "../../sandbox/manager.js";
import type { SandboxBackend, SandboxExecResult } from "../../sandbox/types.js";
import type { ToolDefinition } from "../../types.js";
import { inspectBashCommand, touchesProtectedSafetyPath } from "../bash-guard.js";

const input = z.object({
  command: z.string().min(1).describe("Shell command to run with the workspace root as cwd"),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional().describe("Timeout in milliseconds (default 30000)"),
});

export type BashInput = z.infer<typeof input>;

export interface ShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  spillPaths: { stdout?: string; stderr?: string };
  killedTree: boolean;
}

/** Compatibility wrapper for callers that only need the legacy shell result shape. */
export async function runShellCommand(
  command: string,
  options: { workspace: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<ShellResult> {
  const backend = new RestrictedDirectBackend({ workspace: options.workspace });
  const result = await backend.exec({
    command,
    cwd: options.workspace,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return toShellResult(result);
}

export const bashTool: ToolDefinition<BashInput> = {
  name: "bash",
  description:
    "Run a shell command with the workspace root as cwd. The command is statically checked, passes through the permission layer, and executes through the configured SandboxBackend.",
  inputSchema: input,
  risk: "high",
  capabilities: ["process.exec", "fs.read", "fs.write"],
  idempotent: false,
  async execute(args, ctx) {
    if (touchesProtectedSafetyPath(args.command)) {
      return { content: "refusing to run a command that touches the safety config or session audit log", isError: true };
    }
    if (ctx.safetyMode !== "off") {
      const check = inspectBashCommand(args.command, ctx.workspace);
      if (!check.ok) return { content: `command rejected: ${check.reason}`, isError: true };
    }

    const sandbox: SandboxBackend =
      ctx.sandbox ?? new RestrictedDirectBackend({ workspace: ctx.workspace, enforceCommandGuard: ctx.safetyMode !== "off" });
    const managedSandbox = new SandboxManager(sandbox);
    let result: SandboxExecResult;
    try {
      result = await managedSandbox.exec({
        command: args.command,
        cwd: ctx.workspace,
        timeoutMs: args.timeout_ms ?? 30_000,
        network: ctx.safetyMode === "strict" ? "deny" : "allow",
        ...(ctx.safetyMode === "strict" ? { minimumEnforcement: "full" as const } : {}),
        overflowDir: ctx.overflowDir,
        label: `bash-${Date.now().toString(36)}`,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: `sandbox rejected: ${message}`, isError: true };
    }

    const parts = [`exit code: ${result.exitCode ?? "null"}`];
    if (result.timedOut) parts.push("status: timed out; process tree killed");
    if (result.aborted) parts.push("status: aborted; process tree killed");
    if (result.truncated) parts.push("status: output truncated; full output saved");
    if (result.stdout) parts.push(`--- stdout ---\n${result.stdout.replace(/\n$/, "")}`);
    if (result.stderr) parts.push(`--- stderr ---\n${result.stderr.replace(/\n$/, "")}`);
    if (!result.stdout && !result.stderr) parts.push("(no output)");

    return {
      content: parts.join("\n"),
      isError: result.timedOut || result.aborted || result.exitCode !== 0,
      metadata: {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
        truncated: result.truncated,
        spillPaths: result.spillPaths,
        killedTree: result.killedTree,
        durationMs: result.durationMs,
        networkEnforced: result.networkEnforced,
        sandbox: sandbox.name,
        sandboxEnforcement: sandbox.capabilities.enforcement,
        safetyMode: ctx.safetyMode ?? "standard",
      },
    };
  },
};

function toShellResult(result: SandboxExecResult): ShellResult {
  return {
    code: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    aborted: result.aborted,
    truncated: result.truncated,
    spillPaths: result.spillPaths,
    killedTree: result.killedTree,
  };
}
