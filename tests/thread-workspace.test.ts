import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CrewRuntime, MockProvider, ThreadRuntime, type CrewTaskInput, type ThreadRunner } from "@harness/core";
import { runThreadCommand } from "@harness/cli/thread";
import { createWorkspace, testConfig } from "./helpers.js";

function textTurn(text: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A scratch checkout with one commit and a marker file. */
function createRepo(): { dir: string; cleanup(): void } {
  const workspace = createWorkspace();
  git(workspace.dir, ["init", "-q", "-b", "main"]);
  git(workspace.dir, ["config", "user.name", "harness-test"]);
  git(workspace.dir, ["config", "user.email", "test@example.com"]);
  git(workspace.dir, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(workspace.dir, "README.md"), "# repo\n\nREPO README MARKER\n");
  git(workspace.dir, ["add", "."]);
  git(workspace.dir, ["commit", "-qm", "base"]);
  return workspace;
}

const runner: ThreadRunner = async () => ({ conclusion: "done" });

const crewTask: CrewTaskInput = {
  goal: "读 README 总结一句",
  done_criteria: ["结论包含 README.md 里的标题"],
};

describe("thread and crew workspaces", () => {
  it("gives a new thread a worktree of the current checkout on its own branch", async () => {
    const repo = createRepo();
    try {
      const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
      const thread = runtime.createThread({ title: "t", task: { goal: "g", completionCriteria: ["c"] }, runner });
      await runtime.whenIdle();

      expect(thread.workspaceKind).toBe("worktree");
      expect(readFileSync(join(thread.workspace, "README.md"), "utf8")).toContain("REPO README MARKER");
      expect(git(thread.workspace, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(`harness/${thread.id}`);
      // the branch starts from the current HEAD, so history is shared
      expect(git(thread.workspace, ["rev-parse", "HEAD"])).toBe(git(repo.dir, ["rev-parse", "HEAD"]));
    } finally {
      repo.cleanup();
    }
  });

  it("gives a crew thread the same worktree treatment", async () => {
    const repo = createRepo();
    try {
      const config = testConfig(repo.dir);
      const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
      const provider = new MockProvider({ turns: [textTurn("README describes a repo")] });
      const crew = new CrewRuntime({ runtime, config, provider });

      const result = await crew.spawn({ task: crewTask });
      const thread = runtime.getThread(result.threadId);

      expect(thread.workspaceKind).toBe("worktree");
      expect(readFileSync(join(thread.workspace, "README.md"), "utf8")).toContain("REPO README MARKER");
      expect(git(thread.workspace, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(`harness/${thread.id}`);
      expect(result.report.conclusion).toContain("README");
    } finally {
      repo.cleanup();
    }
  });

  it("falls back to an empty directory outside a repo and says so", async () => {
    const plain = createWorkspace();
    try {
      const captured: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk: string) => {
        captured.push(String(chunk));
        return true;
      };
      const stdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = () => true;
      let code = 1;
      try {
        code = await runThreadCommand(["new", "say hi", "--cwd", plain.dir], {
          env: { HARNESS_FORCE_MOCK: "1" } as NodeJS.ProcessEnv,
        });
      } finally {
        process.stderr.write = write;
        process.stdout.write = stdout;
      }

      expect(code).toBe(0);
      expect(captured.join("")).toContain("当前目录不是 git 仓库，线程工作区为空");

      const runtime = new ThreadRuntime({ workspaceRoot: plain.dir });
      const threads = runtime.listThreads();
      expect(threads).toHaveLength(1);
      expect(threads[0]!.workspaceKind).toBe("directory");
      expect(existsSync(join(threads[0]!.workspace, "README.md"))).toBe(false);
    } finally {
      plain.cleanup();
    }
  });

  it("prints the git reason when a worktree cannot be created", async () => {
    const repo = createRepo();
    const previous = process.env.GIT_INDEX_FILE;
    try {
      // detection still works, but `git worktree add` cannot write its index
      process.env.GIT_INDEX_FILE = join(repo.dir, "missing", "dir", "index");
      const captured: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk: string) => {
        captured.push(String(chunk));
        return true;
      };
      const stdout = process.stdout.write.bind(process.stdout);
      process.stdout.write = () => true;
      let code = 1;
      try {
        code = await runThreadCommand(["new", "say hi", "--cwd", repo.dir], {
          env: { HARNESS_FORCE_MOCK: "1" } as NodeJS.ProcessEnv,
        });
      } finally {
        process.stderr.write = write;
        process.stdout.write = stdout;
      }

      expect(code).toBe(0);
      const message = captured.join("");
      expect(message).toContain("工作区退化");
      expect(message).toContain("index.lock");

      const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
      const [thread] = runtime.listThreads();
      expect(thread!.workspaceKind).toBe("directory");
      const fallback = runtime.getThread(thread!.id).events.find((event) => event.type === "workspace_fallback");
      expect(fallback && "reason" in fallback ? fallback.reason : "").toContain("git worktree add failed");
    } finally {
      if (previous === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previous;
      repo.cleanup();
    }
  });
  it("records why a worktree failed instead of silently using a directory", () => {
    const repo = createRepo();
    try {
      // a branch with the thread id already exists, so `git worktree add -b` fails
      git(repo.dir, ["branch", "harness/th-clash"]);
      const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
      const thread = runtime.createThread({
        id: "th-clash",
        title: "t",
        task: { goal: "g", completionCriteria: ["c"] },
        runner,
      });

      expect(thread.workspaceKind).toBe("directory");
      const fallback = thread.events.find((event) => event.type === "workspace_fallback");
      expect(fallback).toMatchObject({ type: "workspace_fallback", path: thread.workspace });
      expect(fallback && "reason" in fallback ? fallback.reason : "").toContain("already exists");
    } finally {
      repo.cleanup();
    }
  });

  it("honours --workspace over both defaults", async () => {
    const repo = createRepo();
    const chosen = createWorkspace();
    try {
      mkdirSync(join(chosen.dir), { recursive: true });
      writeFileSync(join(chosen.dir, "OWN.md"), "chosen directory\n");

      const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
      const thread = runtime.createThread({
        title: "t",
        task: { goal: "g", completionCriteria: ["c"] },
        workspace: chosen.dir,
        runner,
      });

      expect(thread.workspaceKind).toBe("directory");
      expect(thread.workspace).toBe(chosen.dir);
      expect(existsSync(join(thread.workspace, "OWN.md"))).toBe(true);
      expect(existsSync(join(thread.workspace, "README.md"))).toBe(false);
    } finally {
      chosen.cleanup();
      repo.cleanup();
    }
  });

  it("removes a thread's worktree, branch and record", async () => {
    const repo = createRepo();
    try {
      const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
      const thread = runtime.createThread({ title: "t", task: { goal: "g", completionCriteria: ["c"] }, runner });
      await runtime.whenIdle();
      const worktree = thread.workspace;
      expect(existsSync(worktree)).toBe(true);

      const removal = runtime.remove(thread.id);

      expect(removal.leftover).toBeUndefined();
      expect(existsSync(worktree)).toBe(false);
      expect(existsSync(join(repo.dir, ".harness", "threads", thread.id))).toBe(false);
      expect(git(repo.dir, ["branch", "--list", `harness/${thread.id}`])).toBe("");
      expect(git(repo.dir, ["worktree", "list"])).not.toContain(thread.id);
      expect(() => runtime.getThread(thread.id)).toThrow();
    } finally {
      repo.cleanup();
    }
  });
});
