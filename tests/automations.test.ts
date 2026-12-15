import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AutomationStore,
  MockProvider,
  Scheduler,
  ThreadRuntime,
  type AutomationRunner,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

const MINUTE = 60_000;
const T0 = new Date("2026-01-01T00:00:00Z");

describe("automation scheduler", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;
  let store: AutomationStore;
  let runtime: ThreadRuntime;

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir);
    store = new AutomationStore(join(workspace.dir, ".harness", "automations.json"));
    runtime = new ThreadRuntime({ workspaceRoot: config.workspace });
  });

  afterEach(() => workspace.cleanup());

  const makeScheduler = (runner?: AutomationRunner) =>
    new Scheduler({
      store,
      runtime,
      config,
      provider: new MockProvider(),
      now: () => T0,
      ...(runner ? { runner } : {}),
    });

  it("fires a due automation exactly once", async () => {
    const scheduler = makeScheduler(async () => "done");
    const record = scheduler.add({ prompt: "summarize the repo", spec: { kind: "interval", minutes: 30 } });
    const due = new Date(T0.getTime() + 30 * MINUTE);

    const first = scheduler.tick(due);
    await scheduler.whenIdle();
    expect(first.fired).toEqual([record.id]);
    expect(scheduler.events().filter((event) => event.type === "automation_fired")).toHaveLength(1);

    const second = scheduler.tick(due);
    await scheduler.whenIdle();
    expect(second.fired).toEqual([]);
    expect(scheduler.events().filter((event) => event.type === "automation_fired")).toHaveLength(1);
    expect(runtime.listThreads()).toHaveLength(1);
  });

  it("does not fire before the next run is due", async () => {
    const scheduler = makeScheduler(async () => "done");
    scheduler.add({ prompt: "summarize the repo", spec: { kind: "interval", minutes: 30 } });

    const result = scheduler.tick(new Date(T0.getTime() + 10 * MINUTE));
    await scheduler.whenIdle();

    expect(result.fired).toEqual([]);
    expect(scheduler.events()).toHaveLength(0);
    expect(runtime.listThreads()).toHaveLength(0);
  });

  it("does not fire a paused automation", async () => {
    const scheduler = makeScheduler(async () => "done");
    const record = scheduler.add({ prompt: "summarize the repo", spec: { kind: "interval", minutes: 30 } });
    scheduler.setEnabled(record.id, false);

    const result = scheduler.tick(new Date(Date.parse(record.nextRunAt)));
    await scheduler.whenIdle();

    expect(result.fired).toEqual([]);
    expect(scheduler.events()).toHaveLength(0);
  });

  it("catches up once after missing three trigger points", async () => {
    const scheduler = makeScheduler(async () => "done");
    const record = scheduler.add({ prompt: "summarize the repo", spec: { kind: "interval", minutes: 30 } });
    const stored = scheduler.list()[0]!;
    stored.nextRunAt = new Date(T0.getTime() - 60 * MINUTE).toISOString();
    stored.lastRunAt = new Date(T0.getTime() - 90 * MINUTE).toISOString();

    const result = scheduler.tick(T0);
    await scheduler.whenIdle();

    expect(result.fired).toEqual([record.id]);
    expect(result.caughtUp).toEqual([record.id]);
    const caught = scheduler.events().find((event) => event.type === "automation_caught_up");
    expect(caught).toMatchObject({ type: "automation_caught_up", missed: 3 });
    expect(runtime.listThreads()).toHaveLength(1);
    expect(Date.parse(scheduler.list()[0]!.nextRunAt)).toBeGreaterThan(T0.getTime());
  });

  it("skips a trigger while the previous run is still running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scheduler = makeScheduler(async () => {
      await gate;
      return "done";
    });
    const record = scheduler.add({ prompt: "long job", spec: { kind: "interval", minutes: 30 } });

    const first = scheduler.tick(new Date(T0.getTime() + 30 * MINUTE));
    expect(first.fired).toEqual([record.id]);

    const second = scheduler.tick(new Date(T0.getTime() + 60 * MINUTE));
    expect(second.skipped).toEqual([record.id]);
    const skipped = scheduler.events().find((event) => event.type === "automation_skipped");
    expect(skipped?.type === "automation_skipped" ? skipped.reason : "").toContain("still running");

    release();
    await scheduler.whenIdle();
    expect(scheduler.list()[0]!.runningSince).toBeUndefined();
  });

  it("disables an interrupted run after the recovery lease expires instead of replaying it", () => {
    const first = makeScheduler(async () => "done");
    const record = first.add({ prompt: "may have external side effects", spec: { kind: "interval", minutes: 30 } });
    const stored = first.list()[0]!;
    stored.runningSince = new Date(T0.getTime() - 2 * 60 * MINUTE).toISOString();
    store.save(first.list());

    const restarted = makeScheduler(async () => "done");
    expect(restarted.recoverInterruptedRuns()).toEqual([record.id]);
    expect(restarted.list()[0]).toMatchObject({ enabled: false, runningSince: undefined });
    expect(restarted.events().find((event) => event.type === "automation_interrupted")).toMatchObject({
      type: "automation_interrupted",
      id: record.id,
      startedAt: stored.runningSince,
    });
  });

  it("persists permission audit records for scheduled agent runs", async () => {
    const provider = new MockProvider({
      turns: [
        { message: { role: "assistant", content: [{ type: "tool_call", id: "automation-list", name: "list", input: { path: "." } }] } },
        { message: { role: "assistant", content: [{ type: "text", text: "scheduled run complete" }] } },
      ],
    });
    const scheduler = new Scheduler({
      store,
      runtime,
      config,
      provider,
      now: () => T0,
    });
    scheduler.add({ prompt: "inspect workspace", spec: { kind: "interval", minutes: 1 } });
    scheduler.tick(new Date(T0.getTime() + MINUTE));
    await scheduler.whenIdle();

    const auditPath = join(workspace.dir, ".harness", "audit", "permissions.jsonl");
    expect(existsSync(auditPath)).toBe(true);
    const records = readFileSync(auditPath, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
    expect(records).toContainEqual(expect.objectContaining({ callId: "automation-list", tool: "list", allowed: true }));
  });

  it("restores nextRunAt from disk after a restart", async () => {
    const first = makeScheduler(async () => "done");
    const record = first.add({ prompt: "summarize the repo", spec: { kind: "interval", minutes: 30 } });

    const restarted = makeScheduler(async () => "done");
    const restored = restarted.list()[0]!;
    expect(restored.id).toBe(record.id);
    expect(restored.nextRunAt).toBe(record.nextRunAt);

    const result = restarted.tick(new Date(T0.getTime() + 10 * MINUTE));
    await restarted.whenIdle();
    expect(result.fired).toEqual([]);
  });
});
