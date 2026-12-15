import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ThreadRuntime, type TaskInput } from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const task: TaskInput = {
  goal: "inspect a workspace snapshot",
  completionCriteria: ["read the inherited workspace state"],
};

function initRepository(root: string): void {
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "harness-test@example.invalid"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Harness Test"], { cwd: root, stdio: "ignore" });
  writeFileSync(join(root, "tracked.txt"), "base\n", "utf8");
  execFileSync("git", ["add", "tracked.txt"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: root, stdio: "ignore" });
}

describe("thread workspace snapshots", () => {
  let workspace: TestWorkspace;
  let outsideWorkspace: TestWorkspace | undefined;
  let worktreePaths: string[] = [];

  afterEach(() => {
    for (const path of worktreePaths) {
      try { execFileSync("git", ["worktree", "remove", "--force", path], { cwd: workspace.dir, stdio: "ignore" }); } catch { /* already removed */ }
    }
    worktreePaths = [];
    outsideWorkspace?.cleanup();
    outsideWorkspace = undefined;
    workspace.cleanup();
  });

  it("copies staged, unstaged and untracked source changes into a child worktree", () => {
    workspace = createWorkspace();
    initRepository(workspace.dir);

    writeFileSync(join(workspace.dir, "tracked.txt"), "base\nstaged\n", "utf8");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workspace.dir, stdio: "ignore" });
    writeFileSync(join(workspace.dir, "tracked.txt"), "base\nstaged\nunstaged\n", "utf8");
    writeFileSync(join(workspace.dir, "draft.txt"), "untracked content\n", "utf8");

    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
    const thread = runtime.createThread({ title: "dirty root snapshot", task });
    worktreePaths.push(thread.workspace);

    expect(thread.startEvent()?.workspaceKind).toBe("worktree");
    expect(readFileSync(join(thread.workspace, "tracked.txt"), "utf8")).toBe("base\nstaged\nunstaged\n");
    expect(readFileSync(join(thread.workspace, "draft.txt"), "utf8")).toBe("untracked content\n");
    expect(readFileSync(join(workspace.dir, "tracked.txt"), "utf8")).toBe("base\nstaged\nunstaged\n");
    const stagedPatch = execFileSync("git", ["diff", "--cached", "--", "tracked.txt"], { cwd: thread.workspace, encoding: "utf8" });
    const unstagedPatch = execFileSync("git", ["diff", "--", "tracked.txt"], { cwd: thread.workspace, encoding: "utf8" });
    expect(stagedPatch).toContain("+staged");
    expect(stagedPatch).not.toContain("+unstaged");
    expect(unstagedPatch).toContain("+unstaged");

    const snapshot = thread.events.find((event) => event.type === "workspace_snapshot");
    expect(snapshot).toMatchObject({ changedFiles: 1, untrackedFiles: 1, sourceWorkspace: workspace.dir });
    if (snapshot?.type === "workspace_snapshot") {
      expect(snapshot.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
      expect(snapshot.sourceCommit).toMatch(/^[a-f0-9]{40}$/);
    }
  });

  it("rejects symlinked source path components and falls back without following them", () => {
    workspace = createWorkspace();
    initRepository(workspace.dir);
    const originalDir = join(workspace.dir, "nested");
    mkdirSync(originalDir);
    writeFileSync(join(originalDir, "tracked.txt"), "safe content\n", "utf8");
    execFileSync("git", ["add", "nested/tracked.txt"], { cwd: workspace.dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add nested file"], { cwd: workspace.dir, stdio: "ignore" });

    const movedDir = join(workspace.dir, "real-nested");
    renameSync(originalDir, movedDir);
    outsideWorkspace = createWorkspace();
    writeFileSync(join(outsideWorkspace.dir, "tracked.txt"), "outside original\n", "utf8");
    try {
      symlinkSync(outsideWorkspace.dir, originalDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Some Windows runners disallow creating symlinks; the Linux matrix exercises this case.
      return;
    }

    writeFileSync(join(originalDir, "tracked.txt"), "outside modified through link\n", "utf8");
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
    const thread = runtime.createThread({ title: "symlink path rejection", task });
    expect(thread.startEvent()?.workspaceKind).toBe("directory");
    expect(thread.events.find((event) => event.type === "workspace_fallback")?.type).toBe("workspace_fallback");
    expect(readFileSync(join(outsideWorkspace.dir, "tracked.txt"), "utf8")).toBe("outside modified through link\n");
  });

  it("snapshots a parent thread's dirty state into its child instead of using root HEAD", () => {
    workspace = createWorkspace();
    initRepository(workspace.dir);
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
    const parent = runtime.createThread({ title: "parent", task });
    worktreePaths.push(parent.workspace);

    writeFileSync(join(parent.workspace, "tracked.txt"), "parent working copy\n", "utf8");
    writeFileSync(join(parent.workspace, "parent-only.txt"), "created by parent\n", "utf8");
    const child = runtime.createThread({ title: "child", parentId: parent.id, task });
    worktreePaths.push(child.workspace);

    expect(child.startEvent()?.workspaceKind).toBe("worktree");
    expect(readFileSync(join(child.workspace, "tracked.txt"), "utf8")).toBe("parent working copy\n");
    expect(readFileSync(join(child.workspace, "parent-only.txt"), "utf8")).toBe("created by parent\n");
    expect(readFileSync(join(workspace.dir, "tracked.txt"), "utf8")).toBe("base\n");

    const snapshot = child.events.find((event) => event.type === "workspace_snapshot");
    expect(snapshot).toMatchObject({ sourceWorkspace: parent.workspace, changedFiles: 1, untrackedFiles: 1 });
  });
});
