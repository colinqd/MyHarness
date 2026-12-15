import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  SubagentPool,
  createDefaultRegistry,
  createSafetyPolicy,
  createSpawnSubagentTool,
  type ToolContext,
  type ToolDefinition,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

function textTurn(text: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } };
}

function toolTurn(name: string, id: string, input: Record<string, unknown>) {
  return {
    message: {
      role: "assistant" as const,
      content: [{ type: "tool_call" as const, id, name, input }],
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe("subagents", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;
  let sessionStore: SessionStore;
  let parentSession: ReturnType<SessionStore["create"]>;

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir, { safety: { mode: "permissive", source: "cli" } });
    sessionStore = new SessionStore(config.sessionDir);
    parentSession = sessionStore.create({
      workspace: config.workspace,
      provider: "mock",
      model: "mock-1",
    });
  });

  afterEach(() => workspace.cleanup());

  const makePool = (provider: MockProvider, maxConcurrent = 3) =>
    new SubagentPool({ config, provider, sessionStore, maxConcurrent, maxDepth: 3 });

  const makeParentAgent = (provider: MockProvider, tool: ToolDefinition<unknown>) => {
    const tools = createDefaultRegistry();
    tools.register(tool);
    return new Agent({
      config,
      provider,
      tools,
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: config.safety.mode }) }),
      session: parentSession,
    });
  };

  it("cold-starts the subagent from the Task and hides parent history", async () => {
    parentSession.append({ type: "user_message", text: "parent secret" });
    const childProvider = new MockProvider({ turns: [textTurn("child conclusion")] });
    const pool = makePool(childProvider);

    const result = await pool.spawn(
      { task: "child task", done_criteria: ["return a conclusion"] },
      { parentSession, parentDepth: 0 },
    );

    expect(result.failed).toBe(false);
    const child = sessionStore.resume(result.childSessionId);
    expect(child.path).not.toBe(parentSession.path);
    expect(child.messages().map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(childProvider.requests).toHaveLength(1);
    expect(childProvider.requests[0]?.messages).toHaveLength(1);
    expect(String(childProvider.requests[0]?.messages[0]?.content)).toContain("child task");
    expect(JSON.stringify(childProvider.requests[0]?.messages)).not.toContain("parent secret");
  });

  it("gives the parent only the Report and keeps its message count flat", async () => {
    const childProvider = new MockProvider({
      turns: [
        toolTurn("list", "child-list-1", { path: "." }),
        toolTurn("list", "child-list-2", { path: "." }),
        textTurn("child conclusion"),
      ],
    });
    const pool = makePool(childProvider);
    const spawnTool = createSpawnSubagentTool({ pool, parentSession, depth: 0 });
    const parentProvider = new MockProvider({
      turns: [
        toolTurn("spawn_subagent", "spawn-1", {
          task: "inspect the repo",
          done_criteria: ["return a conclusion"],
          max_steps: 6,
        }),
        textTurn("parent final"),
      ],
    });

    const agent = makeParentAgent(parentProvider, spawnTool as ToolDefinition<unknown>);
    const result = await agent.runTurn("go");

    expect(result.reason).toBe("completed");
    expect(parentSession.messages()).toHaveLength(4);
    expect(childProvider.requests).toHaveLength(3);

    const spawned = parentSession.events.filter((event) => event.type === "subagent_spawned");
    const reported = parentSession.events.filter((event) => event.type === "subagent_report");
    expect(spawned).toHaveLength(1);
    expect(reported).toHaveLength(1);
    if (reported[0]?.type === "subagent_report") {
      expect(reported[0].report.conclusion).toBe("child conclusion");
      expect(reported[0].failed).toBeUndefined();
    }

    const toolResult = parentSession.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: true });
    if (toolResult?.type === "tool_result") {
      const report = JSON.parse(toolResult.content) as { conclusion: string };
      expect(report.conclusion).toBe("child conclusion");
    }
    expect(parentSession.messages().some((message) => message.role === "tool" && message.content.includes("child-list"))).toBe(false);
  });

  it("rejects spawn without done_criteria before creating a child session", async () => {
    const pool = makePool(new MockProvider());
    const tools = createDefaultRegistry();
    tools.register(createSpawnSubagentTool({ pool, parentSession, depth: 0 }));
    const ctx: ToolContext = {
      workspace: config.workspace,
      sessionId: parentSession.id,
      overflowDir: join(config.workspace, ".harness", "overflow", "subagent"),
    };
    const result = await tools.execute("spawn_subagent", { task: "no criteria" }, ctx, "missing-criteria");
    expect(result.isError).toBe(true);
    expect(result.content).toContain("done_criteria");
    expect(sessionStore.list()).toHaveLength(1);
  });

  it("rejects a fourth-level spawn with an explicit depth error", async () => {
    const pool = makePool(new MockProvider());
    await expect(
      pool.spawn({ task: "too deep", done_criteria: ["done"] }, { parentDepth: 3 }),
    ).rejects.toMatchObject({ code: "subagent_depth" });

    const tool = createSpawnSubagentTool({ pool, parentSession, depth: 3 });
    const ctx: ToolContext = {
      workspace: config.workspace,
      sessionId: parentSession.id,
      overflowDir: join(config.workspace, ".harness", "overflow", "subagent"),
    };
    const result = await tool.execute({ task: "too deep", done_criteria: ["done"] }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("depth limit");
    expect(sessionStore.list()).toHaveLength(1);
  });

  it("queues concurrent subagents at the pool limit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const provider = {
      id: "gated",
      model: "gated",
      async complete() {
        started += 1;
        await gate;
        return {
          message: { role: "assistant" as const, content: [{ type: "text" as const, text: "done" }] },
          stopReason: "end" as const,
          provider: "gated",
          model: "gated",
        };
      },
    };
    const pool = new SubagentPool({ config, provider, sessionStore, maxConcurrent: 3, maxDepth: 3 });
    const pending = [1, 2, 3, 4].map((index) =>
      pool.spawn({ task: `task ${index}`, done_criteria: ["done"] }, { parentDepth: 0 }),
    );

    await waitFor(() => started === 3);
    expect(pool.activeCount).toBe(3);
    expect(pool.queuedCount).toBe(1);

    release();
    const results = await Promise.all(pending);
    expect(results).toHaveLength(4);
    expect(results.every((result) => !result.failed)).toBe(true);
    expect(started).toBe(4);
  });

  it("removes a queued subagent when its parent aborts before the child starts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const provider = {
      id: "gated",
      model: "gated",
      async complete() {
        started += 1;
        await gate;
        return {
          message: { role: "assistant" as const, content: [{ type: "text" as const, text: "done" }] },
          stopReason: "end" as const,
          provider: "gated",
          model: "gated",
        };
      },
    };
    const pool = new SubagentPool({ config, provider, sessionStore, maxConcurrent: 1, maxDepth: 3 });
    const first = pool.spawn({ task: "active", done_criteria: ["done"] }, { parentDepth: 0 });
    await waitFor(() => started === 1);
    const controller = new AbortController();
    const queued = pool.spawn(
      { task: "queued", done_criteria: ["done"] },
      { parentDepth: 0, signal: controller.signal },
    );
    expect(pool.queuedCount).toBe(1);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ code: "subagent_cancelled" });
    expect(pool.queuedCount).toBe(0);
    release();
    await expect(first).resolves.toMatchObject({ failed: false });
    expect(started).toBe(1);
  });

  it("turns max_steps into a failed Report for the parent", async () => {
    const childProvider = new MockProvider({
      turns: Array.from({ length: 6 }, (_, index) => toolTurn("list", `loop-${index}`, { path: "." })),
    });
    const pool = makePool(childProvider);
    const spawnTool = createSpawnSubagentTool({ pool, parentSession, depth: 0 });
    const parentProvider = new MockProvider({
      turns: [
        toolTurn("spawn_subagent", "spawn-max", {
          task: "loop forever",
          done_criteria: ["finish"],
          max_steps: 2,
        }),
        textTurn("parent handled the failure"),
      ],
    });

    const result = await makeParentAgent(parentProvider, spawnTool as ToolDefinition<unknown>).runTurn("go");
    expect(result.reason).toBe("completed");

    const toolResult = parentSession.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });
    if (toolResult?.type === "tool_result") {
      expect(toolResult.content).toContain("max_steps");
    }
    const report = parentSession.events.find((event) => event.type === "subagent_report");
    expect(report).toMatchObject({ type: "subagent_report", failed: true });
    if (report?.type === "subagent_report") {
      expect(report.report.conclusion).toContain("max_steps");
      expect(report.report.needs_parent.some((item) => item.includes("max_steps"))).toBe(true);
    }
    expect(childProvider.requests).toHaveLength(2);
  });

  it("fails the subagent when the model returns no Report text", async () => {
    const provider = new MockProvider({ turns: [{ message: { role: "assistant" as const, content: [] } }] });
    const pool = makePool(provider);
    const result = await pool.spawn(
      { task: "answer nothing", done_criteria: ["return a conclusion"] },
      { parentDepth: 0 },
    );

    expect(result.failed).toBe(true);
    expect(result.report.conclusion).toContain("no text");
    expect(result.report.conclusion).toContain("did not return a Report");
    expect(result.report.needs_parent.join(" ")).toContain("no text");
  });

  it("applies safety.mode to tools called inside the subagent", async () => {
    const offConfig = testConfig(workspace.dir, { safety: { mode: "off", source: "cli" } });
    const offProvider = new MockProvider({
      turns: [
        toolTurn("write", "off-write", { path: "subagent-off.txt", content: "ok" }),
        textTurn("wrote the file"),
      ],
    });
    const offPool = new SubagentPool({ config: offConfig, provider: offProvider, sessionStore });
    const off = await offPool.spawn({ task: "write a file", done_criteria: ["file exists"] }, { parentDepth: 0 });
    expect(off.failed).toBe(false);
    expect(existsSync(join(workspace.dir, "subagent-off.txt"))).toBe(true);
    expect(existsSync(join(workspace.dir, ".harness", "audit", "permissions.jsonl"))).toBe(true);
    const offPermission = sessionStore
      .resume(off.childSessionId)
      .events.find((event) => event.type === "permission");
    expect(offPermission).toMatchObject({ type: "permission", allowed: true, ruleId: "safety.off" });

    const strictConfig = testConfig(workspace.dir, { safety: { mode: "strict", source: "cli" } });
    const strictProvider = new MockProvider({
      turns: [
        toolTurn("write", "strict-write", { path: "subagent-strict.txt", content: "no" }),
        textTurn("blocked"),
      ],
    });
    const strictPool = new SubagentPool({ config: strictConfig, provider: strictProvider, sessionStore });
    const strict = await strictPool.spawn({ task: "write a file", done_criteria: ["file exists"] }, { parentDepth: 0 });
    expect(existsSync(join(workspace.dir, "subagent-strict.txt"))).toBe(false);
    const strictPermission = sessionStore
      .resume(strict.childSessionId)
      .events.find((event) => event.type === "permission");
    expect(strictPermission).toMatchObject({ type: "permission", allowed: false, decision: "ask" });
  });
});
