import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { HarnessError } from "../errors.js";
import { Scheduler } from "./scheduler.js";
import type { AutomationTickResult } from "./types.js";

export interface DaemonLock {
  pid: number;
  startedAt: string;
}

export interface DaemonLoggerOptions {
  path: string;
  maxBytes?: number;
  maxFiles?: number;
}

/** Append-only log with size-based rotation: automations.log, .1, .2 … */
export class DaemonLogger {
  readonly path: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;

  constructor(options: DaemonLoggerOptions) {
    this.path = options.path;
    this.maxBytes = options.maxBytes ?? 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 3;
  }

  info(line: string): void {
    this.write(`${line}\n`);
  }

  error(error: unknown): void {
    const detail = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
    this.write(`${new Date().toISOString()} error\n${detail}\n`);
  }

  private write(text: string): void {
    mkdirSync(dirname(this.path), { recursive: true });
    this.rotateIfNeeded(Buffer.byteLength(text, "utf8"));
    appendFileSync(this.path, text, "utf8");
  }

  private rotateIfNeeded(incoming: number): void {
    if (!existsSync(this.path)) return;
    const size = statSync(this.path).size;
    if (size + incoming <= this.maxBytes) return;
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const source = index === 1 ? this.path : `${this.path}.${index - 1}`;
      const target = `${this.path}.${index}`;
      if (existsSync(source)) renameSync(source, target);
    }
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "EPERM";
  }
}

export function readDaemonLock(path: string): DaemonLock | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<DaemonLock>;
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "string") return undefined;
    return { pid: parsed.pid, startedAt: parsed.startedAt };
  } catch {
    return undefined;
  }
}

export interface DaemonOptions {
  scheduler: Scheduler;
  stateDir: string;
  intervalMs?: number;
  gracefulTimeoutMs?: number;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  logger?: DaemonLogger;
}

export class AutomationDaemon {
  readonly pidPath: string;
  readonly logPath: string;
  private readonly scheduler: Scheduler;
  private readonly intervalMs: number;
  private readonly gracefulTimeoutMs: number;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: DaemonLogger;
  private stopping = false;
  private wake?: () => void;
  private loopDone?: Promise<void>;
  private lockHeld = false;

  constructor(options: DaemonOptions) {
    this.scheduler = options.scheduler;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.gracefulTimeoutMs = options.gracefulTimeoutMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pidPath = join(options.stateDir, "automations.pid");
    this.logPath = join(options.stateDir, "automations.log");
    this.logger = options.logger ?? new DaemonLogger({ path: this.logPath });
  }

  get running(): boolean {
    return this.lockHeld;
  }

  /** Acquire the single-instance lock and start the loop. */
  start(): DaemonLock {
    mkdirSync(dirname(this.pidPath), { recursive: true });
    const lock: DaemonLock = { pid: process.pid, startedAt: this.now().toISOString() };
    if (existsSync(this.pidPath)) {
      const existing = readDaemonLock(this.pidPath);
      if (!existing) {
        throw new HarnessError(
          "automation daemon lock is unreadable; verify no daemon is running before removing it",
          "daemon_locked",
        );
      }
      if (pidAlive(existing.pid)) {
        throw new HarnessError(
          `automation daemon already running: pid ${existing.pid} (started ${existing.startedAt})`,
          "daemon_locked",
        );
      }

      // Serialize stale-lock reclamation. A competing starter must either see
      // this recovery guard or win the primary O_EXCL creation; it cannot unlink
      // a newly-created live lock based on an earlier stale read.
      const recoveryPath = `${this.pidPath}.recover`;
      try {
        writeFileSync(recoveryPath, `${JSON.stringify(lock)}\\n`, { encoding: "utf8", flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new HarnessError("another process is recovering the automation daemon lock", "daemon_locked");
        }
        throw error;
      }
      try {
        const latest = readDaemonLock(this.pidPath);
        if (
          !latest ||
          latest.pid !== existing.pid ||
          latest.startedAt !== existing.startedAt ||
          pidAlive(latest.pid)
        ) {
          throw new HarnessError("automation daemon lock changed during stale-lock recovery", "daemon_locked");
        }
        unlinkSync(this.pidPath);
      } finally {
        try {
          unlinkSync(recoveryPath);
        } catch {
          // another recovery attempt may already have cleaned it
        }
      }
    }
    try {
      writeFileSync(this.pidPath, `${JSON.stringify(lock)}\n`, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new HarnessError("automation daemon lock was acquired by another process", "daemon_locked");
      }
      throw error;
    }
    this.lockHeld = true;
    this.stopping = false;
    this.loopDone = this.loop();
    return lock;
  }

  /** One scheduling round, logged as a single line. */
  tickOnce(): AutomationTickResult {
    const total = this.scheduler.list().length;
    const result = this.scheduler.tick(this.now());
    this.logger.info(
      `${this.now().toISOString()} tick scanned=${total} fired=${result.fired.length} ` +
        `skipped=${result.skipped.length} caughtUp=${result.caughtUp.length}`,
    );
    return result;
  }

  /** Graceful stop: wait for in-flight runs, then release the lock. */
  async stop(): Promise<void> {
    if (!this.lockHeld) return;
    this.stopping = true;
    this.wake?.();
    if (this.loopDone) {
      await Promise.race([
        this.loopDone,
        new Promise<void>((resolve) => setTimeout(resolve, this.gracefulTimeoutMs)),
      ]);
    }
    this.releaseLock();
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        this.tickOnce();
      } catch (error) {
        this.logger.error(error);
      }
      if (this.stopping) break;
      await this.waitInterval();
    }
    try {
      await Promise.race([
        this.scheduler.whenIdle(),
        new Promise<void>((resolve) => setTimeout(resolve, this.gracefulTimeoutMs)),
      ]);
    } catch (error) {
      this.logger.error(error);
    }
    this.lockHeld = false;
  }

  private waitInterval(): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.wake = finish;
      void this.sleep(this.intervalMs).then(finish);
    });
  }

  private releaseLock(): void {
    const lock = readDaemonLock(this.pidPath);
    if (lock?.pid === process.pid) {
      try {
        unlinkSync(this.pidPath);
      } catch {
        // already gone
      }
    }
    this.lockHeld = false;
  }
}
