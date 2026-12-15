import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { HarnessError } from "../errors.js";
import type { ThreadWorkspaceKind } from "./events.js";
import { captureWorkspaceSnapshot, type WorkspaceSnapshotInfo } from "./snapshot.js";
import { loadPricing } from "../pricing.js";
import { Thread, ThreadStore, newThreadId, type ThreadInfo, type ThreadMessage } from "./store.js";
import {
  askSchema,
  reportSchema,
  taskSchema,
  type Ask,
  type AskInput,
  type Report,
  type ReportInput,
  type Task,
  type TaskInput,
} from "./types.js";

export type ThreadRunner = (
  thread: Thread,
  task: Task | undefined,
  signal: AbortSignal,
) => Promise<ReportInput | string>;

export interface CreateThreadInput {
  title: string;
  task?: TaskInput;
  parentId?: string;
  workspace?: string;
  workspaceKind?: ThreadWorkspaceKind;
  model?: string;
  runner?: ThreadRunner;
  id?: string;
}

export interface ThreadRemoval {
  id: string;
  workspace: string;
  workspaceKind: ThreadWorkspaceKind;
  /** Set when the workspace could not be deleted and is still on disk. */
  leftover?: string;
}

export interface ThreadStatusView extends ThreadInfo {
  messages: ThreadMessage[];
  queued: boolean;
  pendingTimer?: string;
}

export interface ThreadRuntimeOptions {
  workspaceRoot: string;
  threadRoot?: string;
  maxConcurrent?: number;
  now?: () => Date;
  /** Git checkout new thread workspaces are branched from; detected from workspaceRoot by default. */
  repoRoot?: string | null;
}

export type AskDecision = { answer: string } | { escalate: true };

interface ThreadJob {
  threadId: string;
  runner: ThreadRunner;
}

interface ActiveRun {
  job: ThreadJob;
  controller: AbortController;
}

interface IsolatedWorkspace {
  path: string;
  kind: ThreadWorkspaceKind;
  /** Set when a worktree was wanted but the fallback directory was used instead. */
  reason?: string;
  snapshot?: WorkspaceSnapshotInfo;
}

type ChildOutcome = { ok: true; report: Report } | { ok: false; error: string; report: Report };

const DEFAULT_MAX_CONCURRENT = 3;

export class ThreadRuntime {
  readonly store: ThreadStore;
  readonly threadRoot: string;
  private readonly workspaceRoot: string;
  private readonly now: () => Date;
  private readonly repoRoot?: string;
  private maxConcurrent: number;
  private readonly queue: ThreadJob[] = [];
  private readonly active = new Map<string, ActiveRun>();

  constructor(options: ThreadRuntimeOptions) {
    this.workspaceRoot = resolve(options.workspaceRoot);
    this.threadRoot = resolve(options.threadRoot ?? join(this.workspaceRoot, ".harness", "threads"));
    this.store = new ThreadStore(this.threadRoot, { pricing: loadPricing(this.workspaceRoot) });
    this.maxConcurrent = normalizeConcurrency(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.now = options.now ?? (() => new Date());
    const detected = options.repoRoot === undefined ? detectRepoRoot(this.workspaceRoot) : options.repoRoot;
    if (detected) this.repoRoot = detected;
  }

  /** The checkout new thread workspaces branch from, when the workspace is a git repo. */
  get gitRoot(): string | undefined {
    return this.repoRoot;
  }

  get activeCount(): number {
    return this.active.size;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get maxConcurrency(): number {
    return this.maxConcurrent;
  }

  setMaxConcurrent(value: number): void {
    this.maxConcurrent = normalizeConcurrency(value);
    this.pump();
  }

  createThread(input: CreateThreadInput): Thread {
    const parent = input.parentId ? this.store.open(input.parentId) : undefined;
    if (parent?.status === "archived") {
      throw new HarnessError(`cannot spawn from archived thread: ${parent.id}`, "thread_archived");
    }
    const task = input.task !== undefined ? parseTask(input.task) : undefined;
    if (parent && !task) {
      throw new HarnessError(
        "invalid task: a child thread requires completionCriteria",
        "thread_invalid_task",
      );
    }

    const id = input.id ?? newThreadId();
    const workspace = this.prepareWorkspace(id, input, parent);
    const thread = this.store.create({
      id,
      title: input.title,
      ...(parent ? { parentId: parent.id } : {}),
      workspace: workspace.path,
      workspaceKind: workspace.kind,
      model: input.model ?? parent?.model ?? "mock-1",
    });
    if (workspace.reason) {
      thread.append({ type: "workspace_fallback", path: workspace.path, reason: workspace.reason });
    }
    if (workspace.snapshot) {
      thread.append({ type: "workspace_snapshot", ...workspace.snapshot });
    }
    if (task) thread.append({ type: "task", task });

    if (parent) {
      parent.append({ type: "child_spawned", childId: id, title: input.title });
      parent.append({ type: "waiting", reason: `waiting for child ${id}` });
    }

    if (input.runner) this.enqueue(id, input.runner);
    return this.store.open(id);
  }

  getThread(threadId: string): Thread {
    return this.store.open(threadId);
  }

  getStatus(threadId: string): ThreadStatusView {
    const thread = this.store.open(threadId);
    const info = this.store.info(thread);
    const timer = thread.pendingTimer();
    return {
      ...info,
      messages: thread.messages(),
      queued: thread.isQueued(),
      ...(timer ? { pendingTimer: timer } : {}),
    };
  }

  listThreads(): ThreadInfo[] {
    return this.store.list();
  }

  messages(threadId: string): ThreadMessage[] {
    return this.store.open(threadId).messages();
  }

  sendMessage(threadId: string, text: string, from: "parent" | "user" = "parent"): ThreadStatusView {
    const thread = this.store.open(threadId);
    this.assertNotArchived(thread);
    if (text.trim() === "") throw new HarnessError("message text is empty", "thread_message");
    thread.append({ type: "message", from, text });
    if (thread.status !== "working" && !thread.isQueued()) {
      thread.append({ type: "wake", source: "message", from });
    }
    return this.getStatus(threadId);
  }

  wait(threadId: string, reason: string, timerAt?: string): ThreadStatusView {
    const thread = this.store.open(threadId);
    this.assertNotArchived(thread);
    if (timerAt !== undefined && Number.isNaN(Date.parse(timerAt))) {
      throw new HarnessError(`invalid timer timestamp: ${timerAt}`, "thread_timer");
    }
    thread.append({ type: "waiting", reason, ...(timerAt ? { timerAt } : {}) });
    return this.getStatus(threadId);
  }

  /** Event-log-only timers: scan waiting threads and wake the due ones. */
  tick(now: Date = this.now()): ThreadStatusView[] {
    const woken: ThreadStatusView[] = [];
    for (const info of this.listThreads()) {
      if (info.status !== "waiting") continue;
      const thread = this.store.open(info.id);
      if (thread.isQueued()) continue;
      const timerAt = thread.pendingTimer();
      if (!timerAt) continue;
      if (Date.parse(timerAt) > now.getTime()) continue;
      thread.append({ type: "wake", source: "timer", detail: timerAt });
      woken.push(this.getStatus(info.id));
    }
    return woken;
  }

  cancel(threadId: string): ThreadStatusView {
    const thread = this.store.open(threadId);
    this.assertNotArchived(thread);

    const active = this.active.get(threadId);
    if (active) {
      active.controller.abort();
      this.active.delete(threadId);
      this.fail(threadId, "cancelled");
      this.pump();
      return this.getStatus(threadId);
    }

    const queued = this.queue.findIndex((job) => job.threadId === threadId);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.fail(threadId, "cancelled");
      return this.getStatus(threadId);
    }

    return this.fail(threadId, "cancelled");
  }

  complete(threadId: string, input: ReportInput | string): ThreadStatusView {
    const thread = this.store.open(threadId);
    if (thread.status === "archived" || thread.report()) return this.getStatus(threadId);
    const header = thread.startEvent()!;
    const report = withWorkspaceNote(header.workspaceKind, header.workspace, parseReport(input));
    thread.append({ type: "report", report });
    this.notifyParent(thread, { ok: true, report });
    return this.getStatus(threadId);
  }

  fail(threadId: string, error: string): ThreadStatusView {
    const thread = this.store.open(threadId);
    if (thread.status === "archived" || thread.report()) return this.getStatus(threadId);
    const message = error.trim() === "" ? "unknown error" : error;
    thread.append({ type: "failure", error: message });
    const report: Report = {
      conclusion: `child thread failed: ${message}`,
      artifacts: [],
      asks: [],
      cost: this.store.info(thread).cost,
      notes: [message],
    };
    this.notifyParent(thread, { ok: false, error: message, report });
    return this.getStatus(threadId);
  }

  /**
   * Deletes a thread record and its workspace. A worktree we created is removed
   * with `git worktree remove` (and its branch); a directory is deleted only when
   * it is ours. When git refuses, the record still goes away and the path is
   * reported as leftover so nobody assumes the tree is gone.
   */
  remove(threadId: string): ThreadRemoval {
    const thread = this.store.open(threadId);
    if (this.active.has(threadId)) {
      throw new HarnessError("cannot remove a running thread; cancel it first", "thread_running");
    }
    const queued = this.queue.findIndex((job) => job.threadId === threadId);
    if (queued >= 0) this.queue.splice(queued, 1);

    const header = thread.startEvent()!;
    const workspace = header.workspace;
    let leftover: string | undefined;

    if (header.workspaceKind === "worktree") {
      const base = this.repoRoot ?? detectRepoRoot(workspace);
      const removed = base
        ? spawnSync("git", ["worktree", "remove", "--force", workspace], this.gitOptions(base))
        : undefined;
      if (!removed || removed.status !== 0) {
        if (existsSync(workspace)) leftover = workspace;
      } else if (base) {
        spawnSync("git", ["branch", "-D", `harness/${threadId}`], this.gitOptions(base));
      }
    } else if (existsSync(workspace)) {
      if (resolve(workspace) === resolve(join(this.threadRoot, threadId, "workspace"))) {
        rmSync(workspace, { recursive: true, force: true });
      } else {
        leftover = workspace;
      }
    }

    rmSync(join(this.threadRoot, threadId), { recursive: true, force: true });
    return {
      id: threadId,
      workspace,
      workspaceKind: header.workspaceKind,
      ...(leftover ? { leftover } : {}),
    };
  }

  private gitOptions(cwd: string): { cwd: string; encoding: "utf8"; timeout: number; windowsHide: boolean } {
    return { cwd, encoding: "utf8", timeout: 15_000, windowsHide: true };
  }

  ask(threadId: string, input: AskInput): { threadId: string; askId: string } {
    const thread = this.store.open(threadId);
    this.assertNotArchived(thread);
    const ask = parseAsk(input);
    const askId = `ask-${randomBytes(3).toString("hex")}`;
    thread.append({ type: "ask", askId, ask });
    if (thread.status !== "waiting") {
      thread.append({ type: "waiting", reason: `ask: ${ask.title}` });
    }
    if (thread.parentId) {
      const parent = this.store.open(thread.parentId);
      if (parent.status !== "archived") {
        parent.append({ type: "child_ask", childId: thread.id, askId, ask });
      }
    }
    return { threadId, askId };
  }

  resolveAsk(
    threadId: string,
    askId: string,
    decision: AskDecision,
  ): { thread: ThreadStatusView; parent?: ThreadStatusView } {
    const thread = this.store.open(threadId);
    this.assertNotArchived(thread);
    const askEvent = [...thread.events].reverse().find((event) => event.type === "ask" && event.askId === askId);
    if (!askEvent || askEvent.type !== "ask") {
      throw new HarnessError(`unknown ask: ${askId}`, "thread_unknown_ask");
    }

    if ("escalate" in decision) {
      thread.append({ type: "ask_resolved", askId, decision: "escalated" });
      thread.append({ type: "wake", source: "message", from: "parent", detail: `ask escalated: ${askId}` });
      if (thread.parentId) {
        const parent = this.store.open(thread.parentId);
        if (parent.status !== "archived") {
          parent.append({ type: "ask_escalated", childId: thread.id, askId, title: askEvent.ask.title });
          parent.append({ type: "waiting", reason: `ask escalated: ${askEvent.ask.title}` });
        }
      }
      return {
        thread: this.getStatus(threadId),
        ...(thread.parentId ? { parent: this.getStatus(thread.parentId) } : {}),
      };
    }

    if (decision.answer.trim() === "") {
      throw new HarnessError("ask answer is empty", "thread_ask_answer");
    }
    thread.append({ type: "ask_resolved", askId, decision: "answered", answer: decision.answer });
    thread.append({ type: "wake", source: "message", from: "parent", detail: `ask answered: ${askId}` });
    if (thread.parentId) {
      const parent = this.store.open(thread.parentId);
      if (parent.status !== "archived") {
        parent.append({ type: "ask_answered", childId: thread.id, askId, answer: decision.answer });
      }
    }
    return {
      thread: this.getStatus(threadId),
      ...(thread.parentId ? { parent: this.getStatus(thread.parentId) } : {}),
    };
  }

  archive(threadId: string, reason?: string): ThreadStatusView {
    const thread = this.store.open(threadId);
    if (thread.status !== "archived") {
      thread.append({ type: "archived", ...(reason ? { reason } : {}) });
    }
    return this.getStatus(threadId);
  }

  taskFor(threadId: string): Task | undefined {
    return this.store.open(threadId).task();
  }

  reportFor(threadId: string): Report | undefined {
    return this.store.open(threadId).report();
  }

  async whenIdle(): Promise<void> {
    while (this.active.size > 0 || this.queue.length > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  private enqueue(threadId: string, runner: ThreadRunner): void {
    if (this.active.size >= this.maxConcurrent) {
      const thread = this.store.open(threadId);
      if (thread.status !== "waiting" || !thread.isQueued()) {
        thread.append({ type: "waiting", reason: "queued: concurrency limit" });
      }
      this.queue.push({ threadId, runner });
      return;
    }
    this.start({ threadId, runner });
  }

  private start(job: ThreadJob): void {
    const thread = this.store.open(job.threadId);
    if (thread.status === "archived") return;
    const controller = new AbortController();
    thread.append({ type: "run_started" });
    this.active.set(thread.id, { job, controller });
    void this.execute(job, controller);
  }

  private pump(): void {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const job = this.queue.shift()!;
      const thread = this.store.open(job.threadId);
      if (thread.status === "archived") continue;
      this.start(job);
    }
  }

  private async execute(job: ThreadJob, controller: AbortController): Promise<void> {
    const thread = this.store.open(job.threadId);
    try {
      const result = await job.runner(thread, thread.task(), controller.signal);
      if (controller.signal.aborted) return;
      this.recordCompletion(thread.id, () => this.complete(thread.id, result));
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.recordCompletion(thread.id, () => this.fail(thread.id, message));
    } finally {
      this.active.delete(thread.id);
      this.pump();
    }
  }

  /** A thread deleted while its run was in flight must not crash the job. */
  private recordCompletion(threadId: string, write: () => void): void {
    if (!existsSync(this.store.pathFor(threadId))) return;
    write();
  }

  private notifyParent(thread: Thread, outcome: ChildOutcome): void {
    if (!thread.parentId) return;
    const parent = this.store.open(thread.parentId);
    if (parent.status === "archived") return;
    if (outcome.ok) {
      parent.append({ type: "child_completed", childId: thread.id, report: outcome.report });
    } else {
      parent.append({
        type: "child_failed",
        childId: thread.id,
        error: outcome.error,
        report: outcome.report,
      });
    }
    parent.append({
      type: "wake",
      source: "child_completed",
      detail: outcome.ok ? thread.id : `${thread.id} (failed)`,
    });
  }

  private prepareWorkspace(id: string, input: CreateThreadInput, parent: Thread | undefined): IsolatedWorkspace {
    if (input.workspace) {
      const path = resolve(input.workspace);
      mkdirSync(path, { recursive: true });
      return { path, kind: input.workspaceKind ?? "directory" };
    }

    const path = join(this.threadRoot, id, "workspace");
    mkdirSync(dirname(path), { recursive: true });
    const sourceWorkspace = parent?.workspace ?? this.workspaceRoot;
    // A child must branch from its parent checkout, not the root checkout.
    const base = parent ? detectRepoRoot(sourceWorkspace) : this.repoRoot;
    let reason: string | undefined;

    if (base) {
      const branch = "harness/" + id;
      let worktreeCreated = false;
      try {
        const head = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: sourceWorkspace, encoding: "utf8", timeout: 15_000, windowsHide: true,
        });
        if (head.status !== 0 || !head.stdout.trim()) {
          throw new Error((head.stderr ?? "").trim() || "could not resolve source HEAD");
        }
        const result = spawnSync("git", ["worktree", "add", "-b", branch, path, head.stdout.trim()], {
          cwd: base, encoding: "utf8", timeout: 30_000, windowsHide: true,
        });
        if (result.status !== 0 || !existsSync(path)) {
          reason = "git worktree add failed (exit " + (result.status ?? "?") + "): " + ((result.stderr ?? "").trim() || "no stderr");
        } else {
          worktreeCreated = true;
          try {
            const snapshot = captureWorkspaceSnapshot(sourceWorkspace, path);
            return { path, kind: "worktree", snapshot };
          } catch (error) {
            reason = "workspace snapshot failed: " + (error instanceof Error ? error.message : String(error));
          }
        }
      } catch (error) {
        reason = "workspace snapshot setup failed: " + (error instanceof Error ? error.message : String(error));
      }

      if (worktreeCreated) {
        const removed = spawnSync("git", ["worktree", "remove", "--force", path], {
          cwd: base, encoding: "utf8", timeout: 15_000, windowsHide: true,
        });
        if (removed.error || removed.status !== 0) {
          throw new HarnessError(
            `workspace snapshot failed and its temporary worktree could not be removed: ${(removed.stderr ?? "").trim() || removed.error?.message || "unknown git error"}`,
            "workspace_snapshot_cleanup",
          );
        }
        const deleted = spawnSync("git", ["branch", "-D", branch], {
          cwd: base, encoding: "utf8", timeout: 15_000, windowsHide: true,
        });
        if (deleted.error || deleted.status !== 0) {
          throw new HarnessError(
            `workspace snapshot failed and its temporary branch could not be removed: ${(deleted.stderr ?? "").trim() || deleted.error?.message || "unknown git error"}`,
            "workspace_snapshot_cleanup",
          );
        }
      }
    } else {
      reason = parent
        ? "parent workspace is not a git checkout; using an independent empty directory"
        : "当前目录不是 git 仓库，线程工作区为空";
    }

    mkdirSync(path, { recursive: true });
    return { path, kind: "directory", ...(reason ? { reason } : {}) };
  }

  private assertNotArchived(thread: Thread): void {
    if (thread.status === "archived") {
      throw new HarnessError(`thread is archived: ${thread.id}`, "thread_archived");
    }
  }
}

function normalizeConcurrency(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 64) {
    throw new HarnessError(`invalid thread concurrency: ${value}`, "thread_concurrency");
  }
  return value;
}

function parseTask(input: TaskInput): Task {
  const criteria = typeof input === "object" && input !== null
    ? (input as { completionCriteria?: unknown }).completionCriteria
    : undefined;
  if (!Array.isArray(criteria) || criteria.length === 0) {
    throw new HarnessError(
      "invalid task: completionCriteria must contain at least one item",
      "thread_invalid_task",
    );
  }
  try {
    return taskSchema.parse(input);
  } catch (error) {
    throw new HarnessError(`invalid task: ${formatIssues(error)}`, "thread_invalid_task");
  }
}

function parseReport(input: ReportInput | string): Report {
  const value = typeof input === "string" ? { conclusion: input.trim() || "(no conclusion)" } : input;
  try {
    return reportSchema.parse(value);
  } catch (error) {
    throw new HarnessError(`invalid report: ${formatIssues(error)}`, "thread_invalid_report");
  }
}

function parseAsk(input: AskInput): Ask {
  try {
    return askSchema.parse(input);
  } catch (error) {
    throw new HarnessError(`invalid ask: ${formatIssues(error)}`, "thread_invalid_ask");
  }
}

function formatIssues(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

function withWorkspaceNote(kind: ThreadWorkspaceKind, workspace: string, report: Report): Report {
  if (kind !== "directory") return report;
  const note = `workspace fallback: git worktree unavailable; using independent directory ${workspace}`;
  if (report.notes.includes(note)) return report;
  return { ...report, notes: [...report.notes, note] };
}

/** `git rev-parse --show-toplevel` for a directory, or undefined when it is not a checkout. */
export function detectRepoRoot(directory: string): string | undefined {
  if (!existsSync(directory)) return undefined;
  try {
    const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: directory,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    if (result.status !== 0) return undefined;
    const root = result.stdout.trim();
    return root === "" ? undefined : resolve(root);
  } catch {
    return undefined;
  }
}
