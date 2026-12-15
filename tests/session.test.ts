import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

describe("append-only session log", () => {
  let workspace: TestWorkspace;
  let store: SessionStore;

  beforeEach(() => {
    workspace = createWorkspace();
    store = new SessionStore(join(workspace.dir, ".harness", "sessions"));
  });

  afterEach(() => workspace.cleanup());

  it("creates a file with a session header and appends one event per line", () => {
    const session = store.create({ workspace: workspace.dir, provider: "mock", model: "mock-1" });
    expect(existsSync(session.path)).toBe(true);
    const lines = readFileSync(session.path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "session", seq: 1, provider: "mock" });

    session.append({ type: "user_message", text: "hello" });
    session.append({
      type: "assistant_message",
      blocks: [{ type: "text", text: "hi" }],
      usage: { inputTokens: 3, outputTokens: 1 },
    });
    session.append({ type: "tool_result", callId: "c1", name: "read", ok: true, content: "file" });
    expect(readFileSync(session.path, "utf8").trim().split("\n")).toHaveLength(4);
    expect(session.events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(session.usage()).toMatchObject({ inputTokens: 3, outputTokens: 1 });
  });

  it("restores messages from the log", () => {
    const session = store.create({ workspace: workspace.dir, provider: "mock", model: "mock-1" });
    session.append({ type: "user_message", text: "read a.txt" });
    session.append({
      type: "assistant_message",
      blocks: [{ type: "tool_call", id: "c1", name: "read", input: { path: "a.txt" } }],
    });
    session.append({ type: "tool_result", callId: "c1", name: "read", ok: true, content: "    1\talpha" });
    session.append({ type: "assistant_message", blocks: [{ type: "text", text: "done" }] });
    session.append({ type: "hook_denied", hook: "guard", tool: "bash", reason: "blocked by hook" });
    session.append({ type: "hook_event", hook: "audit", event: "preToolUse", outcome: "ok", ms: 2 });

    const resumed = store.resume(session.id);
    const messages = resumed.messages();
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(messages[2]).toMatchObject({ role: "tool", toolCallId: "c1", name: "read", content: "    1\talpha" });
    expect(resumed.events).toHaveLength(7);
    expect(resumed.events.map((event) => event.type)).toContain("hook_denied");
    expect(resumed.events.map((event) => event.type)).toContain("hook_event");
  });

  it("skips malformed trailing lines instead of losing the session", () => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const session = store.create({ workspace: workspace.dir, provider: "mock", model: "mock-1" });
    session.append({ type: "user_message", text: "hello" });
    writeFileSync(session.path, "{not json}\n", { flag: "a" });
    const resumed = store.resume(session.id);
    expect(resumed.events).toHaveLength(2);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("migrates unversioned session logs atomically and preserves a backup", () => {
    const id = "legacy-v0";
    mkdirSync(store.root, { recursive: true });
    const path = store.pathFor(id);
    const legacyLines = [
      { seq: 1, at: "2026-01-01T00:00:00.000Z", type: "session", id, workspace: workspace.dir, provider: "mock", model: "mock-1" },
      { seq: 2, at: "2026-01-01T00:00:01.000Z", type: "assistant_message", blocks: [{ type: "text", text: "legacy response" }], usage: { inputTokens: 10, outputTokens: 2 } },
      { seq: 3, at: "2026-01-01T00:00:02.000Z", type: "safety_mode_changed", from: null, to: "standard" },
    ];
    const original = legacyLines.map((event) => JSON.stringify(event)).join("\n") + "\n";
    writeFileSync(path, original, "utf8");

    const migrated = store.resume(id);
    expect(migrated.startEvent()?.v).toBe(1);
    expect(migrated.usage()).toMatchObject({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(migrated.safetyMode()).toBe("standard");
    const safety = migrated.events.find((event) => event.type === "safety_mode_changed");
    expect(safety).toMatchObject({ source: "default" });

    const backupPath = `${path}.v0.bak`;
    expect(readFileSync(backupPath, "utf8")).toBe(original);
    const migratedHeader = JSON.parse(readFileSync(path, "utf8").split("\n")[0]!);
    expect(migratedHeader.v).toBe(1);

    migrated.append({ type: "user_message", text: "after migration" });
    expect(store.resume(id).events.at(-1)).toMatchObject({ type: "user_message", text: "after migration", seq: 4 });
  });

  it("does not rewrite a legacy log when malformed lines must be preserved", () => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const id = "legacy-damaged";
    mkdirSync(store.root, { recursive: true });
    const path = store.pathFor(id);
    const original = JSON.stringify({
      seq: 1,
      at: "2026-01-01T00:00:00.000Z",
      type: "session",
      id,
      workspace: workspace.dir,
      provider: "mock",
      model: "mock-1",
    }) + "\n{truncated json\n";
    writeFileSync(path, original, "utf8");

    const resumed = store.resume(id);
    expect(resumed.startEvent()?.v).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(existsSync(`${path}.v0.bak`)).toBe(false);
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it("rejects session logs written by a newer unsupported schema", () => {
    const id = "future-v2";
    mkdirSync(store.root, { recursive: true });
    const path = store.pathFor(id);
    writeFileSync(path, JSON.stringify({
      seq: 1,
      at: "2026-01-01T00:00:00.000Z",
      type: "session",
      v: 2,
      id,
      workspace: workspace.dir,
      provider: "mock",
      model: "mock-1",
    }) + "\n", "utf8");

    expect(() => store.resume(id)).toThrow(/newer than supported version 1/);
  });

  it("forks a prefix into a new session with the same messages", () => {
    const session = store.create({ workspace: workspace.dir, provider: "mock", model: "mock-1" });
    session.append({ type: "user_message", text: "one" });
    session.append({ type: "assistant_message", blocks: [{ type: "text", text: "first" }] });
    session.append({ type: "user_message", text: "two" });
    session.append({ type: "assistant_message", blocks: [{ type: "text", text: "second" }] });

    const fork = store.fork(session.id, 4);
    expect(fork.id).not.toBe(session.id);
    expect(fork.startEvent()?.parentId).toBe(session.id);
    expect(fork.messages().map((message) => (message.role === "user" ? message.content : "assistant"))).toEqual([
      "one",
      "assistant",
      "two",
    ]);
    expect(store.resume(fork.id).messages()).toHaveLength(3);
  });

  it("lists sessions newest first and rejects unsafe ids", () => {
    const first = store.create({ workspace: workspace.dir, provider: "mock", model: "a" });
    const second = store.create({ workspace: workspace.dir, provider: "mock", model: "b" });
    const infos = store.list();
    expect(infos.map((info) => info.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(() => store.resume("../etc/passwd")).toThrow(/invalid session id/);
    expect(() => store.pathFor("a/b")).toThrow(/invalid session id/);
  });
});
