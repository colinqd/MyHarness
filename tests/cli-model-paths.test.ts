import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ThreadStore, loadPricing } from "@harness/core";
import { runThreadCommand } from "@harness/cli/thread";
import { runCrewCommand } from "@harness/cli/crew";
import { createWorkspace } from "./helpers.js";

interface FakeRoutes {
  models?: { status?: number; models?: string[]; body?: string };
  chat?: { status?: number; body?: string };
}

function fakeFetch(routes: FakeRoutes): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith("/models")) {
      const models = routes.models?.models ?? ["detected-model"];
      return new Response(routes.models?.body ?? JSON.stringify({ data: models.map((id) => ({ id })) }), {
        status: routes.models?.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }
    const body =
      routes.chat?.body ??
      JSON.stringify({
        choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 2 },
      });
    void init;
    return new Response(body, {
      status: routes.chat?.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function envFor(): NodeJS.ProcessEnv {
  return {
    OPENAI_API_KEY: "fake-key",
    OPENAI_BASE_URL: "https://gateway.test/v1",
  } as NodeJS.ProcessEnv;
}

function threadsIn(workspace: string) {
  const root = join(workspace, ".harness", "threads");
  return new ThreadStore(root, { pricing: loadPricing(workspace) });
}

/** The commands print to stdout; tests only assert on event logs, so silence them. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  try {
    return await run();
  } finally {
    process.stdout.write = write;
  }
}

describe("model resolution on the thread and crew paths", () => {
  it("resolves the detected model once and records it on the thread event", async () => {
    const workspace = createWorkspace();
    try {
      const { fetchImpl, calls } = fakeFetch({});
      const code = await quietly(() =>
        runThreadCommand(["new", "say hi", "--cwd", workspace.dir], { env: envFor(), fetchImpl }),
      );
      expect(code).toBe(0);
      expect(calls.filter((url) => url.endsWith("/models"))).toHaveLength(1);

      const threads = threadsIn(workspace.dir).list();
      expect(threads).toHaveLength(1);
      expect(threads[0]!.model).toBe("detected-model");
      expect(threads[0]!.status).toBe("idle");

      const events = threadsIn(workspace.dir).open(threads[0]!.id).events;
      expect(events.find((event) => event.type === "thread")).toMatchObject({ model: "detected-model" });
      const usage = events.find((event) => event.type === "provider_usage");
      expect(usage).toMatchObject({ type: "provider_usage", model: "detected-model" });
      expect(threads[0]!.cost.tokensByKind.input).toBe(40);
    } finally {
      workspace.cleanup();
    }
  });

  it("uses the same resolution on the crew path", async () => {
    const workspace = createWorkspace();
    try {
      const { fetchImpl, calls } = fakeFetch({});
      const crewEnv = { ...envFor(), OPENAI_API_KEY: "crew-key" } as NodeJS.ProcessEnv;
      const code = await quietly(() =>
        runCrewCommand(["new", "say hi", "--cwd", workspace.dir], { env: crewEnv, fetchImpl }),
      );
      expect(code).toBe(0);

      const threads = threadsIn(workspace.dir).list();
      const crewThread = threads.find((thread) => thread.title.startsWith("crew:"));
      expect(crewThread).toBeDefined();
      expect(crewThread!.model).toBe("detected-model");
      expect(calls.filter((url) => url.endsWith("/models"))).toHaveLength(1);
    } finally {
      workspace.cleanup();
    }
  });

  it("fails the thread on a 403 while keeping the resolved model on the event", async () => {
    const workspace = createWorkspace();
    try {
      const { fetchImpl } = fakeFetch({
        chat: { status: 403, body: "该令牌无权访问模型 detected-model" },
      });
      const code = await quietly(() =>
        runThreadCommand(["new", "say hi", "--cwd", workspace.dir], { env: envFor(), fetchImpl }),
      );
      expect(code).toBe(1);

      const threads = threadsIn(workspace.dir).list();
      expect(threads[0]!.status).toBe("failed");
      expect(threads[0]!.model).toBe("detected-model");

      const events = threadsIn(workspace.dir).open(threads[0]!.id).events;
      const failure = events.find((event) => event.type === "failure");
      expect(failure).toBeDefined();
      expect(String((failure as { error?: string }).error)).toContain("harness models");
      expect(events.find((event) => event.type === "thread")).toMatchObject({ model: "detected-model" });
      expect(events.some((event) => event.type === "failure")).toBe(true);
    } finally {
      workspace.cleanup();
    }
  });

  it("honours --model over detection", async () => {
    const workspace = createWorkspace();
    try {
      const { fetchImpl, calls } = fakeFetch({});
      await quietly(() =>
        runThreadCommand(["new", "say hi", "--model", "chosen-model", "--cwd", workspace.dir], {
          env: envFor(),
          fetchImpl,
        }),
      );
      expect(calls.some((url) => url.endsWith("/models"))).toBe(false);
      const threads = threadsIn(workspace.dir).list();
      expect(threads[0]!.model).toBe("chosen-model");
    } finally {
      workspace.cleanup();
    }
  });
});
