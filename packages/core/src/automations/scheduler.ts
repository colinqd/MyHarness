import { randomBytes } from "node:crypto";
import { Agent } from "../agent/agent.js";
import type { HarnessConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { PermissionEngine } from "../permissions/engine.js";
import { JsonlAuditSink } from "../permissions/audit.js";
import { createSafetyPolicy } from "../permissions/safety.js";
import { loadToolRules } from "../permissions/rules.js";
import { costOf, loadPricing, type PriceTable } from "../pricing.js";
import { SessionStore } from "../session/store.js";
import { ThreadRuntime, type ThreadRunner } from "../thread/runtime.js";
import type { Thread } from "../thread/store.js";
import { createDefaultRegistry } from "../tools/index.js";
import type { Provider } from "../types.js";
import { nextRunAt, dueSlots } from "./schedule.js";
import { AutomationStore } from "./store.js";
import type { CostInfo } from "../cost.js";
import type { AutomationEvent, AutomationRecord, AutomationSpec, AutomationTickResult } from "./types.js";

export type AutomationRunner = (prompt: string, thread: Thread) => Promise<string>;

export interface SchedulerOptions {
  store: AutomationStore;
  runtime: ThreadRuntime;
  config: HarnessConfig;
  /** Required for runs; management-only callers (list/add/remove) may omit it. */
  provider?: Provider;
  runner?: AutomationRunner;
  now?: () => Date;
}

const AUTOMATION_SYSTEM_PROMPT = [
  "You are a scheduled automation in the harness.",
  "Run the prompt, keep the workspace consistent, and answer with one conclusion.",
].join("\n");

export class Scheduler {
  readonly store: AutomationStore;
  private readonly runtime: ThreadRuntime;
  private readonly config: HarnessConfig;
  private readonly provider?: Provider;
  private readonly runner?: AutomationRunner;
  private readonly now: () => Date;
  private readonly sessions: SessionStore;
  private readonly pricing: PriceTable;
  private readonly records: AutomationRecord[];
  private readonly pending = new Map<string, Promise<void>>();

  constructor(options: SchedulerOptions) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.config = options.config;
    this.provider = options.provider;
    this.runner = options.runner;
    this.now = options.now ?? (() => new Date());
    this.sessions = new SessionStore(options.config.sessionDir);
    this.pricing = loadPricing(options.config.workspace);
    this.records = this.store.load();
  }

  list(): AutomationRecord[] {
    return [...this.records];
  }

  add(input: { prompt: string; spec: AutomationSpec; enabled?: boolean }): AutomationRecord {
    const prompt = input.prompt.trim();
    if (prompt === "") {
      throw new HarnessError("automation prompt must not be empty", "automation_spec");
    }
    const record: AutomationRecord = {
      id: `auto-${randomBytes(4).toString("hex")}`,
      prompt,
      spec: input.spec,
      enabled: input.enabled ?? true,
      nextRunAt: nextRunAt(input.spec, this.now()).toISOString(),
    };
    this.records.push(record);
    this.store.save(this.records);
    return record;
  }

  remove(id: string): boolean {
    const index = this.records.findIndex((record) => record.id === id);
    if (index < 0) return false;
    this.records.splice(index, 1);
    this.store.save(this.records);
    return true;
  }

  setEnabled(id: string, enabled: boolean): AutomationRecord {
    const record = this.find(id);
    record.enabled = enabled;
    this.store.save(this.records);
    return record;
  }

  /** Fire every automation whose nextRunAt is due. Runs are dispatched, not awaited. */
  tick(at: Date = this.now()): AutomationTickResult {
    const result: AutomationTickResult = { fired: [], skipped: [], caughtUp: [] };
    let changed = false;
    for (const record of this.records) {
      if (!record.enabled) continue;
      if (Date.parse(record.nextRunAt) > at.getTime()) continue;

      if (record.runningSince) {
        const reason = `previous run still running since ${record.runningSince}`;
        this.emit({ type: "automation_skipped", id: record.id, at: at.toISOString(), reason });
        record.nextRunAt = nextRunAt(record.spec, at).toISOString();
        result.skipped.push(record.id);
        changed = true;
        continue;
      }

      const missed = dueSlots(record.spec, new Date(record.nextRunAt), at);
      if (missed > 1) {
        this.emit({ type: "automation_caught_up", id: record.id, at: at.toISOString(), missed });
        result.caughtUp.push(record.id);
      }

      record.lastRunAt = at.toISOString();
      record.nextRunAt = nextRunAt(record.spec, at).toISOString();
      record.runningSince = at.toISOString();
      this.emit({
        type: "automation_fired",
        id: record.id,
        at: at.toISOString(),
        nextRunAt: record.nextRunAt,
      });
      result.fired.push(record.id);
      changed = true;
      this.dispatch(record);
    }
    if (changed) this.store.save(this.records);
    return result;
  }

  /**
   * Recover interrupted runs only after the daemon has acquired its single-instance
   * lock. A stale run is disabled rather than replayed automatically: the original
   * task may have completed an external side effect before the process crashed.
   */
  recoverInterruptedRuns(maxAgeMs = 60 * 60_000): string[] {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
      throw new HarnessError("stale run age must be a non-negative finite number", "automation_recovery");
    }
    const at = this.now();
    const recovered: string[] = [];
    for (const record of this.records) {
      if (!record.runningSince) continue;
      const startedAt = record.runningSince;
      const startedMs = Date.parse(startedAt);
      if (Number.isFinite(startedMs) && at.getTime() - startedMs <= maxAgeMs) continue;
      record.runningSince = undefined;
      record.enabled = false;
      this.emit({
        type: "automation_interrupted",
        id: record.id,
        at: at.toISOString(),
        startedAt,
        reason: "previous daemon stopped before recording completion; disabled to avoid replaying possible side effects",
      });
      recovered.push(record.id);
    }
    if (recovered.length > 0) this.store.save(this.records);
    return recovered;
  }

  events(): AutomationEvent[] {
    return this.store.readEvents();
  }

  async whenIdle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending.values()]);
    }
  }

  private dispatch(record: AutomationRecord): void {
    const job = (async () => {
      try {
        await this.runOnce(record);
      } catch {
        // the thread records its own failure; automation state still clears below
      } finally {
        const current = this.records.find((item) => item.id === record.id);
        if (current) {
          current.runningSince = undefined;
          this.store.save(this.records);
        }
        this.pending.delete(record.id);
      }
    })();
    this.pending.set(record.id, job);
  }

  private async runOnce(record: AutomationRecord): Promise<void> {
    let threadId: string | undefined;
    let cost: CostInfo | undefined;
    await new Promise<void>((resolve, reject) => {
      const runner: ThreadRunner = async (thread, _task, signal) => {
        threadId = thread.id;
        try {
          const outcome = await this.runPrompt(record.prompt, thread, signal);
          cost = outcome.cost;
          resolve();
          return {
            conclusion: outcome.text.trim() === "" ? "(automation produced no text)" : outcome.text,
            artifacts: [],
            asks: [],
            ...(outcome.cost ? { cost: outcome.cost } : {}),
            notes: [],
          };
        } catch (error) {
          reject(error);
          throw error;
        }
      };
      this.runtime.createThread({
        title: `automation ${record.id}`.slice(0, 80),
        task: { goal: record.prompt, completionCriteria: ["return one conclusion"] },
        ...(this.provider ? { model: this.provider.model } : {}),
        runner,
      });
    });
    const current = this.records.find((item) => item.id === record.id);
    if (!current) return;
    if (threadId) current.lastRunThreadId = threadId;
    const reported = cost ?? (threadId ? this.runtime.store.open(threadId).cost(this.pricing) : undefined);
    if (reported) current.lastRunCost = reported;
    this.store.save(this.records);
  }

  private async runPrompt(
    prompt: string,
    thread: Thread,
    signal: AbortSignal,
  ): Promise<{ text: string; cost?: CostInfo }> {
    if (this.runner) return { text: await this.runner(prompt, thread) };
    const provider = this.provider;
    if (!provider) throw new HarnessError("scheduler has no provider for runs", "scheduler_no_provider");
    const config: HarnessConfig = {
      ...this.config,
      workspace: thread.workspace,
      systemPrompt: AUTOMATION_SYSTEM_PROMPT,
    };
    const session = this.sessions.create({
      workspace: thread.workspace,
      provider: provider.id,
      model: provider.model,
      safetyMode: this.config.safety.mode,
      safetySource: this.config.safety.source,
    });
    const auditSink = new JsonlAuditSink(this.config.workspace);
    const agent = new Agent({
      config,
      provider,
      tools: createDefaultRegistry({ maxOutputChars: this.config.toolOutputLimit }),
      permissions: new PermissionEngine({
        policy: createSafetyPolicy({ mode: config.safety.mode, rules: loadToolRules(config.workspace) }),
        onAudit: (record) => auditSink.append(record),
      }),
      session,
    });
    const result = await agent.runTurn(prompt, { signal });
    return { text: result.text, cost: costOf(result.usage, provider.model, this.pricing) };
  }

  private find(id: string): AutomationRecord {
    const record = this.records.find((item) => item.id === id);
    if (!record) throw new HarnessError(`unknown automation: ${id}`, "automation_unknown");
    return record;
  }

  private emit(event: AutomationEvent): void {
    this.store.appendEvent(event);
  }
}
