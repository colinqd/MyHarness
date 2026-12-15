import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { inspectBashCommand } from "../tools/bash-guard.js";
import { assertWritablePath, resolveWorkspacePath, toDisplayPath } from "../tools/path.js";
import { SandboxPolicyError } from "./manager.js";
import { SandboxViolationError, truncateUtf8 } from "./restricted-direct.js";
import type { SandboxBackend, SandboxCapabilities, SandboxExecRequest, SandboxExecResult } from "./types.js";

export interface WindowsJobObjectBackendOptions {
  workspace: string;
  powershellPath?: string;
  maxOutputBytes?: number;
  maxCaptureBytes?: number;
  cpuTimeSeconds?: number;
  memoryLimitMb?: number;
  processLimit?: number;
  envAllowlist?: string[];
}

const CSHARP = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HarnessJobRunner {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct BASIC_LIMIT {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  struct EXTENDED_LIMIT { public BASIC_LIMIT BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr procAttrs, IntPtr threadAttrs, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO startup, out PROCESS_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int handle);

  public static int Run(string command, string cwd, int cpuSeconds, int memoryMb, int processLimit) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) { int error = Marshal.GetLastWin32Error(); Console.Error.WriteLine("CreateJobObject failed: " + error); return error; }
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      EXTENDED_LIMIT limits = new EXTENDED_LIMIT();
      limits.BasicLimitInformation.LimitFlags = 0x00000004 | 0x00000008 | 0x00000100 | 0x00002000;
      limits.BasicLimitInformation.PerJobUserTimeLimit = (long)cpuSeconds * 10000000L;
      limits.BasicLimitInformation.ActiveProcessLimit = (uint)processLimit;
      limits.ProcessMemoryLimit = new UIntPtr((ulong)memoryMb * 1024UL * 1024UL);
      int size = Marshal.SizeOf(typeof(EXTENDED_LIMIT));
      IntPtr ptr = Marshal.AllocHGlobal(size);
      try {
        Marshal.StructureToPtr(limits, ptr, false);
        if (!SetInformationJobObject(job, 9, ptr, (uint)size)) { int error = Marshal.GetLastWin32Error(); Console.Error.WriteLine("SetInformationJobObject failed: " + error); return error; }
      } finally { Marshal.FreeHGlobal(ptr); }

      string shell = Environment.GetEnvironmentVariable("ComSpec");
      if (String.IsNullOrEmpty(shell)) shell = "cmd.exe";
      string line = "\"" + shell + "\" /d /s /c \"" + command + "\"";
      STARTUPINFO si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      si.dwFlags = 0x00000100;
      si.hStdInput = GetStdHandle(-10);
      si.hStdOutput = GetStdHandle(-11);
      si.hStdError = GetStdHandle(-12);
      if (!CreateProcess(shell, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true, 0x00000004 | 0x08000000, IntPtr.Zero, cwd, ref si, out pi)) { int error = Marshal.GetLastWin32Error(); Console.Error.WriteLine("CreateProcess failed: " + error); return error; }
      if (!AssignProcessToJobObject(job, pi.hProcess)) {
        uint error = (uint)Marshal.GetLastWin32Error();
        Console.Error.WriteLine("AssignProcessToJobObject failed: " + error);
        TerminateProcess(pi.hProcess, 125);
        return (int)error;
      }
      if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
        int error = Marshal.GetLastWin32Error();
        Console.Error.WriteLine("ResumeThread failed: " + error);
        TerminateProcess(pi.hProcess, 125);
        return error;
      }
      uint waitResult = WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
      if (waitResult != 0) return Marshal.GetLastWin32Error();
      uint exitCode;
      if (!GetExitCodeProcess(pi.hProcess, out exitCode)) return Marshal.GetLastWin32Error();
      return unchecked((int)exitCode);
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      CloseHandle(job); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE is the final child-process cleanup guard.
    }
  }
}
`;

/**
 * Windows Job Object backend. It constrains process count, process memory and job CPU time,
 * and uses KILL_ON_JOB_CLOSE. It is intentionally reported as partial: it does not isolate
 * filesystem access or network access and is not a replacement for Windows Sandbox/AppContainer.
 */
export class WindowsJobObjectBackend implements SandboxBackend {
  private static readonly availability = new Map<string, boolean>();
  private static readonly runnerAssemblies = new Map<string, string>();
  readonly name = "windows-job-object";
  readonly capabilities: SandboxCapabilities = {
    fsBoundary: "workspace-realpath",
    processTreeKill: true,
    envWhitelist: true,
    network: "none",
    enforcement: "partial",
    resourceLimits: "job-object",
  };
  private readonly workspace: string;
  private readonly powershellPath: string;
  private readonly maxOutputBytes: number;
  private readonly maxCaptureBytes: number;
  private readonly cpuTimeSeconds: number;
  private readonly memoryLimitMb: number;
  private readonly processLimit: number;
  private readonly envAllowlist: Set<string>;

  constructor(options: WindowsJobObjectBackendOptions) {
    if (process.platform !== "win32") throw new SandboxPolicyError("Windows Job Object backend is supported only on Windows");
    this.workspace = realpathSync(resolve(options.workspace));
    this.powershellPath = options.powershellPath ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    this.maxOutputBytes = options.maxOutputBytes ?? 64 * 1024;
    this.maxCaptureBytes = Math.max(this.maxOutputBytes, options.maxCaptureBytes ?? 4 * 1024 * 1024);
    this.cpuTimeSeconds = options.cpuTimeSeconds ?? 60;
    this.memoryLimitMb = options.memoryLimitMb ?? 4096;
    this.processLimit = options.processLimit ?? 64;
    if (!Number.isInteger(this.cpuTimeSeconds) || this.cpuTimeSeconds < 1 || !Number.isInteger(this.memoryLimitMb) || this.memoryLimitMb < 128 || !Number.isInteger(this.processLimit) || this.processLimit < 1) {
      throw new RangeError("invalid Windows Job Object resource limits");
    }
    if (!Number.isInteger(this.maxOutputBytes) || this.maxOutputBytes < 1 || !Number.isInteger(this.maxCaptureBytes) || this.maxCaptureBytes < this.maxOutputBytes) {
      throw new RangeError("invalid Windows Job Object output limits");
    }
    this.envAllowlist = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "LANG", "LC_ALL", ...(options.envAllowlist ?? [])].map((key) => key.toLowerCase()));
  }

  static isAvailable(path?: string): boolean {
    if (process.platform !== "win32") return false;
    const executable = path ?? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const cached = this.availability.get(executable);
    if (cached !== undefined) return cached;
    const available = existsSync(executable) && spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { windowsHide: true, stdio: "ignore", timeout: 5_000 }).status === 0;
    this.availability.set(executable, available);
    return available;
  }


  private static loadRunnerAssembly(powershellPath: string): string {
    const cached = this.runnerAssemblies.get(powershellPath);
    if (cached && existsSync(cached)) return cached;
    const directory = mkdtempSync(join(tmpdir(), "harness-job-runner-"));
    const assemblyPath = join(directory, "HarnessJobRunner.dll");
    const path64 = Buffer.from(assemblyPath, "utf8").toString("base64");
    const script = `$ErrorActionPreference = 'Stop'
$source = @'
${CSHARP}
'@
$assemblyPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${path64}'))
Add-Type -TypeDefinition $source -Language CSharp -OutputAssembly $assemblyPath
if (-not (Test-Path -LiteralPath $assemblyPath)) { throw 'Job Object runner assembly was not created' }
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const result = spawnSync(powershellPath, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    if (result.error || result.status !== 0 || !existsSync(assemblyPath)) {
      rmSync(directory, { recursive: true, force: true });
      const detail = result.error?.message ?? result.stderr?.trim() ?? result.stdout?.trim() ?? `exit code ${result.status}`;
      throw new SandboxPolicyError(`failed to compile Windows Job Object runner: ${detail}`);
    }
    this.runnerAssemblies.set(powershellPath, assemblyPath);
    process.once("exit", () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ } });
    return assemblyPath;
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (!WindowsJobObjectBackend.isAvailable(this.powershellPath)) throw new SandboxPolicyError("Windows PowerShell is unavailable; refusing host execution");
    if (request.signal?.aborted) return emptyResult(performance.now(), true);
    const requestStartedAt = performance.now();
    if (request.signal?.aborted) return emptyResult(requestStartedAt, true);
    const cwd = resolveWorkspacePath(this.workspace, request.cwd ?? ".");
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new SandboxViolationError("sandbox cwd is not a directory");
    const check = inspectBashCommand(request.command, this.workspace);
    if (!check.ok) throw new SandboxViolationError(`command rejected: ${check.reason ?? "static guard"}`);
    const env = this.buildEnv(request.env);
    const runnerAssembly = WindowsJobObjectBackend.loadRunnerAssembly(this.powershellPath);
    const startedAt = performance.now();
    if (request.signal?.aborted) return emptyResult(startedAt, true);
    const command64 = Buffer.from(request.command, "utf8").toString("base64");
    const cwd64 = Buffer.from(cwd, "utf8").toString("base64");
    const assembly64 = Buffer.from(runnerAssembly, "utf8").toString("base64");
    const script = `$ErrorActionPreference = 'Stop'
$assemblyPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${assembly64}'))
[Reflection.Assembly]::LoadFrom($assemblyPath) | Out-Null
$command = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${command64}'))
$cwd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${cwd64}'))
exit [HarnessJobRunner]::Run($command, $cwd, ${this.cpuTimeSeconds}, ${this.memoryLimitMb}, ${this.processLimit})
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const stdout = new Capture(this.maxCaptureBytes);
    const stderr = new Capture(this.maxCaptureBytes);
    const label = sanitize(request.label);
    const timeoutMs = Math.max(100, request.timeoutMs ?? 30_000);

    return new Promise<SandboxExecResult>((resolvePromise) => {
      const child = spawn(this.powershellPath, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        cwd: this.workspace, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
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
        if (error) stderr.push(Buffer.from(`Job Object supervisor error: ${error.message}`));
        const out = render(stdout, this.maxOutputBytes, this.workspace, request.overflowDir, label, "stdout");
        const err = render(stderr, this.maxOutputBytes, this.workspace, request.overflowDir, label, "stderr");
        resolvePromise({
          exitCode: code, stdout: out.text, stderr: err.text, durationMs: Math.round(performance.now() - startedAt),
          timedOut, aborted, truncated: stdout.totalBytes > this.maxOutputBytes || stderr.totalBytes > this.maxOutputBytes,
          spillPaths: { ...(out.path ? { stdout: out.path } : {}), ...(err.path ? { stderr: err.path } : {}) },
          ...(child.pid !== undefined ? { pid: child.pid } : {}), killedTree, networkEnforced: false,
        });
      };
      const kill = (): void => {
        if (child.pid === undefined) return;
        try {
          const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
          killedTree = result.status === 0;
          if (!killedTree) {
            try { child.kill(); killedTree = true; } catch { killedTree = false; }
          }
        } catch {
          try { child.kill(); killedTree = true; } catch { killedTree = false; }
        }
      };
      const timer = setTimeout(() => { timedOut = true; kill(); forceTimer = setTimeout(() => finish(null), 3_000); }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => { aborted = true; kill(); forceTimer = setTimeout(() => finish(null), 3_000); };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      stdout.attach(child.stdout);
      stderr.attach(child.stderr);
      child.on("error", (error) => finish(null, error));
      child.on("close", (code) => finish(code));
    });
  }

  private buildEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && this.envAllowlist.has(key.toLowerCase())) env[key] = value;
    env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (!this.envAllowlist.has(key.toLowerCase())) throw new SandboxViolationError(`environment key is not allowlisted: ${key}`);
      env[key] = value;
    }
    return env;
  }
}

class Capture {
  private readonly chunks: Buffer[] = [];
  totalBytes = 0;
  private size = 0;
  constructor(private readonly max: number) {}
  attach(stream: NodeJS.ReadableStream | null): void { stream?.on("data", (chunk: Buffer) => this.push(chunk)); }
  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    const room = this.max - this.size;
    if (room <= 0) return;
    const part = chunk.subarray(0, room);
    this.chunks.push(Buffer.from(part));
    this.size += part.length;
  }
  buffer(): Buffer { return Buffer.concat(this.chunks); }
}
function render(capture: Capture, max: number, workspace: string, overflowDir: string | undefined, label: string, stream: "stdout" | "stderr"): { text: string; path?: string } {
  const full = capture.buffer();
  if (capture.totalBytes <= max) return { text: full.toString("utf8") };
  let path: string | undefined;
  try {
    const dir = overflowDir ?? join(workspace, ".harness", "overflow", "sandbox");
    assertWritablePath(workspace, dir);
    mkdirSync(dir, { recursive: true });
    path = resolve(dir, `${label}.${stream}.log`);
    writeFileSync(path, full);
  } catch { path = undefined; }
  return { text: `${truncateUtf8(full, max)}\n[output truncated: ${capture.totalBytes} bytes; full capture: ${path ? toDisplayPath(workspace, path) : "unavailable"}]\n`, ...(path ? { path } : {}) };
}
function sanitize(label: string | undefined): string {
  return (label ?? `win-job-${randomBytes(4).toString("hex")}`).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80) || "win-job";
}
function emptyResult(startedAt: number, aborted: boolean): SandboxExecResult {
  return { exitCode: null, stdout: "", stderr: "", durationMs: Math.round(performance.now() - startedAt), timedOut: false, aborted, truncated: false, spillPaths: {}, killedTree: false, networkEnforced: false };
}
