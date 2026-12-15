import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AutomationDaemon,
  AutomationStore,
  DaemonLogger,
  MockProvider,
  Scheduler,
  ThreadRuntime,
  type AutomationRunner,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

const MINUTE = 60_000;
const T0 = new Date("2026-01-01T00:00:00Z");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Sleep that parks the daemon loop until wake() is called for the current wait. */
function gateSleep() {
  let resolve: (() => void) | undefined;
  return {
    sleep: () =>
      new Promise<void>((settle) => {
        resolve = settle;
      }),
    wake: () => {
      resolve?.();
      resolve = undefined;
    },
  };
}

describe("automation daemon", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;
  let store: AutomationStore;
  let runtime: ThreadRuntime;
  let clock: { at: number };

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir);
    store = new AutomationStore(join(workspace.dir, ".harness", "automations.json"));
    runtime = new ThreadRuntime({ workspaceRoot: config.workspace });
    clock = { at: T0.getTime() };
  });

  afterEach(() => workspace.cleanup());

  const makeScheduler = (runner?: AutomationRunner) =>
    new Scheduler({
      store,
      runtime,
      config,
      provider: new MockProvider(),
      now: () => new Date(clock.at),
      ...(runner ? { runner } : {}),
    });

  const makeDaemon = (scheduler: Scheduler, sleep: () => Promise<void>, extra: Record<string, unknown> = {}) =>
    new AutomationDaemon({
      scheduler,
      stateDir: join(workspace.dir, ".harness"),
      intervalMs: 1_000,
      gracefulTimeoutMs: 5_000,
      now: () => new Date(clock.at),
      sleep,
      ...extra,
    });

  it("refuses a second daemon while the first holds the lock", async () => {
    const gate = gateSleep();
    const first = makeDaemon(makeScheduler(async () => "done"), gate.sleep);
    first.start();
    try {
      const second = makeDaemon(makeScheduler(async () => "done"), gate.sleep);
      expect(() => second.start()).toThrowError(/already running: pid/);
      try {
        second.start();
      } catch (error) {
        expect(error).toMatchObject({ code: "daemon_locked" });
      }
    } finally {
      gate.wake();
      await first.stop();
    }
    expect(existsSync(join(workspace.dir, ".harness", "automations.pid"))).toBe(false);
  });

  it("takes over a stale lock whose pid is dead", async () => {
    const gate = gateSleep();
    const dir = join(workspace.dir, ".harness");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "automations.pid"),
      JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString() }),
      "utf8",
    );

    const daemon = makeDaemon(makeScheduler(async () => "done"), gate.sleep);
    const lock = daemon.start();
    try {
      expect(lock.pid).toBe(process.pid);
      const stored = JSON.parse(readFileSync(join(dir, "automations.pid"), "utf8")) as { pid: number };
      expect(stored.pid).toBe(process.pid);
    } finally {
      gate.wake();
      await daemon.stop();
    }
  });

  it("recovers interrupted automations after acquiring the daemon lock", async () => {
    const gate = gateSleep();
    const first = makeScheduler(async () => "done");
    const record = first.add({ prompt: "possibly side-effecting", spec: { kind: "interval", minutes: 30 } });
    first.list()[0]!.runningSince = new Date(T0.getTime() - 2 * 60 * MINUTE).toISOString();
    store.save(first.list());

    const restarted = makeScheduler(async () => "done");
    const daemon = makeDaemon(restarted, gate.sleep);
    daemon.start();
    try {
      expect(restarted.list()[0]).toMatchObject({ id: record.id, enabled: false, runningSince: undefined });
      expect(restarted.events().some((event) => event.type === "automation_interrupted")).toBe(true);
    } finally {
      gate.wake();
      await daemon.stop();
    }
  });

  it("fires a due automation in one tick and logs the round", async () => {
    const gate = gateSleep();
    const scheduler = makeScheduler(async () => "done");
    const record = scheduler.add({ prompt: "summarize", spec: { kind: "interval", minutes: 30 } });
    const daemon = makeDaemon(scheduler, gate.sleep);
    daemon.start();
    try {
      clock.at += 31 * MINUTE;
      const result = daemon.tickOnce();
      await scheduler.whenIdle();
      expect(result.fired).toEqual([record.id]);

      const log = readFileSync(join(workspace.dir, ".harness", "automations.log"), "utf8");
      expect(log).toContain("tick scanned=1 fired=1");
    } finally {
      gate.wake();
      await daemon.stop();
    }
  });

  it("waits for an in-flight run when stopping", async () => {
    const gate = gateSleep();
    const runGate = deferred();
    const scheduler = makeScheduler(async () => {
      await runGate.promise;
      return "done";
    });
    scheduler.add({ prompt: "long job", spec: { kind: "interval", minutes: 30 } });

    const daemon = makeDaemon(scheduler, gate.sleep);
    daemon.start();
    clock.at += 31 * MINUTE;
    daemon.tickOnce();

    let stopped = false;
    const stopping = daemon.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stopped).toBe(false);

    runGate.resolve();
    await stopping;
    expect(stopped).toBe(true);
    expect(existsSync(join(workspace.dir, ".harness", "automations.pid"))).toBe(false);
  });

  it("rotates the log at the size cap and keeps three files", () => {
    const path = join(workspace.dir, ".harness", "automations.log");
    const logger = new DaemonLogger({ path, maxBytes: 120, maxFiles: 3 });
    for (let index = 0; index < 20; index += 1) {
      logger.info(`2026-01-01T00:00:00.000Z tick scanned=1 fired=0 skipped=0 line=${index}`);
    }
    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(`${path}.2`)).toBe(true);
    expect(existsSync(`${path}.3`)).toBe(false);
  });
});
