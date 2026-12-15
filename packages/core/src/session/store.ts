import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { addCost, EMPTY_COST, tokensOf, type CostInfo } from "../cost.js";
import { HarnessError } from "../errors.js";
import { costOf, type PriceTable } from "../pricing.js";
import type { SafetyMode, SafetyModeSource } from "../permissions/safety.js";
import type { Message, Usage } from "../types.js";
import {
  SESSION_FORMAT_VERSION,
  eventsToMessages,
  parseSessionFile,
  isSessionStart,
  totalUsage,
  type SessionEvent,
  type SessionEventInput,
  type SessionStartEvent,
} from "./event-log.js";
import { migrateSessionEvents } from "./migrations.js";

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface SessionCreateOptions {
  workspace: string;
  provider: string;
  model: string;
  parentId?: string;
  id?: string;
  safetyMode?: SafetyMode;
  safetySource?: SafetyModeSource;
}

export interface SessionInfo {
  id: string;
  path: string;
  createdAt?: string;
  workspace?: string;
  provider?: string;
  model?: string;
  events: number;
  updatedAt: string;
}

export class Session {
  private readonly _events: SessionEvent[];

  constructor(
    readonly id: string,
    readonly path: string,
    events: SessionEvent[] = [],
  ) {
    this._events = [...events];
  }

  get events(): readonly SessionEvent[] {
    return this._events;
  }

  get lastSeq(): number {
    return this._events.at(-1)?.seq ?? 0;
  }

  append(input: SessionEventInput): SessionEvent {
    const event = { ...input, seq: this.lastSeq + 1, at: new Date().toISOString() } as SessionEvent;
    appendFileSync(this.path, `${JSON.stringify(event)}\n`, "utf8");
    this._events.push(event);
    return event;
  }

  messages(): Message[] {
    return eventsToMessages(this._events);
  }

  usage(): Usage {
    return totalUsage(this._events);
  }

  /**
   * Everything this session spent: its own turns plus the reports of subagents it
   * spawned (which already include their own children). Dollars stay absent unless
   * every contributing model has a price.
   */
  cost(pricing?: PriceTable): CostInfo {
    const model = this.startEvent()?.model ?? "";
    let total: CostInfo | undefined;
    for (const event of this._events) {
      if (event.type === "assistant_message" && event.usage) {
        const priced = pricing ? costOf(event.usage, event.model ?? model, pricing) : tokensOf(event.usage);
        total = addCost(total, priced);
      } else if (event.type === "subagent_report") {
        total = addCost(total, event.report.cost);
      }
    }
    return total ?? EMPTY_COST;
  }

  startEvent(): SessionStartEvent | undefined {
    return this._events.find(isSessionStart);
  }

  safetyMode(): SafetyMode | undefined {
    for (let index = this._events.length - 1; index >= 0; index -= 1) {
      const event = this._events[index]!;
      if (event.type === "safety_mode_changed") return event.to;
    }
    return this.startEvent()?.safetyMode;
  }
}

export class SessionStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  create(options: SessionCreateOptions): Session {
    mkdirSync(this.root, { recursive: true });
    const id = options.id ?? newSessionId();
    if (!ID_PATTERN.test(id)) throw new HarnessError(`invalid session id: ${id}`, "session_id");
    const path = this.pathFor(id);
    if (existsSync(path)) throw new HarnessError(`session already exists: ${id}`, "session_exists");
    mkdirSync(this.root, { recursive: true });
    const session = new Session(id, path, []);
    session.append({
      type: "session",
      v: SESSION_FORMAT_VERSION,
      id,
      workspace: options.workspace,
      provider: options.provider,
      model: options.model,
      ...(options.parentId ? { parentId: options.parentId } : {}),
      ...(options.safetyMode ? { safetyMode: options.safetyMode } : {}),
    });
    if (options.safetyMode) {
      session.append({
        type: "safety_mode_changed",
        from: null,
        to: options.safetyMode,
        source: options.safetySource ?? "default",
      });
    }
    return session;
  }

  resume(id: string): Session {
    const path = this.pathFor(id);
    if (!existsSync(path)) throw new HarnessError(`session not found: ${id}`, "session_not_found");
    const raw = readFileSync(path, "utf8");
    const parsed = parseSessionFile(raw);
    if (parsed.events.length === 0 || !isSessionStart(parsed.events[0]!)) {
      throw new HarnessError(`session log has no session header: ${id}`, "session_corrupt");
    }
    if (parsed.skippedLines > 0) {
      process.emitWarning(`session ${id}: skipped ${parsed.skippedLines} malformed log lines`);
    }

    const migration = migrateSessionEvents(parsed.events);
    if (migration.migrated && parsed.skippedLines === 0) {
      this.persistMigration(path, raw, migration.events, migration.fromVersion);
    } else if (migration.migrated && parsed.skippedLines > 0) {
      process.emitWarning(`session ${id}: migration applied in memory but not persisted because malformed lines must be preserved`);
    }
    return new Session(id, path, migration.events);
  }

  private persistMigration(path: string, original: string, events: SessionEvent[], fromVersion: number): void {
    const backupPath = `${path}.v${fromVersion}.bak`;
    const temporaryPath = `${path}.migrate-${randomBytes(4).toString("hex")}`;
    try {
      if (!existsSync(backupPath)) copyFileSync(path, backupPath);
      const migrated = events.map((event) => JSON.stringify(event)).join("\\n") + "\\n";
      writeFileSync(temporaryPath, migrated, { flag: "wx" });
      renameSync(temporaryPath, path);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch { /* no temporary file to clean */ }
      const message = error instanceof Error ? error.message : String(error);
      throw new HarnessError(`could not persist session migration: ${message}`, "session_migration_write");
    }
    // Keep the original string referenced until the atomic replacement succeeds.
    void original;
  }

  fork(id: string, upToSeq?: number): Session {
    const source = this.resume(id);
    const header = source.startEvent()!;
    const cutoff = upToSeq ?? Number.POSITIVE_INFINITY;
    const copied = source.events.filter((event) => !isSessionStart(event) && event.seq <= cutoff);
    let safetyMode = header.safetyMode;
    for (const event of copied) {
      if (event.type === "safety_mode_changed") safetyMode = event.to;
    }
    const target = this.create({
      workspace: header.workspace,
      provider: header.provider,
      model: header.model,
      parentId: id,
      ...(safetyMode ? { safetyMode, safetySource: "resume" as const } : {}),
    });
    for (const event of copied) {
      if (event.type === "safety_mode_changed") continue;
      const { seq: _seq, at: _at, ...payload } = event;
      target.append(payload as SessionEventInput);
    }
    return target;
  }

  list(): SessionInfo[] {
    if (!existsSync(this.root)) return [];
    const infos: SessionInfo[] = [];
    for (const name of readdirSync(this.root)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(this.root, name);
      try {
        const { events } = parseSessionFile(readFileSync(path, "utf8"));
        const header = events.find(isSessionStart);
        infos.push({
          id: name.slice(0, -".jsonl".length),
          path,
          events: events.length,
          updatedAt: statSync(path).mtime.toISOString(),
          ...(header
            ? {
                createdAt: header.at,
                workspace: header.workspace,
                provider: header.provider,
                model: header.model,
              }
            : {}),
        });
      } catch {
        continue;
      }
    }
    return infos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  pathFor(id: string): string {
    if (!ID_PATTERN.test(id)) throw new HarnessError(`invalid session id: ${id}`, "session_id");
    return join(this.root, `${id}.jsonl`);
  }
}

export function newSessionId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}
