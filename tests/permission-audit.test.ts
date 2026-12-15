import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JsonlAuditSink,
  PermissionEngine,
  createDefaultRegistry,
  createSafetyPolicy,
  type PermissionPolicy,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

describe("permission audit and approval timeout", () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(() => workspace.cleanup());

  it("fails closed when an approval handler exceeds the configured deadline", async () => {
    const tool = createDefaultRegistry().get("write")!;
    const policy: PermissionPolicy = {
      evaluate: () => ({ decision: "ask", reason: "approval needed", ruleId: "test.ask" }),
    };
    const records: Array<Record<string, unknown>> = [];
    const engine = new PermissionEngine({
      policy,
      approval: () => new Promise<boolean>(() => undefined),
      approvalTimeoutMs: 5,
      onAudit: (record) => records.push(record),
    });

    const result = await engine.authorize({
      tool,
      input: { path: "note.txt", content: "secret-content-must-not-be-audited" },
      workspace: workspace.dir,
      callId: "call-timeout",
      sessionId: "session-timeout",
    });

    expect(result).toMatchObject({
      allowed: false,
      decision: "ask",
      approver: "user",
      approved: false,
      approvalTimedOut: true,
    });
    expect(result.reason).toContain("timed out");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ callId: "call-timeout", sessionId: "session-timeout", approvalTimedOut: true });
    expect(JSON.stringify(records)).not.toContain("secret-content");
  });

  it("writes metadata-only append-only JSONL audit records", () => {
    const sink = new JsonlAuditSink(workspace.dir);
    const record = {
      at: "2026-12-15T00:00:00.000Z",
      tool: "write",
      callId: "call-1",
      sessionId: "session-1",
      allowed: false,
      decision: "ask" as const,
      reason: "approval timed out",
      approver: "user" as const,
      approved: false,
      approvalTimedOut: true,
    };
    sink.append(record);
    sink.append({ ...record, callId: "call-2" });

    const lines = readFileSync(sink.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ v: 1, callId: "call-1", sessionId: "session-1", approvalTimedOut: true });
    expect(lines[1]).toMatchObject({ callId: "call-2" });
    expect(readFileSync(sink.path, "utf8")).not.toContain("input");
  });

  it("makes the audit directory immutable to tools and shell commands", async () => {
    const registry = createDefaultRegistry();
    const write = registry.get("write")!;
    const bash = registry.get("bash")!;
    const policy = createSafetyPolicy({ mode: "off" });

    const writeVerdict = await policy.evaluate({
      tool: write,
      input: { path: ".harness/audit/permissions.jsonl", content: "tamper" },
      workspace: workspace.dir,
    });
    const bashVerdict = await policy.evaluate({
      tool: bash,
      input: { command: "echo tamper >> .harness/audit/permissions.jsonl" },
      workspace: workspace.dir,
    });

    expect(writeVerdict).toMatchObject({ decision: "deny", ruleId: "safety.immutable" });
    expect(bashVerdict).toMatchObject({ decision: "deny", ruleId: "safety.immutable" });
  });
});
