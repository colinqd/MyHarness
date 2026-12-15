import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CrewRuntime,
  MockProvider,
  SessionStore,
  ThreadRuntime,
  createDefaultRegistry,
  createSpawnCrewThreadTool,
  type CrewTaskInput,
  type ToolContext,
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

const task: CrewTaskInput = {
  goal: "统一报告结构",
  done_criteria: ["tests/crew-runtime.test.ts 全绿"],
  scope_out: ["不改 CLI"],
  context_files: ["packages/core/src/crew/types.ts"],
};

const ask = {
  title: "选哪个 store",
  context: "两个方案都能满足验收，代价不同。",
  options: [
    { label: "SQLite", does: "单文件、无并发写" },
    { label: "JSONL", does: "零依赖、查询弱" },
  ],
  recommended: 0,
};

describe("crew runtime", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;
  let sessionStore: SessionStore;
  let runtime: ThreadRuntime;
  let parentSession: ReturnType<SessionStore["create"]>;

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir, { safety: { mode: "permissive", source: "cli" } });
    sessionStore = new SessionStore(config.sessionDir);
    runtime = new ThreadRuntime({ workspaceRoot: config.workspace });
    parentSession = sessionStore.create({
      workspace: config.workspace,
      provider: "mock",
      model: "mock-1",
    });
  });

  afterEach(() => workspace.cleanup());

  const makeCrew = (provider: MockProvider) => new CrewRuntime({ runtime, config, provider });

  it("rejects a task without done_criteria before creating a thread", async () => {
    const crew = makeCrew(new MockProvider());
    await expect(crew.spawn({ task: { goal: "做点什么" } as never, parentSession })).rejects.toMatchObject({
      code: "crew_task_missing_criteria",
    });
    expect(runtime.listThreads()).toHaveLength(0);

    const tools = createDefaultRegistry();
    tools.register(createSpawnCrewThreadTool({ crew, parentSession }));
    const ctx: ToolContext = {
      workspace: config.workspace,
      sessionId: parentSession.id,
      overflowDir: join(config.workspace, ".harness", "overflow", "crew"),
    };
    const result = await tools.execute("spawn_crew_thread", { goal: "做点什么" }, ctx, "crew-missing");
    expect(result.isError).toBe(true);
    expect(result.content).toContain("done_criteria");
    expect(runtime.listThreads()).toHaveLength(0);
  });

  it("returns only the Report to the parent and logs two events", async () => {
    const crew = makeCrew(new MockProvider({ turns: [textTurn("crew conclusion")] }));
    const result = await crew.spawn({ task, parentSession });

    expect(result.failed).toBe(false);
    expect(result.report.conclusion).toBe("crew conclusion");
    expect(result.report.needs_parent).toEqual([]);

    const spawned = parentSession.events.filter((event) => event.type === "crew_spawned");
    const reports = parentSession.events.filter((event) => event.type === "crew_report");
    expect(spawned).toHaveLength(1);
    expect(reports).toHaveLength(1);
    if (reports[0]?.type === "crew_report") {
      expect(reports[0].report.conclusion).toBe("crew conclusion");
      expect(reports[0].failed).toBeUndefined();
    }

    expect(parentSession.messages()).toHaveLength(0);
    expect(runtime.listThreads()).toHaveLength(1);
    expect(runtime.getStatus(result.threadId).status).toBe("idle");
    expect(sessionStore.list()).toHaveLength(2);
  });

  it("persists permission audit records for crew agent runs", async () => {
    const provider = new MockProvider({
      turns: [toolTurn("list", "crew-list", { path: "." }), textTurn("crew done")],
    });
    const result = await makeCrew(provider).spawn({ task, parentSession });
    expect(result.failed).toBe(false);

    const auditPath = join(workspace.dir, ".harness", "audit", "permissions.jsonl");
    const records = readFileSync(auditPath, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
    expect(records).toContainEqual(expect.objectContaining({ callId: "crew-list", tool: "list", allowed: true }));
  });

  it("refuses a nested crew spawn inside a crew thread", async () => {
    const provider = new MockProvider({
      turns: [
        toolTurn("spawn_crew_thread", "nested-1", task as unknown as Record<string, unknown>),
        textTurn("crew done"),
      ],
    });
    const crew = makeCrew(provider);
    const result = await crew.spawn({ task, parentSession });

    expect(result.report.conclusion).toBe("crew done");
    expect(runtime.listThreads()).toHaveLength(1);

    const crewSession = sessionStore
      .list()
      .map((info) => sessionStore.resume(info.id))
      .find((session) => session.id !== parentSession.id)!;
    const toolResult = crewSession.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });
    if (toolResult?.type === "tool_result") {
      expect(toolResult.content).toContain("depth limit");
    }
  });

  it("still lets a crew thread spawn a subagent", async () => {
    const provider = new MockProvider({
      turns: [
        toolTurn("spawn_subagent", "sub-1", {
          task: "inspect the repo",
          done_criteria: ["return a conclusion"],
        }),
        textTurn("sub conclusion"),
        textTurn("crew done"),
      ],
    });
    const crew = makeCrew(provider);
    const result = await crew.spawn({ task, parentSession });

    expect(result.report.conclusion).toBe("crew done");
    const crewSession = sessionStore
      .list()
      .map((info) => sessionStore.resume(info.id))
      .find((session) => session.id !== parentSession.id)!;
    const toolResult = crewSession.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: true });
    if (toolResult?.type === "tool_result") {
      expect(toolResult.content).toContain("sub conclusion");
    }
    expect(sessionStore.list()).toHaveLength(3);
  });

  it("records an ask answered by the parent as a decision event", async () => {
    const crew = makeCrew(
      new MockProvider({
        turns: [toolTurn("raise_ask", "ask-1", ask), textTurn("crew conclusion")],
      }),
    );
    const result = await crew.spawn({ task, parentSession });

    expect(result.report.asks).toHaveLength(1);
    expect(crew.pendingAsks(result.threadId)).toHaveLength(1);

    crew.answerAsk(result.threadId, {
      askTitle: ask.title,
      decision: "SQLite",
      by: "parent",
      rationale: "单文件更容易备份",
    });

    const decision = parentSession.events.find((event) => event.type === "crew_decision");
    expect(decision).toMatchObject({
      type: "crew_decision",
      askTitle: ask.title,
      decision: "SQLite",
      by: "parent",
      rationale: "单文件更容易备份",
    });
    expect(crew.pendingAsks(result.threadId)).toHaveLength(0);
    expect(() => crew.assertAsksSettled(result.threadId)).not.toThrow();
  });

  it("requires an explicit rejected event instead of dropping an ask", async () => {
    const crew = makeCrew(
      new MockProvider({
        turns: [toolTurn("raise_ask", "ask-2", ask), textTurn("crew conclusion")],
      }),
    );
    const result = await crew.spawn({ task, parentSession });

    expect(() => crew.assertAsksSettled(result.threadId)).toThrowError(/unresolved asks/);
    await expect(async () => crew.assertAsksSettled(result.threadId)).rejects.toMatchObject({
      code: "crew_ask_unresolved",
    });

    crew.rejectAsk(result.threadId, {
      askTitle: ask.title,
      reason: "本阶段不引入 store",
      by: "parent",
    });

    expect(parentSession.events.some((event) => event.type === "crew_ask_rejected")).toBe(true);
    expect(crew.pendingAsks(result.threadId)).toHaveLength(0);
    expect(() => crew.assertAsksSettled(result.threadId)).not.toThrow();
  });

  it("escalates an ask to the upper layer with an explicit event", async () => {
    const crew = makeCrew(
      new MockProvider({
        turns: [toolTurn("raise_ask", "ask-3", ask), textTurn("crew conclusion")],
      }),
    );
    const result = await crew.spawn({ task, parentSession });

    crew.escalateAsk(result.threadId, {
      askTitle: ask.title,
      reason: "需要 product owner 拍板",
      by: "parent",
    });

    expect(parentSession.events.some((event) => event.type === "crew_ask_escalated")).toBe(true);
    expect(crew.pendingAsks(result.threadId)).toHaveLength(0);
    expect(() => crew.assertAsksSettled(result.threadId)).not.toThrow();
  });

  it("keeps an unresolved ask unresolved after a restart", async () => {
    const crew = makeCrew(
      new MockProvider({
        turns: [toolTurn("raise_ask", "ask-r1", ask), textTurn("crew conclusion")],
      }),
    );
    const result = await crew.spawn({ task, parentSession });

    const restarted = makeCrew(new MockProvider());
    const state = restarted.recover(parentSession);
    expect(state).toMatchObject({ threads: 1, pendingAsks: 1 });
    expect(restarted.pendingAsks(result.threadId)).toHaveLength(1);
    await expect(async () => restarted.assertAsksSettled(result.threadId)).rejects.toMatchObject({
      code: "crew_ask_unresolved",
    });

    restarted.answerAsk(result.threadId, {
      askTitle: ask.title,
      decision: "SQLite",
      by: "parent",
    });
    expect(() => restarted.assertAsksSettled(result.threadId)).not.toThrow();
    expect(parentSession.events.filter((event) => event.type === "crew_decision")).toHaveLength(1);
  });

  it("does not re-ask for an ask decided before the restart", async () => {
    const crew = makeCrew(
      new MockProvider({
        turns: [toolTurn("raise_ask", "ask-r2", ask), textTurn("crew conclusion")],
      }),
    );
    const result = await crew.spawn({ task, parentSession });
    crew.answerAsk(result.threadId, { askTitle: ask.title, decision: "JSONL", by: "parent" });

    const restarted = makeCrew(new MockProvider());
    const state = restarted.recover(parentSession);
    expect(state.pendingAsks).toBe(0);
    expect(restarted.pendingAsks(result.threadId)).toHaveLength(0);
    expect(() => restarted.assertAsksSettled(result.threadId)).not.toThrow();
    expect(restarted.reportFor(result.threadId)?.conclusion).toBe("crew conclusion");
  });

  it("restores the original owner after a restart", async () => {
    const crew = makeCrew(new MockProvider({ turns: [textTurn("crew conclusion")] }));
    const result = await crew.spawn({ task, parentSession });

    const restarted = makeCrew(new MockProvider());
    restarted.recover(parentSession);
    expect(restarted.ownerFor(result.threadId)).toBe(`crew:${result.threadId}`);
    await expect(async () => restarted.claimOwner(result.threadId, "crew-b")).rejects.toMatchObject({
      code: "crew_owner_conflict",
    });
  });

  it("restores a transferred owner after a restart", async () => {
    const crew = makeCrew(new MockProvider({ turns: [textTurn("crew conclusion")] }));
    const result = await crew.spawn({ task, parentSession });
    crew.transferOwner(result.threadId, `crew:${result.threadId}`, "crew-c");

    const changed = parentSession.events.filter((event) => event.type === "crew_owner_changed");
    expect(changed).toHaveLength(1);

    const restarted = makeCrew(new MockProvider());
    restarted.recover(parentSession);
    expect(restarted.ownerFor(result.threadId)).toBe("crew-c");
    await expect(async () => restarted.claimOwner(result.threadId, "crew-b")).rejects.toMatchObject({
      code: "crew_owner_conflict",
    });
    expect(restarted.claimOwner(result.threadId, "crew-c").owner).toBe("crew-c");
  });

  it("rejects a second writer on the same crew thread", async () => {
    const crew = makeCrew(new MockProvider({ turns: [textTurn("crew conclusion")] }));
    const result = await crew.spawn({ task, parentSession });

    expect(() => crew.claimOwner(result.threadId, "crew-b")).toThrowError(/owned by/);
    await expect(async () => crew.claimOwner(result.threadId, "crew-b")).rejects.toMatchObject({
      code: "crew_owner_conflict",
    });
    await expect(async () => crew.transferOwner(result.threadId, "crew-b", "crew-c")).rejects.toMatchObject({
      code: "crew_owner_conflict",
    });
  });
});
