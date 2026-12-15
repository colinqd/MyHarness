import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThreadRuntime } from "@harness/core";
import { runAutoCommand } from "@harness/cli/automations";
import { runCrewCommand } from "@harness/cli/crew";
import { EXIT, exitCodeFor } from "@harness/cli/exit";
import { runGateCommand } from "@harness/cli/gate";
import { runMemoryCommand } from "@harness/cli/memory";
import { runModelsCommand } from "@harness/cli/models";
import { runThreadCommand } from "@harness/cli/thread";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

async function capture(run: () => Promise<number>): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: string) => {
    out.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk: string) => {
    err.push(String(chunk));
    return true;
  };
  try {
    const code = await run();
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

function jsonOf<T>(text: string): T {
  const trimmed = text.trim();
  expect(trimmed.includes("\n")).toBe(false);
  return JSON.parse(trimmed) as T;
}

describe("--json and exit codes", () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(() => workspace.cleanup());

  it("prints one parseable JSON line for every list command", async () => {
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
    runtime.createThread({
      title: "json thread",
      task: { goal: "say hi", completionCriteria: ["a line"] },
      runner: async () => ({ conclusion: "hi" }),
    });
    await runtime.whenIdle();
    await runMemoryCommand(["add", "prefer pnpm 10", "--tag", "tooling", "--cwd", workspace.dir]);

    const threads = await capture(() => runThreadCommand(["list", "--json", "--cwd", workspace.dir]));
    expect(threads.code).toBe(EXIT.ok);
    const threadBody = jsonOf<{
      threads: Array<Record<string, unknown>>;
      total: { cost: unknown; text: string };
    }>(threads.stdout);
    expect(threadBody.threads).toHaveLength(1);
    expect(Object.keys(threadBody.threads[0]!).sort()).toEqual(
      ["cost", "costText", "events", "id", "model", "status", "title", "updatedAt", "workspace", "workspaceKind"].sort(),
    );
    expect(threadBody.threads[0]!.title).toBe("json thread");
    expect(typeof threadBody.total.text).toBe("string");

    const memory = await capture(() => runMemoryCommand(["list", "--json", "--cwd", workspace.dir]));
    expect(memory.code).toBe(EXIT.ok);
    const memoryBody = jsonOf<{ entries: Array<Record<string, unknown>>; path: string }>(memory.stdout);
    expect(memoryBody.entries).toHaveLength(1);
    expect(Object.keys(memoryBody.entries[0]!).sort()).toEqual(
      ["createdAt", "id", "source", "tags", "text"].sort(),
    );
    expect(memoryBody.path).toContain("entries.jsonl");

    await capture(() => runAutoCommand(["add", "nightly", "--every", "30m", "--cwd", workspace.dir]));
    const automations = await capture(() => runAutoCommand(["list", "--json", "--cwd", workspace.dir]));
    expect(automations.code).toBe(EXIT.ok);
    const autoBody = jsonOf<{ automations: Array<Record<string, unknown>> }>(automations.stdout);
    expect(autoBody.automations).toHaveLength(1);
    expect(Object.keys(autoBody.automations[0]!).sort()).toEqual(
      ["enabled", "id", "nextRunAt", "prompt", "spec"].sort(),
    );

    const models = await capture(() =>
      runModelsCommand(["--json"], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }, { id: "unpriced-model" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      }),
    );
    expect(models.code).toBe(EXIT.ok);
    const modelBody = jsonOf<{ gateway: string; models: Array<{ id: string; price: string | null }>; count: number }>(
      models.stdout,
    );
    expect(modelBody.gateway).toBe("https://gateway.example/v1");
    expect(modelBody.count).toBe(2);
    expect(modelBody.models.map((model) => model.id)).toEqual(["deepseek-v4.1-flash", "unpriced-model"]);
    expect(modelBody.models[0]!.price).not.toBeNull();
    expect(modelBody.models[1]!.price).toBeNull();

    const crew = await capture(() =>
      runCrewCommand(["new", "say hi", "--json", "--cwd", workspace.dir], {
        env: { HARNESS_FORCE_MOCK: "1" } as NodeJS.ProcessEnv,
      }),
    );
    expect(crew.code).toBe(EXIT.ok);
    const crewBody = jsonOf<{ threadId: string; failed: boolean; conclusion: string; costText: string }>(crew.stdout);
    expect(crewBody.failed).toBe(false);
    expect(crewBody.threadId).toMatch(/^th-/);
    expect(typeof crewBody.conclusion).toBe("string");
    expect(crewBody.costText).toContain("tok");
  });

  it("maps the four outcomes to 0, 1, 2 and 3", async () => {
    const ok = await capture(() => runMemoryCommand(["list", "--json", "--cwd", workspace.dir]));
    expect(ok.code).toBe(EXIT.ok);

    const usage = await capture(() => runThreadCommand(["bogus"]));
    expect(usage.code).toBe(EXIT.usage);

    const environment = await capture(() => runModelsCommand([], { env: {} as NodeJS.ProcessEnv }));
    expect(environment.code).toBe(EXIT.environment);

    const repo = mkdtempSync(join(tmpdir(), "harness-exit-"));
    try {
      const config = join(repo, "gitconfig");
      writeFileSync(
        config,
        ["[user]", "\tname = harness-test", "\temail = test@example.com", "[init]", "\tdefaultBranch = main", ""].join("\n"),
      );
      const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
      git("init", "-q");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "feature");
      writeFileSync(join(repo, "b.txt"), "b\n");
      git("add", ".");
      git("commit", "-q", "-m", "feature");

      const sha = git("rev-parse", "HEAD");
      await capture(() => runGateCommand(["approve", sha, "--branch", "feature", "--cwd", repo]));
      const failed = await capture(() =>
        runGateCommand(["merge", "feature", "--cwd", repo, "--check", 'build=node -e "process.exit(1)"']),
      );
      expect(failed.code).toBe(EXIT.task);
      expect(failed.stderr).toContain("checks failed");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("prints a usage error without a stack trace", async () => {
    const usage = await capture(() => runThreadCommand(["--nope"]));
    expect(usage.code).toBe(EXIT.usage);
    expect(usage.stderr).toMatch(/unknown (option|thread command)/);
    expect(usage.stderr).not.toMatch(/\n\s+at /);
    expect(usage.stderr).not.toContain("TypeError");
    expect(usage.stdout).toBe("");
  });

  it("tells you what to do about an environment error", async () => {
    const environment = await capture(() => runModelsCommand([], { env: {} as NodeJS.ProcessEnv }));
    expect(environment.code).toBe(EXIT.environment);
    expect(environment.stderr).toContain("OPENAI_API_KEY");
    expect(environment.stderr).toContain("export OPENAI_API_KEY");
    expect(environment.stderr).not.toMatch(/\n\s+at /);
    expect(environment.stdout).toBe("");
  });

  it("classifies provider and network failures as environment errors", () => {
    expect(exitCodeFor({ code: "provider_timeout", message: "timed out" })).toBe(EXIT.environment);
    expect(exitCodeFor(new Error("fetch failed"))).toBe(EXIT.environment);
    expect(exitCodeFor(new Error("boom"))).toBe(EXIT.task);
    expect(exitCodeFor({ code: "thread_not_found", message: "no such thread" })).toBe(EXIT.task);
  });
});
