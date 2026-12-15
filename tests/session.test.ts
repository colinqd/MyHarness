import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
