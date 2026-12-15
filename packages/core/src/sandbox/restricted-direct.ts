import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { HarnessError } from "../errors.js";
import { inspectBashCommand } from "../tools/bash-guard.js";
import { assertWritablePath, resolveWorkspacePath, toDisplayPath } from "../tools/path.js";
import type {
  SandboxBackend,
  SandboxCapabilities,
  SandboxExecRequest,
  SandboxExecResult,
} from "./types.js";

export class SandboxViolationError extends HarnessError {
  constructor(message: string) {
    super(message, "sandbox_violation");
    this.name = "SandboxViolationError";
  }
}

export interface RestrictedDirectBackendOptions {
  workspace: string;
  /** Per-stream output budget returned to the model. Default 64 KiB. */
  maxOutputBytes?: number;
  /** Per-stream capture cap used for spill files. Default 4 MiB. */
  maxCaptureBytes?: number;
  /** Additional environment keys; values come from process.env only. */
  envAllowlist?: string[];
  /** Re-run the static command guard before spawn. Default true. */
  enforceCommandGuard?: boolean;
}

const DEFAULT_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
  "TERM",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
];

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

class StreamCapture {
  private readonly chunks: Buffer[] = [];
  private capturedBytes = 0;
  totalBytes = 0;

  constructor(private readonly maxCaptureBytes: number) {}

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    if (this.capturedBytes >= this.maxCaptureBytes) return;
    const room = this.maxCaptureBytes - this.capturedBytes;
    const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
    this.chunks.push(Buffer.from(slice));
    this.capturedBytes += slice.length;
  }

  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/**
 * Restricted direct execution for hosts without OS sandboxing (notably Windows 10 1809
 * without WSL2/Docker). This is a policy/process boundary, NOT a security sandbox:
 * it validates the cwd, re-runs the static command guard, whitelists the environment,
 * kills the process tree on timeout/abort, and caps output. Interpreters can still
 * escape the static guard and the network is not isolated.
 */
export class RestrictedDirectBackend implements SandboxBackend {
  readonly name = "restricted-direct";
  readonly capabilities: SandboxCapabilities = {
    fsBoundary: "workspace-realpath",
    processTreeKill: true,
    envWhitelist: true,
    network: "none",
    enforcement: "partial",
  };

  private readonly workspace: string;
  private readonly maxOutputBytes: number;
  private readonly maxCaptureBytes: number;
  private readonly envKeys: Set<string>;
  private readonly enforceCommandGuard: boolean;

  constructor(options: RestrictedDirectBackendOptions) {
    this.workspace = resolveWorkspacePath(options.workspace, ".");
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.maxCaptureBytes = Math.max(this.maxOutputBytes * 2, options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES);
    this.envKeys = new Set([...DEFAULT_ENV_KEYS, ...(options.envAllowlist ?? [])].map((key) => key.toLowerCase()));
    this.enforceCommandGuard = options.enforceCommandGuard ?? true;
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    const startedAt = performance.now();
    const cwd = resolveWorkspacePath(this.workspace, request.cwd ?? ".");
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new SandboxViolationError(`sandbox cwd is not a directory: ${request.cwd ?? "."}`);
    }
    if (this.enforceCommandGuard) {
      const check = inspectBashCommand(request.command, this.workspace);
      if (!check.ok) throw new SandboxViolationError(`command rejected: ${check.reason ?? "static guard"}`);
    }

    if (request.signal?.aborted) {
      return this.emptyResult(startedAt, { aborted: true });
    }

    const env = this.buildEnv(request.env);
    const label = sanitizeLabel(request.label ?? `exec-${randomBytes(3).toString("hex")}`);
    const stdoutCapture = new StreamCapture(this.maxCaptureBytes);
    const stderrCapture = new StreamCapture(this.maxCaptureBytes);
    const timeoutMs = Math.max(100, request.timeoutMs ?? 30_000);
    const signal = request.signal;

    return new Promise<SandboxExecResult>((resolvePromise) => {
      const child = spawn(request.command, {
        cwd,
        shell: true,
        windowsHide: true,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killedTree = false;

      const finish = (exitCode: number | null, spawnError?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        signal?.removeEventListener("abort", onAbort);
        if (spawnError) stderrCapture.push(Buffer.from(`spawn error: ${spawnError.message}`));

        const stdout = this.renderStream(stdoutCapture, "stdout", request, label);
        const stderr = this.renderStream(stderrCapture, "stderr", request, label);
        const truncated = stdoutCapture.totalBytes > this.maxOutputBytes || stderrCapture.totalBytes > this.maxOutputBytes;

        resolvePromise({
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          durationMs: Math.round(performance.now() - startedAt),
          timedOut,
          aborted,
          truncated,
          spillPaths: {
            ...(stdout.spillPath ? { stdout: stdout.spillPath } : {}),
            ...(stderr.spillPath ? { stderr: stderr.spillPath } : {}),
          },
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          killedTree,
          networkEnforced: false,
        });
      };

      const killTree = (): void => {
        if (child.pid === undefined) return;
        killedTree = killProcessTree(child.pid);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        forceTimer = setTimeout(() => finish(null), 3_000);
      }, timeoutMs);
      timer.unref?.();

      let forceTimer: NodeJS.Timeout | undefined;

      const onAbort = (): void => {
        aborted = true;
        killTree();
        forceTimer = setTimeout(() => finish(null), 3_000);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => stdoutCapture.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrCapture.push(chunk));
      child.on("error", (error) => finish(null, error));
      child.on("close", (code) => finish(code));
    });
  }

  private emptyResult(startedAt: number, flags: { aborted?: boolean }): SandboxExecResult {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Math.round(performance.now() - startedAt),
      timedOut: false,
      aborted: flags.aborted ?? false,
      truncated: false,
      spillPaths: {},
      killedTree: false,
      networkEnforced: false,
    };
  }

  private buildEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && this.envKeys.has(key.toLowerCase())) env[key] = value;
    }

    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
    env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);

    for (const [key, value] of Object.entries(extra ?? {})) {
      if (!this.envKeys.has(key.toLowerCase())) {
        throw new SandboxViolationError(`environment key is not allowlisted: ${key}`);
      }
      env[key] = value;
    }
    return env;
  }

  private renderStream(
    capture: StreamCapture,
    stream: "stdout" | "stderr",
    request: SandboxExecRequest,
    label: string,
  ): { text: string; spillPath?: string } {
    const full = capture.buffer();
    if (capture.totalBytes <= this.maxOutputBytes) {
      return { text: full.toString("utf8") };
    }

    const head = truncateUtf8(full, this.maxOutputBytes);
    const spillPath = this.writeSpill(stream, request, label, full);
    const pointer = spillPath ? toDisplayPath(this.workspace, spillPath) : "(full output unavailable)";
    const text = `${head}\n[output truncated: ${capture.totalBytes} bytes total; full output: ${pointer}]\n`;
    return { text, ...(spillPath ? { spillPath } : {}) };
  }

  private writeSpill(
    stream: "stdout" | "stderr",
    request: SandboxExecRequest,
    label: string,
    full: Buffer,
  ): string | undefined {
    try {
      const dir = request.overflowDir ?? join(this.workspace, ".harness", "overflow", "sandbox");
      assertWritablePath(this.workspace, dir);
      mkdirSync(dir, { recursive: true });
      const target = join(dir, `${label}.${stream}.log`);
      writeFileSync(target, full);
      return target;
    } catch {
      return undefined;
    }
  }
}

function sanitizeLabel(label: string): string {
  const cleaned = label.replace(/[^A-Za-z0-9_-]/g, "-").replace(/-+/g, "-").slice(0, 80);
  return cleaned.length > 0 ? cleaned : `exec-${randomBytes(3).toString("hex")}`;
}

/** Truncate at a UTF-8 code point boundary so Chinese/emoji never become replacement chars. */
export function truncateUtf8(buffer: Buffer, maxBytes: number): string {
  if (buffer.length <= maxBytes) return buffer.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

function killProcessTree(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 10_000,
      });
      // taskkill can return 1 when part of the tree already exited; the shell pid
      // is the authoritative signal that the tree is gone.
      if (result.status === 0 || !isProcessAlive(pid)) return true;
    } catch {
      // fall through to child.kill
    }
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return !isProcessAlive(pid);
    }
  }

  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
