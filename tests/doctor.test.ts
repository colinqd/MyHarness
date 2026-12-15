import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctorCommand, type DoctorCheck } from "@harness/cli/doctor";
import { EXIT } from "@harness/cli/exit";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

function realGit(args: string[], cwd: string): { ok: boolean; output: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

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

const modelsFetch = (async () =>
  new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;

describe("harness doctor", () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createWorkspace();
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace.dir, env });
    execFileSync("git", ["config", "user.name", "doctor-test"], { cwd: workspace.dir, env });
    execFileSync("git", ["config", "user.email", "doctor@example.com"], { cwd: workspace.dir, env });
    writeFileSync(join(workspace.dir, "a.txt"), "a\n");
    execFileSync("git", ["add", "."], { cwd: workspace.dir, env });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: workspace.dir, env });
  });

  afterEach(() => workspace.cleanup());

  it("exits 0 when nothing fails", async () => {
    const env = { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv;
    const result = await capture(() =>
      runDoctorCommand(["--cwd", workspace.dir], {
        cwd: workspace.dir,
        env,
        fetchImpl: modelsFetch,
        nodeVersion: "22.14.0",
      }),
    );

    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toContain("ok    node");
    expect(result.stdout).toContain("0 fail");
    expect(result.stdout).not.toContain("fail  ");
  });

  it("treats a missing key as a warning, not a failure", async () => {
    const result = await capture(() =>
      runDoctorCommand(["--cwd", workspace.dir, "--json"], { cwd: workspace.dir, env: {} as NodeJS.ProcessEnv }),
    );

    expect(result.code).toBe(EXIT.ok);
    const body = JSON.parse(result.stdout.trim()) as {
      checks: DoctorCheck[];
      summary: { ok: number; warn: number; fail: number };
      exitCode: number;
    };
    const key = body.checks.find((check) => check.name === "api-key")!;
    expect(key.status).toBe("warn");
    expect(key.hint).toContain("OPENAI_API_KEY");
    expect(body.checks.find((check) => check.name === "gateway")?.status).toBe("warn");
    expect(body.summary.fail).toBe(0);
    expect(body.exitCode).toBe(EXIT.ok);
  });

  it("fails with advice when git worktrees do not work", async () => {
    const runGit = (args: string[], cwd: string): { ok: boolean; output: string } =>
      args[0] === "worktree" ? { ok: false, output: "fatal: worktrees are disabled here" } : realGit(args, cwd);

    const result = await capture(() =>
      runDoctorCommand(["--cwd", workspace.dir, "--json"], {
        cwd: workspace.dir,
        env: {} as NodeJS.ProcessEnv,
        runGit,
      }),
    );

    expect(result.code).toBe(EXIT.environment);
    const body = JSON.parse(result.stdout.trim()) as {
      checks: DoctorCheck[];
      summary: { fail: number };
      exitCode: number;
    };
    const worktree = body.checks.find((check) => check.name === "worktree")!;
    expect(worktree.status).toBe("fail");
    expect(worktree.detail).toContain("worktrees are disabled");
    expect(worktree.hint).toContain("--workspace");
    expect(body.summary.fail).toBeGreaterThan(0);
    expect(body.exitCode).toBe(EXIT.environment);
  });

  it("prints parseable JSON with one row per check", async () => {
    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key" } as NodeJS.ProcessEnv,
        fetchImpl: modelsFetch,
      }),
    );

    expect(result.stdout.trim().includes("\n")).toBe(false);
    const body = JSON.parse(result.stdout.trim()) as {
      checks: Array<{ name: string; status: string; detail: string }>;
      summary: { ok: number; warn: number; fail: number };
    };
    expect(body.checks.map((check) => check.name)).toEqual([
      "node",
      "git",
      "api-key",
      "gateway",
      "model-price",
      "daemon",
      "worktree",
      "harness-dir",
    ]);
    for (const check of body.checks) {
      expect(["ok", "warn", "fail"]).toContain(check.status);
      expect(check.detail.length).toBeGreaterThan(0);
    }
    expect(body.summary.ok + body.summary.warn + body.summary.fail).toBe(body.checks.length);
    expect(existsSync(join(workspace.dir, ".harness"))).toBe(true);
  });
  it("fails when the gateway denies the account group, not just the model list", async () => {
    const forbidden = (async () =>
      new Response(JSON.stringify({ error: { message: "无权访问 deepseek日卡 分组 (模型列表)" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: forbidden,
      }),
    );

    expect(result.code).toBe(EXIT.environment);
    const body = JSON.parse(result.stdout.trim()) as { checks: DoctorCheck[] };
    const gateway = body.checks.find((check) => check.name === "gateway")!;
    expect(gateway.status).toBe("fail");
    expect(gateway.detail).toContain("账号分组或额度不足");
    expect(gateway.detail).not.toContain("(模型列表)");
    expect(gateway.hint).toContain("账号");
  });

  it("keeps a plain 403 on /models a warning, not a dead network", async () => {
    const forbidden = (async () =>
      new Response(JSON.stringify({ error: { message: "forbidden" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: forbidden,
      }),
    );

    expect(result.code).toBe(EXIT.ok);
    const body = JSON.parse(result.stdout.trim()) as { checks: DoctorCheck[] };
    const gateway = body.checks.find((check) => check.name === "gateway")!;
    expect(gateway.status).toBe("warn");
    expect(gateway.detail).toContain("模型列表不可用");
    expect(gateway.hint).toContain("--model");
  });

  it("fails when the gateway cannot be reached at all", async () => {
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;

    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: offline,
      }),
    );

    expect(result.code).toBe(EXIT.environment);
    const body = JSON.parse(result.stdout.trim()) as { checks: DoctorCheck[] };
    const gateway = body.checks.find((check) => check.name === "gateway")!;
    expect(gateway.status).toBe("fail");
    expect(gateway.detail).toContain("cannot reach");
    expect(gateway.hint).toContain("OPENAI_BASE_URL");
  });

  it("proves a named model with one 1-token completion", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const chatty = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as unknown });
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir, "--model", "deepseek-ai/deepseek-v4.1-flash"], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: chatty,
      }),
    );

    expect(result.code).toBe(EXIT.ok);
    const body = JSON.parse(result.stdout.trim()) as { checks: DoctorCheck[] };
    const gateway = body.checks.find((check) => check.name === "gateway")!;
    expect(gateway.status).toBe("ok");
    expect(gateway.detail).toContain("deepseek-ai/deepseek-v4.1-flash");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://gateway.example/v1/chat/completions");
    expect(calls[0]!.body).toMatchObject({
      model: "deepseek-ai/deepseek-v4.1-flash",
      max_tokens: 1,
      stream: false,
    });
  });

  it("fails a chat probe the token may not use and points at harness models", async () => {
    const forbidden = (async () =>
      new Response(JSON.stringify({ error: { message: "该令牌无权访问模型" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir, "--model", "gpt-4o-mini"], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: forbidden,
      }),
    );

    expect(result.code).toBe(EXIT.environment);
    const body = JSON.parse(result.stdout.trim()) as { checks: DoctorCheck[] };
    const gateway = body.checks.find((check) => check.name === "gateway")!;
    expect(gateway.status).toBe("fail");
    expect(gateway.detail).toContain("HTTP 403");
    expect(gateway.hint).toContain("harness models");
  });

  it("quotes no status code when the gateway returns an empty model list", async () => {
    // A reachable gateway with no models is not an HTTP failure; "HTTP ?" would read
    // like a broken diagnostic.
    const empty = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const result = await capture(() =>
      runDoctorCommand(["--json", "--cwd", workspace.dir], {
        cwd: workspace.dir,
        env: { OPENAI_API_KEY: "test-key", OPENAI_BASE_URL: "https://gateway.example/v1" } as NodeJS.ProcessEnv,
        fetchImpl: empty,
      }),
    );

    const body = JSON.parse(result.stdout.trim()) as { checks: DoctorCheck[] };
    const gateway = body.checks.find((check) => check.name === "gateway")!;
    expect(gateway.detail).toContain("模型列表不可用");
    expect(gateway.detail).not.toContain("?");
  });
});
