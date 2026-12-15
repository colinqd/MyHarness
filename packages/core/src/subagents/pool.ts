import { createReportArtifactTool } from "../artifacts/tool.js";
import type { Artifact } from "../artifacts/types.js";
import { HarnessError } from "../errors.js";
import { Agent } from "../agent/agent.js";
import type { HarnessConfig } from "../config.js";
import { costOf, loadPricing, type PriceTable } from "../pricing.js";
import { PermissionEngine } from "../permissions/engine.js";
import { JsonlAuditSink } from "../permissions/audit.js";
import { createSafetyPolicy } from "../permissions/safety.js";
import { loadToolRules } from "../permissions/rules.js";
import { SessionStore, type Session } from "../session/store.js";
import { createDefaultRegistry } from "../tools/index.js";
import type { Provider } from "../types.js";
import { createSpawnSubagentTool } from "./tool.js";
import {
  SUBAGENT_SYSTEM_PROMPT,
  renderSubagentTask,
  spawnSubagentInputSchema,
  type SpawnSubagentArgs,
  type SpawnSubagentInput,
  type SubagentCost,
  type SubagentReport,
} from "./types.js";

export interface SubagentPoolOptions {
  config: HarnessConfig;
  provider: Provider;
  sessionStore?: SessionStore;
  /** Defaults to the workspace price table (.harness/pricing.json plus builtin). */
  pricing?: PriceTable;
  /** Shared sink keeps child/crew audit records in the durable root workspace. */
  auditSink?: JsonlAuditSink;
  maxConcurrent?: number;
  maxDepth?: number;
}

export interface SubagentSpawnInfo {
  subagentId: string;
  childSessionId: string;
  task: string;
  doneCriteria: string[];
  scopeOut: string[];
  maxSteps: number;
  depth: number;
}

export interface SubagentReportInfo extends SubagentSpawnInfo {
  report: SubagentReport;
  failed: boolean;
  error?: string;
}

export interface SubagentRunOptions {
  parentSession?: Session;
  parentDepth: number;
  signal?: AbortSignal;
  onSpawned?: (info: SubagentSpawnInfo) => void;
  onReport?: (info: SubagentReportInfo) => void;
}

export interface SubagentResult {
  report: SubagentReport;
  failed: boolean;
  childSessionId: string;
  error?: string;
}

interface SubagentJob {
  args: SpawnSubagentArgs;
  options: SubagentRunOptions;
  resolve: (result: SubagentResult) => void;
  reject: (error: unknown) => void;
  onAbort?: () => void;
}

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_DEPTH = 3;

export class SubagentPool {
  readonly maxDepth: number;
  private readonly config: HarnessConfig;
  private readonly provider: Provider;
  private readonly pricing: PriceTable;
  private readonly sessions: SessionStore;
  private readonly maxConcurrent: number;
  private readonly auditSink: JsonlAuditSink;
  private readonly queue: SubagentJob[] = [];
  private active = 0;

  constructor(options: SubagentPoolOptions) {
    this.config = options.config;
    this.provider = options.provider;
    this.pricing = options.pricing ?? loadPricing(options.config.workspace);
    this.sessions = options.sessionStore ?? new SessionStore(options.config.sessionDir);
    this.auditSink = options.auditSink ?? new JsonlAuditSink(options.config.workspace);
    this.maxConcurrent = normalizeLimit(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT, "concurrency");
    this.maxDepth = normalizeLimit(options.maxDepth ?? DEFAULT_MAX_DEPTH, "depth");
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  /** Depth 0 is the parent; maxDepth 3 allows child/grandchild/great-grandchild. */
  async spawn(input: SpawnSubagentInput, options: SubagentRunOptions): Promise<SubagentResult> {
    if (options.parentDepth >= this.maxDepth) {
      throw new HarnessError(
        `subagent depth limit reached: max depth ${this.maxDepth}, parent depth ${options.parentDepth}`,
        "subagent_depth",
      );
    }
    if (options.signal?.aborted) {
      throw new HarnessError("subagent cancelled before start", "subagent_cancelled");
    }
    const args = parseSpawnInput(input);
    return await new Promise<SubagentResult>((resolve, reject) => {
      const job: SubagentJob = { args, options, resolve, reject };
      if (this.active < this.maxConcurrent) {
        void this.run(job);
        return;
      }
      this.queue.push(job);
      if (options.signal) {
        job.onAbort = () => {
          const index = this.queue.indexOf(job);
          if (index < 0) return;
          this.queue.splice(index, 1);
          reject(new HarnessError("subagent cancelled while queued", "subagent_cancelled"));
        };
        options.signal.addEventListener("abort", job.onAbort, { once: true });
        if (options.signal.aborted) job.onAbort();
      }
    });
  }

  async whenIdle(): Promise<void> {
    while (this.active > 0 || this.queue.length > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  private async run(job: SubagentJob): Promise<void> {
    if (job.onAbort) job.options.signal?.removeEventListener("abort", job.onAbort);
    this.active += 1;
    try {
      if (job.options.signal?.aborted) {
        throw new HarnessError("subagent cancelled before start", "subagent_cancelled");
      }
      job.resolve(await this.execute(job.args, job.options));
    } catch (error) {
      job.reject(error);
    } finally {
      this.active -= 1;
      this.pump();
    }
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const job = this.queue.shift()!;
      void this.run(job);
    }
  }

  private async execute(args: SpawnSubagentArgs, options: SubagentRunOptions): Promise<SubagentResult> {
    const childSession = this.sessions.create({
      workspace: this.config.workspace,
      provider: this.provider.id,
      model: this.provider.model,
      ...(options.parentSession ? { parentId: options.parentSession.id } : {}),
      safetyMode: this.config.safety.mode,
      safetySource: this.config.safety.source,
    });
    const info: SubagentSpawnInfo = {
      subagentId: childSession.id,
      childSessionId: childSession.id,
      task: args.task,
      doneCriteria: args.done_criteria,
      scopeOut: args.scope_out,
      maxSteps: args.max_steps,
      depth: options.parentDepth + 1,
    };
    options.onSpawned?.(info);

    let report: SubagentReport;
    let failed = false;
    let error: string | undefined;
    const artifacts: Artifact[] = [];
    try {
      const tools = createDefaultRegistry({ maxOutputChars: this.config.toolOutputLimit });
      tools.register(createReportArtifactTool((artifact) => artifacts.push(artifact)));
      tools.register(
        createSpawnSubagentTool({
          pool: this,
          parentSession: childSession,
          depth: options.parentDepth + 1,
        }),
      );
      const permissions = new PermissionEngine({
        policy: createSafetyPolicy({ mode: this.config.safety.mode, rules: loadToolRules(this.config.workspace) }),
        onAudit: (record) => this.auditSink.append(record),
      });
      const childConfig: HarnessConfig = {
        ...this.config,
        maxSteps: args.max_steps,
        systemPrompt: SUBAGENT_SYSTEM_PROMPT,
      };
      const agent = new Agent({
        config: childConfig,
        provider: this.provider,
        tools,
        permissions,
        session: childSession,
      });
      const result = await agent.runTurn(renderSubagentTask(args), {
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (result.reason === "completed" && result.text.trim() !== "") {
        report = {
          conclusion: result.text.trim(),
          artifacts,
          needs_parent: [],
          cost: childSession.cost(this.pricing),
        };
      } else if (result.reason === "completed") {
        failed = true;
        error = "subagent produced no text; it did not return a Report";
        report = failureReport(error, args.max_steps, childSession.cost(this.pricing), artifacts);
      } else {
        failed = true;
        error = result.reason;
        report = failureReport(result.reason, args.max_steps, childSession.cost(this.pricing), artifacts);
      }
    } catch (caught) {
      failed = true;
      error = caught instanceof Error ? caught.message : String(caught);
      report = failureReport(error, args.max_steps, childSession.cost(this.pricing), artifacts);
    }

    options.onReport?.({ ...info, report, failed, ...(error ? { error } : {}) });
    return { report, failed, childSessionId: childSession.id, ...(error ? { error } : {}) };
  }
}

function parseSpawnInput(input: SpawnSubagentInput): SpawnSubagentArgs {
  const criteria = typeof input === "object" && input !== null
    ? (input as { done_criteria?: unknown }).done_criteria
    : undefined;
  if (!Array.isArray(criteria) || criteria.length === 0) {
    throw new HarnessError(
      "invalid subagent task: done_criteria must contain at least one item",
      "subagent_invalid_task",
    );
  }
  try {
    return spawnSubagentInputSchema.parse(input);
  } catch (error) {
    throw new HarnessError(`invalid subagent task: ${formatIssues(error)}`, "subagent_invalid_task");
  }
}

function failureReport(
  reason: string,
  maxSteps: number,
  cost: SubagentCost,
  artifacts: Artifact[],
): SubagentReport {
  const detail = reason === "max_steps" ? `max_steps (${maxSteps})` : reason;
  return {
    conclusion: `subagent failed: ${detail}`,
    artifacts,
    needs_parent: [detail],
    cost,
  };
}

function normalizeLimit(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 64) {
    throw new HarnessError(`invalid subagent ${label}: ${value}`, "subagent_options");
  }
  return value;
}

function formatIssues(error: unknown): string {
  if (typeof error === "object" && error !== null && "issues" in error) {
    const issues = (error as { issues: Array<{ path: PropertyKey[]; message: string }> }).issues;
    return issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}
