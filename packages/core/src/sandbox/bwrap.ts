import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { assertWritablePath, resolveWorkspacePath, toDisplayPath } from "../tools/path.js";
import { SandboxPolicyError } from "./manager.js";
import { SandboxViolationError, truncateUtf8 } from "./restricted-direct.js";
import type { SandboxBackend, SandboxCapabilities, SandboxExecRequest, SandboxExecResult } from "./types.js";

export interface BwrapBackendOptions {
  workspace: string;
  executable?: string;
  maxOutputBytes?: number;
  maxCaptureBytes?: number;
  cpuTimeSeconds?: number;
  memoryLimitMb?: number;
  processLimit?: number;
  envAllowlist?: string[];
}
const SAFE_ENV = ["LANG", "LC_ALL", "TERM", "TZ"];
const DEFAULT_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_CAPTURE_BYTES = 4 * 1024 * 1024;

/** Linux bubblewrap namespace backend; this is not a VM or a claim of escape-proof execution. */
export class BwrapBackend implements SandboxBackend {
  private static defaultAvailability: boolean | undefined;
  readonly name = "linux-bwrap";
  readonly capabilities: SandboxCapabilities = {
    fsBoundary: "mount-namespace",
    processTreeKill: true,
    envWhitelist: true,
    network: "namespace",
    enforcement: "full",
    resourceLimits: "rlimit",
  };
  private readonly workspace: string;
  private readonly executable: string;
  private readonly maxOutputBytes: number;
  private readonly maxCaptureBytes: number;
  private readonly cpuTimeSeconds: number;
  private readonly memoryLimitMb: number;
  private readonly processLimit: number;
  private readonly envAllowlist: Set<string>;

  constructor(options: BwrapBackendOptions) {
    if (process.platform !== "linux") throw new SandboxPolicyError("bwrap backend is supported only on Linux");
    this.workspace = realpathSync(resolve(options.workspace));
    this.executable = options.executable ?? "bwrap";
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES;
    this.maxCaptureBytes = Math.max(this.maxOutputBytes, options.maxCaptureBytes ?? DEFAULT_CAPTURE_BYTES);
    this.cpuTimeSeconds = options.cpuTimeSeconds ?? 60;
    this.memoryLimitMb = options.memoryLimitMb ?? 8192;
    this.processLimit = options.processLimit ?? 64;
    this.envAllowlist = new Set([...SAFE_ENV, ...(options.envAllowlist ?? [])].map((key) => key.toLowerCase()));
    if (this.cpuTimeSeconds < 1 || this.memoryLimitMb < 128 || this.processLimit < 1) throw new RangeError("invalid bwrap resource limits");
  }

  static isAvailable(executable = "bwrap"): boolean {
    if (process.platform !== "linux") return false;
    if (executable === "bwrap" && this.defaultAvailability !== undefined) return this.defaultAvailability;
    let available = false;
    try { available = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 3_000 }).status === 0; }
    catch { available = false; }
    if (executable === "bwrap") this.defaultAvailability = available;
    return available;
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (!BwrapBackend.isAvailable(this.executable)) throw new SandboxPolicyError("bubblewrap is unavailable; refusing to fall back to host execution");
    const startedAt = performance.now();
    if (request.signal?.aborted) return emptyResult(startedAt, true);
    const cwd = resolveWorkspacePath(this.workspace, request.cwd ?? ".");
    const relativeCwd = relative(this.workspace, cwd);
    if (relativeCwd === ".." || relativeCwd.startsWith(`..${sep}`) || isAbsolute(relativeCwd)) throw new SandboxViolationError("sandbox cwd escapes workspace");
    const args = this.buildArgs(request.network === "deny");
    const limitCommand = `ulimit -t ${this.cpuTimeSeconds}; ulimit -v ${this.memoryLimitMb * 1024}; ulimit -u ${this.processLimit}; exec /bin/sh -c "$1"`;
    const env = this.buildEnv(request.env);
    const label = sanitize(request.label);
    const timeoutMs = Math.max(100, request.timeoutMs ?? 30_000);
    const sandboxCwd = relativeCwd ? `/workspace/${relativeCwd.split(sep).join("/")}` : "/workspace";

    return new Promise<SandboxExecResult>((resolvePromise) => {
      const child = spawn(this.executable, [...args, "--chdir", sandboxCwd, "--", "/bin/sh", "-c", limitCommand, "harness", request.command], {
        cwd: this.workspace, env, stdio: ["ignore", "pipe", "pipe"], detached: true,
      });
      const stdout = new BoundedCapture(this.maxCaptureBytes);
      const stderr = new BoundedCapture(this.maxCaptureBytes);
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killedTree = false;
      let forceTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null, error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        request.signal?.removeEventListener("abort", onAbort);
        if (error) stderr.push(Buffer.from(`sandbox spawn error: ${error.message}`));
        const out = renderCapture(stdout, this.maxOutputBytes, this.workspace, request.overflowDir, label, "stdout");
        const err = renderCapture(stderr, this.maxOutputBytes, this.workspace, request.overflowDir, label, "stderr");
        resolvePromise({
          exitCode: code, stdout: out.text, stderr: err.text, durationMs: Math.round(performance.now() - startedAt),
          timedOut, aborted, truncated: stdout.totalBytes > this.maxOutputBytes || stderr.totalBytes > this.maxOutputBytes,
          spillPaths: { ...(out.path ? { stdout: out.path } : {}), ...(err.path ? { stderr: err.path } : {}) },
          ...(child.pid !== undefined ? { pid: child.pid } : {}), killedTree, networkEnforced: request.network === "deny" && error === undefined,
        });
      };
      const killTree = (): void => {
        if (child.pid === undefined) return;
        try { process.kill(-child.pid, "SIGKILL"); killedTree = true; }
        catch { try { process.kill(child.pid, "SIGKILL"); } catch { /* already exited */ } killedTree = false; }
      };
      const timer = setTimeout(() => { timedOut = true; killTree(); forceTimer = setTimeout(() => finish(null), 3_000); }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => { aborted = true; killTree(); forceTimer = setTimeout(() => finish(null), 3_000); };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      stdout.attach(child.stdout);
      stderr.attach(child.stderr);
      child.on("error", (error) => finish(null, error));
      child.on("close", (code) => finish(code));
    });
  }

  private buildArgs(denyNetwork: boolean): string[] {
    const args = ["--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts"];
    if (denyNetwork) args.push("--unshare-net");
    // bubblewrap starts from an empty root. Create mount points before binding host system trees.
    for (const path of ["/usr", "/bin", "/lib", "/lib64", "/etc", "/etc/ssl", "/etc/ssl/certs"]) args.push("--dir", path);
    for (const path of ["/usr", "/bin", "/lib", "/lib64"]) if (existsSync(path)) args.push("--ro-bind", realpathSync(path), path);
    if (existsSync("/etc/ssl/certs")) args.push("--ro-bind", realpathSync("/etc/ssl/certs"), "/etc/ssl/certs");
    this.addNodeRuntimeMounts(args);
    args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/workspace", "--bind", this.workspace, "/workspace");
    args.push("--setenv", "HOME", "/tmp", "--setenv", "PATH", [dirname(process.execPath), "/usr/bin", "/bin"].join(":"));
    for (const key of SAFE_ENV) {
      const entry = Object.entries(process.env).find(([name, value]) => name.toLowerCase() === key.toLowerCase() && value !== undefined);
      if (entry && this.envAllowlist.has(key.toLowerCase())) args.push("--setenv", key, entry[1]!);
    }
    return args;
  }

  private addNodeRuntimeMounts(args: string[]): void {
    const nodeDir = realpathSync(dirname(process.execPath));
    if (nodeDir === "/usr" || nodeDir.startsWith("/usr/") || nodeDir === "/bin" || nodeDir.startsWith("/bin/")) return;
    let current = "";
    for (const part of nodeDir.split("/").filter(Boolean)) { current += `/${part}`; args.push("--dir", current); }
    args.push("--ro-bind", nodeDir, nodeDir);
  }

  private buildEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { HOME: "/tmp", PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && this.envAllowlist.has(key.toLowerCase())) env[key] = value;
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (!this.envAllowlist.has(key.toLowerCase())) throw new SandboxViolationError(`environment key is not allowlisted: ${key}`);
      env[key] = value;
    }
    return env;
  }
}

class BoundedCapture {
  private readonly chunks: Buffer[] = [];
  totalBytes = 0;
  private capturedBytes = 0;
  constructor(private readonly limit: number) {}
  attach(stream: NodeJS.ReadableStream | null): void { stream?.on("data", (chunk: Buffer) => this.push(chunk)); }
  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    const room = this.limit - this.capturedBytes;
    if (room <= 0) return;
    const slice = chunk.subarray(0, room);
    this.chunks.push(Buffer.from(slice));
    this.capturedBytes += slice.length;
  }
  buffer(): Buffer { return Buffer.concat(this.chunks); }
}
function renderCapture(capture: BoundedCapture, maxOutput: number, workspace: string, overflowDir: string | undefined, label: string, stream: "stdout" | "stderr"): { text: string; path?: string } {
  const full = capture.buffer();
  if (capture.totalBytes <= maxOutput) return { text: full.toString("utf8") };
  let path: string | undefined;
  try {
    const dir = overflowDir ?? resolve(workspace, ".harness", "overflow", "sandbox");
    assertWritablePath(workspace, dir);
    mkdirSync(dir, { recursive: true });
    path = resolve(dir, `${label}.${stream}.log`);
    writeFileSync(path, full);
  } catch { path = undefined; }
  const pointer = path ? toDisplayPath(workspace, path) : "(full output unavailable)";
  return { text: `${truncateUtf8(full, maxOutput)}\n[output truncated: ${capture.totalBytes} bytes; captured output: ${pointer}]\n`, ...(path ? { path } : {}) };
}
function sanitize(label: string | undefined): string {
  const value = (label ?? `bwrap-${randomBytes(4).toString("hex")}`).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return value || "bwrap";
}
function emptyResult(startedAt: number, aborted: boolean): SandboxExecResult {
  return { exitCode: null, stdout: "", stderr: "", durationMs: Math.round(performance.now() - startedAt), timedOut: false, aborted, truncated: false, spillPaths: {}, killedTree: false, networkEnforced: false };
}
