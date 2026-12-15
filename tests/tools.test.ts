import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BwrapBackend, createDefaultRegistry, type ToolContext, type ToolRegistry } from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

describe("built-in tools", () => {
  let workspace: TestWorkspace;
  let registry: ToolRegistry;
  let ctx: ToolContext;

  beforeEach(() => {
    workspace = createWorkspace();
    registry = createDefaultRegistry({ maxOutputChars: 2_000 });
    ctx = {
      workspace: workspace.dir,
      sessionId: "test-session",
      overflowDir: join(workspace.dir, ".harness", "overflow", "test-session"),
    };
  });

  afterEach(() => workspace.cleanup());

  it("reads files inside the workspace with line numbers", async () => {
    mkdirSync(join(workspace.dir, "docs"), { recursive: true });
    writeFileSync(join(workspace.dir, "docs", "a.txt"), "alpha\nbeta\n");
    const result = await registry.execute("read", { path: "docs/a.txt" }, ctx, "c1");
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("alpha");
    expect(result.content).toContain("2\tbeta");
    expect(result.content).not.toContain("gamma");
  });

  it("refuses to read outside the workspace", async () => {
    writeFileSync(join(workspace.dir, "inside.txt"), "ok");
    const result = await registry.execute("read", { path: "../outside.txt" }, ctx, "c2");
    expect(result.isError).toBe(true);
    expect(result.content).toContain("path escapes workspace");
  });

  it("writes nested files and rejects writes outside the workspace", async () => {
    const ok = await registry.execute("write", { path: "nested/dir/new.txt", content: "hello" }, ctx, "c3");
    expect(ok.isError).toBeFalsy();
    expect(readFileSync(join(workspace.dir, "nested", "dir", "new.txt"), "utf8")).toBe("hello");

    const escape = await registry.execute("write", { path: "../escape.txt", content: "x" }, ctx, "c4");
    expect(escape.isError).toBe(true);
    expect(existsSync(join(workspace.dir, "..", "escape.txt"))).toBe(false);
  });

  it("edits unique matches and refuses ambiguous ones", async () => {
    writeFileSync(join(workspace.dir, "edit.txt"), "one two one");
    const ambiguous = await registry.execute("edit", { path: "edit.txt", old_string: "one", new_string: "1" }, ctx, "c5");
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content).toContain("matches 2 times");

    const unique = await registry.execute("edit", { path: "edit.txt", old_string: "two", new_string: "2" }, ctx, "c6");
    expect(unique.isError).toBeFalsy();
    expect(readFileSync(join(workspace.dir, "edit.txt"), "utf8")).toBe("one 2 one");

    const all = await registry.execute(
      "edit",
      { path: "edit.txt", old_string: "one", new_string: "1", replace_all: true },
      ctx,
      "c7",
    );
    expect(all.isError).toBeFalsy();
    expect(readFileSync(join(workspace.dir, "edit.txt"), "utf8")).toBe("1 2 1");
  });

  it("lists directories with type and size", async () => {
    mkdirSync(join(workspace.dir, "src"));
    writeFileSync(join(workspace.dir, "package.json"), "{}");
    const result = await registry.execute("list", { path: "." }, ctx, "c8");
    expect(result.content).toContain("d src/");
    expect(result.content).toContain("f package.json");
  });

  it("glob-matches inside the workspace and skips node_modules", async () => {
    mkdirSync(join(workspace.dir, "src"), { recursive: true });
    mkdirSync(join(workspace.dir, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(workspace.dir, "src", "a.ts"), "export {}");
    writeFileSync(join(workspace.dir, "src", "b.js"), "");
    writeFileSync(join(workspace.dir, "node_modules", "dep", "index.ts"), "");
    const result = await registry.execute("glob", { pattern: "**/*.ts" }, ctx, "c9");
    expect(result.content).toContain("src/a.ts");
    expect(result.content).not.toContain("node_modules");
  });

  it("runs bash inside the workspace cwd", async () => {
    const result = await registry.execute("bash", { command: "echo hello" }, ctx, "c10");
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("exit code: 0");
    expect(result.content).toContain("hello");

    const cwd = await registry.execute("bash", { command: 'node -p "process.cwd()"' }, ctx, "c11");
    expect(cwd.isError).toBeFalsy();
    const expectedCwd = process.platform === "linux" && BwrapBackend.isAvailable() ? "/workspace" : workspace.dir;
    expect(cwd.content.toLowerCase()).toContain(expectedCwd.toLowerCase());
  });

  it("rejects bash commands that try to leave the workspace", async () => {
    const parent = await registry.execute("bash", { command: "cd .. && ls" }, ctx, "c12");
    expect(parent.isError).toBe(true);
    expect(parent.content).toContain("parent-directory");

    const posix = await registry.execute("bash", { command: "cat /etc/passwd" }, ctx, "c13");
    expect(posix.isError).toBe(true);
    expect(posix.content).toContain("absolute");

    const windows = await registry.execute("bash", { command: "dir C:\\Windows" }, ctx, "c14");
    expect(windows.isError).toBe(true);
    expect(windows.content).toContain("absolute");
  });

  it("truncates large tool output to disk", async () => {
    const result = await registry.execute(
      "bash",
      { command: "node -e \"console.log('x'.repeat(5000))\"" },
      ctx,
      "big-output",
    );
    expect(result.isError).toBeFalsy();
    expect(result.metadata?.truncated).toBe(true);
    expect(result.content).toContain("output truncated");
    const overflowPath = join(ctx.overflowDir, "big-output.txt");
    expect(existsSync(overflowPath)).toBe(true);
    expect(readFileSync(overflowPath, "utf8").length).toBeGreaterThan(5_000);
  });

  it("returns validation errors for malformed tool input", async () => {
    const result = await registry.execute("read", { path: 42 }, ctx, "c15");
    expect(result.isError).toBe(true);
    expect(result.content).toContain("invalid input for read");
  });
});
