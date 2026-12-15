import { afterEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  ToolRegistry,
  createDefaultPolicy,
  createDefaultRegistry,
  type ToolDefinition,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

function makeTool(
  name: string,
  risk: "low" | "medium",
  capabilities: Array<"fs.read" | "fs.write">,
  idempotent: boolean,
  inputSchema: ToolDefinition<unknown>["inputSchema"],
  execute: () => Promise<{ content: string }>,
): ToolDefinition<unknown> {
  return {
    name,
    description: name,
    inputSchema,
    risk,
    capabilities,
    idempotent,
    execute,
  };
}

describe("agent tool concurrency", () => {
  let workspace: TestWorkspace;

  afterEach(() => workspace.cleanup());

  it("runs only idempotent fs.read tools in parallel and keeps writes serial", async () => {
    workspace = createWorkspace();
    let activeReads = 0;
    let maxActiveReads = 0;
    let activeWrites = 0;
    let maxActiveWrites = 0;

    const registry = new ToolRegistry();
    const builtins = createDefaultRegistry();
    const readSchema = builtins.get("read")!.inputSchema;
    const writeSchema = builtins.get("write")!.inputSchema;
    for (const name of ["read-one", "read-two", "read-three", "read-four", "read-five"]) {
      registry.register(makeTool(name, "low", ["fs.read"], true, readSchema, async () => {
        activeReads += 1;
        maxActiveReads = Math.max(maxActiveReads, activeReads);
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeReads -= 1;
        return { content: name };
      }));
    }
    for (const name of ["write-one", "write-two"]) {
      registry.register(makeTool(name, "medium", ["fs.write"], false, writeSchema, async () => {
        activeWrites += 1;
        maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeWrites -= 1;
        return { content: name };
      }));
    }

    const config = testConfig(workspace.dir);
    const session = new SessionStore(config.sessionDir).create({
      workspace: config.workspace,
      provider: "mock",
      model: "mock-1",
    });
    const provider = new MockProvider({
      turns: [
        {
          message: {
            role: "assistant",
            content: [
              { type: "tool_call", id: "r1", name: "read-one", input: { path: "read-one.txt" } },
              { type: "tool_call", id: "r2", name: "read-two", input: { path: "read-two.txt" } },
              { type: "tool_call", id: "r3", name: "read-three", input: { path: "read-three.txt" } },
              { type: "tool_call", id: "r4", name: "read-four", input: { path: "read-four.txt" } },
              { type: "tool_call", id: "r5", name: "read-five", input: { path: "read-five.txt" } },
              { type: "tool_call", id: "w1", name: "write-one", input: { path: "write-one.txt", content: "x" } },
              { type: "tool_call", id: "w2", name: "write-two", input: { path: "write-two.txt", content: "x" } },
            ],
          },
        },
        { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      ],
    });
    const agent = new Agent({
      config,
      provider,
      tools: registry,
      permissions: new PermissionEngine({ policy: createDefaultPolicy({ mode: "allow" }) }),
      session,
    });

    const result = await agent.runTurn("run the tool batch");
    expect(result.reason).toBe("completed");
    expect(maxActiveReads).toBe(4);
    expect(maxActiveWrites).toBe(1);
    expect(session.events.filter((event) => event.type === "tool_result").map((event) => event.callId)).toEqual([
      "r1",
      "r2",
      "r3",
      "r4",
      "r5",
      "w1",
      "w2",
    ]);
  });
});
