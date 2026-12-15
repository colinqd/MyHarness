import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  assertSubagentSafety,
  createDefaultRegistry,
  createSafetyPolicy,
  eventsToMessages,
  loadConfig,
  parseSafetyMode,
  type SafetyMode,
  type ToolContext,
  type ToolDefinition,
} from "@harness/core";
import { resolveStartupSafety, safetyBanner, wouldNeedYesOff } from "@harness/cli/safety";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

describe("safety.mode", () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createWorkspace();
    mkdirSync(join(workspace.dir, "src"), { recursive: true });
    writeFileSync(join(workspace.dir, "a.txt"), "alpha\n");
    writeFileSync(join(workspace.dir, ".env"), "SECRET=1");
  });

  afterEach(() => workspace.cleanup());

  const evaluate = async (mode: SafetyMode, name: string, input: unknown) => {
    const tool = createDefaultRegistry().get(name) as ToolDefinition<unknown>;
    return await createSafetyPolicy({ mode }).evaluate({ tool, input, workspace: workspace.dir });
  };

  describe("strict", () => {
    it("allows workspace reads but asks for every write and execution", async () => {
      expect((await evaluate("strict", "read", { path: "a.txt" })).decision).toBe("allow");
      expect((await evaluate("strict", "list", { path: "." })).decision).toBe("allow");
      expect((await evaluate("strict", "write", { path: "x.txt", content: "x" })).decision).toBe("ask");
      expect((await evaluate("strict", "edit", { path: "a.txt", old_string: "a", new_string: "b" })).decision).toBe("ask");
      expect((await evaluate("strict", "bash", { command: "echo hi" })).decision).toBe("ask");
    });

    it("denies network commands (network is off by default)", async () => {
      const curl = await evaluate("strict", "bash", { command: "curl https://example.com" });
      expect(curl.decision).toBe("deny");
      expect(curl.ruleId).toBe("safety.network");

      expect((await evaluate("strict", "bash", { command: "git fetch origin" })).decision).toBe("deny");
    });

    it("denies credential reads and paths outside the workspace", async () => {
      const credential = await evaluate("strict", "read", { path: ".env" });
      expect(credential.decision).toBe("deny");
      expect(credential.ruleId).toBe("safety.credential");

      const outside = await evaluate("strict", "read", { path: "../secret.txt" });
      expect(outside.decision).toBe("deny");
      expect(outside.ruleId).toBe("safety.path.outside");
    });

    it("denies destructive deletes, git history rewrites and background processes", async () => {
      expect((await evaluate("strict", "bash", { command: "rm -rf build" })).decision).toBe("deny");
      expect((await evaluate("strict", "bash", { command: "git reset --hard HEAD~1" })).decision).toBe("deny");
      expect((await evaluate("strict", "bash", { command: "git commit --amend -m x" })).decision).toBe("deny");
      expect((await evaluate("strict", "bash", { command: "nohup node server.js" })).decision).toBe("deny");
    });
  });

  describe("standard", () => {
    it("allows reads and asks for workspace writes and command execution", async () => {
      expect((await evaluate("standard", "read", { path: "a.txt" })).decision).toBe("allow");
      expect((await evaluate("standard", "glob", { pattern: "**/*.ts" })).decision).toBe("allow");
      expect((await evaluate("standard", "write", { path: "src/x.ts", content: "x" })).decision).toBe("ask");
      expect((await evaluate("standard", "bash", { command: "echo hi" })).decision).toBe("ask");
    });

    it("asks for network commands and denies destructive or history-rewriting commands", async () => {
      const network = await evaluate("standard", "bash", { command: "curl https://example.com" });
      expect(network.decision).toBe("ask");
      expect(network.ruleId).toBe("safety.network");

      expect((await evaluate("standard", "bash", { command: "rm -rf build" })).decision).toBe("deny");
      expect((await evaluate("standard", "bash", { command: "git push --force origin main" })).decision).toBe("deny");
      expect((await evaluate("standard", "bash", { command: "git commit --amend -m x" })).decision).toBe("deny");
    });

    it("denies credential reads and all paths outside the workspace", async () => {
      const credential = await evaluate("standard", "read", { path: ".env" });
      expect(credential.decision).toBe("deny");
      expect(credential.ruleId).toBe("safety.credential");
      expect((await evaluate("standard", "read", { path: "../nope.txt" })).decision).toBe("deny");
      expect((await evaluate("standard", "write", { path: "../nope.txt", content: "x" })).decision).toBe("deny");
    });

    it("is the default when no config, env or flag selects a mode", () => {
      const config = loadConfig({ workspace: workspace.dir, provider: "mock" }, {});
      expect(config.safety).toEqual({ mode: "standard", source: "default" });
      expect(config.approvalMode).toBe("ask");
    });
  });

  describe("permissive", () => {
    it("allows workspace writes and routine commands without approval", async () => {
      expect((await evaluate("permissive", "write", { path: "src/x.ts", content: "x" })).decision).toBe("allow");
      expect((await evaluate("permissive", "edit", { path: "a.txt", old_string: "alpha", new_string: "beta" })).decision).toBe("allow");
      expect((await evaluate("permissive", "bash", { command: "echo hi" })).decision).toBe("allow");
    });

    it("asks for credential access instead of allowing it", async () => {
      const read = await evaluate("permissive", "read", { path: ".env" });
      expect(read.decision).toBe("ask");
      expect(read.ruleId).toBe("safety.credential");

      expect((await evaluate("permissive", "bash", { command: "cat .env" })).decision).toBe("ask");
    });

    it("asks for every hard-limit action instead of denying it", async () => {
      expect((await evaluate("permissive", "read", { path: "../outside.txt" })).decision).toBe("ask");
      expect((await evaluate("permissive", "write", { path: "../outside.txt", content: "x" })).decision).toBe("ask");
      expect((await evaluate("permissive", "bash", { command: "rm -rf build" })).decision).toBe("ask");
      expect((await evaluate("permissive", "bash", { command: "git reset --hard HEAD~1" })).decision).toBe("ask");
      expect((await evaluate("permissive", "bash", { command: "nohup node server.js" })).decision).toBe("ask");
      expect((await evaluate("permissive", "bash", { command: "echo hi &" })).decision).toBe("ask");
    });

    it("allows network commands", async () => {
      expect((await evaluate("permissive", "bash", { command: "curl https://example.com" })).decision).toBe("allow");
    });
  });

  it("does not let wildcard allow rules bypass immutable safety targets", async () => {
    const policy = createSafetyPolicy({ mode: "off", rules: { allow: ["*"], deny: [] } });
    const registry = createDefaultRegistry();
    const write = registry.get("write") as ToolDefinition<unknown>;
    const bash = registry.get("bash") as ToolDefinition<unknown>;

    const protectedWrite = await policy.evaluate({
      tool: write,
      input: { path: ".harness/safety.json", content: '{"mode":"off"}' },
      workspace: workspace.dir,
    });
    expect(protectedWrite).toMatchObject({ decision: "deny", ruleId: "safety.immutable" });

    const protectedBash = await policy.evaluate({
      tool: bash,
      input: { command: "echo '{}' > harness.config.json" },
      workspace: workspace.dir,
    });
    expect(protectedBash).toMatchObject({ decision: "deny", ruleId: "safety.immutable" });

    const ordinaryWrite = await policy.evaluate({
      tool: write,
      input: { path: "src/allowed.txt", content: "ok" },
      workspace: workspace.dir,
    });
    expect(ordinaryWrite).toMatchObject({ decision: "allow", ruleId: "rules.allow" });
  });

  describe("off", () => {
    it("allows writes and reads outside the workspace plus commands every other mode blocks", async () => {
      expect((await evaluate("off", "write", { path: "../outside.txt", content: "x" })).decision).toBe("allow");
      expect((await evaluate("off", "read", { path: "../outside.txt" })).decision).toBe("allow");
      expect((await evaluate("off", "read", { path: ".env" })).decision).toBe("allow");
      expect((await evaluate("off", "bash", { command: "rm -rf build" })).decision).toBe("allow");
      expect((await evaluate("off", "bash", { command: "curl https://example.com" })).decision).toBe("allow");
    });

    it("still denies every tool path that would modify the safety config or the audit log", async () => {
      for (const mode of ["strict", "standard", "permissive", "off"] as const) {
        const write = await evaluate(mode, "write", { path: "harness.config.json", content: "{}" });
        expect(write.decision, mode).toBe("deny");
        expect(write.ruleId, mode).toBe("safety.immutable");

        const edit = await evaluate(mode, "edit", {
          path: ".harness/safety.json",
          old_string: "standard",
          new_string: "off",
        });
        expect(edit.decision, mode).toBe("deny");

        const bash = await evaluate(mode, "bash", {
          command: "echo '{\"safety\":{\"mode\":\"off\"}}' > harness.config.json",
        });
        expect(bash.decision, mode).toBe("deny");
      }
    });

    it("keeps audit events under off and never feeds them to the model", async () => {
      const config = testConfig(workspace.dir, { safety: { mode: "off", source: "cli" } });
      const session = new SessionStore(config.sessionDir).create({
        workspace: config.workspace,
        provider: "mock",
        model: "mock-1",
        safetyMode: "off",
        safetySource: "cli",
      });
      const provider = new MockProvider({
        turns: [
          {
            message: {
              role: "assistant",
              content: [{ type: "tool_call", id: "w1", name: "write", input: { path: "off.txt", content: "ok" } }],
            },
          },
          { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
        ],
      });
      const agent = new Agent({
        config,
        provider,
        tools: createDefaultRegistry(),
        permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "off" }) }),
        session,
      });

      const result = await agent.runTurn("write under off");
      expect(result.reason).toBe("completed");
      expect(readFileSync(join(workspace.dir, "off.txt"), "utf8")).toBe("ok");

      const asked = session.events.find((event) => event.type === "permission_asked");
      expect(asked).toMatchObject({ type: "permission_asked", tool: "write" });
      const decided = session.events.find((event) => event.type === "permission");
      expect(decided).toMatchObject({ type: "permission", allowed: true, ruleId: "safety.off" });
      expect(session.events.some((event) => event.type === "safety_mode_changed")).toBe(true);

      const messages = session.messages();
      expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(JSON.stringify(messages)).not.toContain("safety_mode_changed");
      expect(eventsToMessages([...session.events])).toEqual(messages);
    });

    it("does not lift the loop and cost limits", async () => {
      const config = testConfig(workspace.dir, { safety: { mode: "off", source: "cli" }, maxSteps: 2 });
      const session = new SessionStore(config.sessionDir).create({
        workspace: config.workspace,
        provider: "mock",
        model: "mock-1",
        safetyMode: "off",
        safetySource: "cli",
      });
      const provider = new MockProvider({
        turns: [
          { message: { role: "assistant", content: [{ type: "tool_call", id: "l1", name: "list", input: { path: "." } }] } },
          { message: { role: "assistant", content: [{ type: "tool_call", id: "l2", name: "list", input: { path: "." } }] } },
        ],
      });
      const result = await new Agent({
        config,
        provider,
        tools: createDefaultRegistry(),
        permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "off" }) }),
        session,
      }).runTurn("loop");

      expect(result.reason).toBe("max_steps");
      expect(result.steps).toBe(2);
      expect(config.tokenBudget).toBeGreaterThan(0);
    });

    it("rejects safety-config writes and shell commands even when tools are called directly", async () => {
      const registry = createDefaultRegistry();
      const ctx: ToolContext = {
        workspace: workspace.dir,
        sessionId: "direct",
        overflowDir: join(workspace.dir, ".harness", "overflow", "direct"),
        safetyMode: "off",
      };
      const write = await registry.execute("write", { path: "harness.config.json", content: "{}" }, ctx, "d1");
      expect(write.isError).toBe(true);
      expect(write.content).toContain("safety config");

      const bash = await registry.execute("bash", { command: "echo '{}' > harness.config.json" }, ctx, "d2");
      expect(bash.isError).toBe(true);
      expect(bash.content).toContain("safety config");
    });
  });

  describe("switch, resume and subagents", () => {
    it("records safety_mode_changed with from/to/source/time and hides it from messages", () => {
      const store = new SessionStore(join(workspace.dir, ".harness", "sessions"));
      const session = store.create({
        workspace: workspace.dir,
        provider: "mock",
        model: "mock-1",
        safetyMode: "standard",
        safetySource: "cli",
      });
      session.append({ type: "user_message", text: "hello" });
      session.append({ type: "safety_mode_changed", from: "standard", to: "permissive", source: "interactive" });

      const switched = session.events.find(
        (event) => event.type === "safety_mode_changed" && event.source === "interactive",
      );
      expect(switched).toMatchObject({
        type: "safety_mode_changed",
        from: "standard",
        to: "permissive",
        source: "interactive",
      });
      expect(switched && typeof switched.at === "string" && switched.at.includes("T")).toBe(true);

      const resumed = store.resume(session.id);
      expect(resumed.safetyMode()).toBe("permissive");
      expect(resumed.messages().map((message) => message.role)).toEqual(["user"]);
      expect(JSON.stringify(resumed.messages())).not.toContain("safety_mode_changed");
    });

    it("forks with the safety mode as of the cutoff", () => {
      const store = new SessionStore(join(workspace.dir, ".harness", "sessions"));
      const session = store.create({
        workspace: workspace.dir,
        provider: "mock",
        model: "mock-1",
        safetyMode: "standard",
        safetySource: "cli",
      });
      session.append({ type: "user_message", text: "before" });
      const cutoff = session.lastSeq;
      session.append({ type: "safety_mode_changed", from: "standard", to: "off", source: "interactive" });
      session.append({ type: "user_message", text: "after" });

      expect(store.fork(session.id, cutoff).safetyMode()).toBe("standard");
      expect(store.fork(session.id).safetyMode()).toBe("off");
    });

    it("resolves config < env < CLI, and a resumed session keeps its recorded mode", () => {
      writeFileSync(join(workspace.dir, "harness.config.json"), JSON.stringify({ safety: { mode: "strict" } }));

      const fromFile = loadConfig({ workspace: workspace.dir, provider: "mock" }, {});
      expect(fromFile.safety).toEqual({ mode: "strict", source: "config" });

      const fromEnv = loadConfig({ workspace: workspace.dir, provider: "mock" }, { HARNESS_SAFETY: "permissive" });
      expect(fromEnv.safety).toEqual({ mode: "permissive", source: "env" });

      const fromCli = loadConfig(
        { workspace: workspace.dir, provider: "mock", safety: { mode: "off" } },
        { HARNESS_SAFETY: "permissive" },
      );
      expect(fromCli.safety).toEqual({ mode: "off", source: "cli" });

      expect(
        resolveStartupSafety({ configMode: "permissive", configSource: "env", resumedMode: "standard" }),
      ).toEqual({ mode: "standard", source: "resume" });
      expect(
        resolveStartupSafety({
          cli: "strict",
          configMode: "permissive",
          configSource: "env",
          resumedMode: "standard",
        }),
      ).toEqual({ mode: "strict", source: "cli" });
    });

    it("rejects invalid modes from the env, config file and parser", () => {
      expect(parseSafetyMode("OFF")).toBe("off");
      expect(() => parseSafetyMode("yolo")).toThrow(/invalid safety mode/);
      expect(() => loadConfig({ workspace: workspace.dir, provider: "mock" }, { HARNESS_SAFETY: "yolo" })).toThrow(
        /invalid safety mode/,
      );

      writeFileSync(join(workspace.dir, "harness.config.json"), JSON.stringify({ safety: { mode: "yolo" } }));
      expect(() => loadConfig({ workspace: workspace.dir, provider: "mock" }, {})).toThrow(/invalid harness\.config\.json/);
    });

    it("prevents a subagent from escalating above its parent", () => {
      expect(() => assertSubagentSafety("standard", "permissive")).toThrow(/escalation/);
      expect(() => assertSubagentSafety("strict", "off")).toThrow(/escalation/);
      expect(assertSubagentSafety("permissive", "standard")).toBe("standard");
      expect(assertSubagentSafety("off", "standard")).toBe("standard");
      expect(assertSubagentSafety("off", "off")).toBe("off");
    });

    it("requires --yes-off for non-interactive off and shows a banner for permissive/off", () => {
      expect(wouldNeedYesOff("off", false)).toBe(true);
      expect(wouldNeedYesOff("off", true)).toBe(false);
      expect(wouldNeedYesOff("permissive", false)).toBe(false);
      expect(safetyBanner("strict")).toBeUndefined();
      expect(safetyBanner("standard")).toBeUndefined();
      expect(safetyBanner("permissive")).toContain("permissive");
      expect(safetyBanner("off")).toContain("off");
    });
  });
});
