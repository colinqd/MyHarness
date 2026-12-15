import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneOverflowDirectory } from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

describe("overflow spill retention", () => {
  let workspace: TestWorkspace;
  let outsideWorkspace: TestWorkspace | undefined;

  afterEach(() => {
    outsideWorkspace?.cleanup();
    workspace.cleanup();
  });

  function sessionOverflowDir(): string {
    const dir = join(workspace.dir, ".harness", "overflow", "session-1");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it("removes expired files but keeps recent spill output", () => {
    workspace = createWorkspace();
    const dir = sessionOverflowDir();
    const now = Date.now();
    const oldPath = join(dir, "old.stdout.log");
    const freshPath = join(dir, "fresh.stderr.log");
    writeFileSync(oldPath, "old output");
    writeFileSync(freshPath, "fresh output");
    const oldTime = new Date(now - 5_000);
    const freshTime = new Date(now - 500);
    utimesSync(oldPath, oldTime, oldTime);
    utimesSync(freshPath, freshTime, freshTime);

    const result = pruneOverflowDirectory(workspace.dir, "session-1", {
      now,
      retentionMs: 1_000,
      maxBytes: 1_000,
      targetBytes: 800,
      maxFiles: 10,
      targetFiles: 8,
    });

    expect(result).toMatchObject({ removedFiles: 1, remainingFiles: 1 });
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
  });

  it("reduces a session to the target byte quota by deleting oldest files first", () => {
    workspace = createWorkspace();
    const dir = sessionOverflowDir();
    const now = Date.now();
    const paths = ["old.log", "middle.log", "new.log"].map((name) => join(dir, name));
    for (const path of paths) writeFileSync(path, "x".repeat(40));
    for (let index = 0; index < paths.length; index += 1) {
      const time = new Date(now - (3 - index) * 1_000);
      utimesSync(paths[index]!, time, time);
    }

    const result = pruneOverflowDirectory(workspace.dir, "session-1", {
      now,
      retentionMs: 60_000,
      maxBytes: 100,
      targetBytes: 80,
      maxFiles: 10,
      targetFiles: 8,
    });

    expect(result).toMatchObject({ removedFiles: 1, removedBytes: 40, remainingFiles: 2, remainingBytes: 80 });
    expect(existsSync(paths[0]!)).toBe(false);
    expect(existsSync(paths[1]!)).toBe(true);
    expect(existsSync(paths[2]!)).toBe(true);
  });

  it("does not traverse a symlinked session overflow directory", () => {
    workspace = createWorkspace();
    outsideWorkspace = createWorkspace();
    const overflowRoot = join(workspace.dir, ".harness", "overflow");
    mkdirSync(overflowRoot, { recursive: true });
    const outsideFile = join(outsideWorkspace.dir, "keep.log");
    writeFileSync(outsideFile, "outside data");
    try {
      symlinkSync(outsideWorkspace.dir, join(overflowRoot, "session-1"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Some Windows runners do not grant symlink privileges; Linux CI covers this boundary.
      return;
    }

    const result = pruneOverflowDirectory(workspace.dir, "session-1", { now: Date.now() });
    expect(result.skippedReason).toBeTruthy();
    expect(existsSync(outsideFile)).toBe(true);
  });
});
