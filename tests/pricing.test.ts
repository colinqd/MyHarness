import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_PRICING, costOf, formatCost, formatPrice, loadPricing } from "@harness/core";
import { runModelsCommand } from "@harness/cli/models";
import { createWorkspace } from "./helpers.js";

const USAGE = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 };

function writePricing(workspace: string, value: unknown): void {
  mkdirSync(join(workspace, ".harness"), { recursive: true });
  writeFileSync(join(workspace, ".harness", "pricing.json"), JSON.stringify(value));
}

function fakeModelsFetch(ids: string[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

describe("pricing ids", () => {
  it("prices the bare and vendor-prefixed deepseek ids the same way", () => {
    expect(BUILTIN_PRICING["deepseek-v4.1-flash"]).toEqual(BUILTIN_PRICING["deepseek-ai/deepseek-v4.1-flash"]);

    const workspace = createWorkspace();
    try {
      const pricing = loadPricing(workspace.dir);
      const bare = costOf(USAGE, "deepseek-v4.1-flash", pricing);
      const prefixed = costOf(USAGE, "deepseek-ai/deepseek-v4.1-flash", pricing);

      expect(bare.dollars).toBeDefined();
      expect(prefixed.dollars).toBe(bare.dollars);
      expect(bare.dollars).toBeCloseTo(0.3 + 1.2 + 0.006, 12);
      expect(formatPrice(pricing.priceFor("deepseek-ai/deepseek-v4.1-flash")!)).toBe(
        "$0.3 in / $1.2 out / $0.006 cached per Mtok",
      );
    } finally {
      workspace.cleanup();
    }
  });

  it("applies aliases from .harness/pricing.json", () => {
    const workspace = createWorkspace();
    try {
      writePricing(workspace.dir, {
        models: { "house-model": { input: 2, output: 8, cached: 0.1 } },
        aliases: {
          "house/model": "house-model",
          "gateway/house-model-v2": "house-model",
          "vendor/deepseek-flash": "deepseek-v4.1-flash",
        },
      });
      const pricing = loadPricing(workspace.dir);

      expect(pricing.priceFor("house/model")).toEqual({ input: 2, output: 8, cached: 0.1 });
      expect(pricing.priceFor("gateway/house-model-v2")).toEqual({ input: 2, output: 8, cached: 0.1 });
      // an alias may point at a builtin id as well
      expect(pricing.priceFor("vendor/deepseek-flash")).toEqual(BUILTIN_PRICING["deepseek-v4.1-flash"]);
      expect(costOf(USAGE, "house/model", pricing).dollars).toBeCloseTo(2 + 8 + 0.1, 12);
    } finally {
      workspace.cleanup();
    }
  });

  it("shows unknown, not zero, for an unpriced model in models and threads", async () => {
    const workspace = createWorkspace();
    try {
      const chunks: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk: string) => {
        chunks.push(String(chunk));
        return true;
      };
      try {
        const code = await runModelsCommand([], {
          fetchImpl: fakeModelsFetch(["deepseek-ai/deepseek-v4.1-flash", "mystery-model"]),
          env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gateway.test/v1" } as NodeJS.ProcessEnv,
          cwd: workspace.dir,
        });
        expect(code).toBe(0);
      } finally {
        process.stdout.write = write;
      }
      const output = chunks.join("");
      expect(output).toContain("deepseek-ai/deepseek-v4.1-flash  $0.3 in / $1.2 out / $0.006 cached per Mtok");
      expect(output).toContain("mystery-model  unknown");

      const pricing = loadPricing(workspace.dir);
      const unknown = costOf(USAGE, "mystery-model", pricing);
      expect(unknown.dollars).toBeUndefined();
      expect(formatCost(unknown)).toContain("unknown");
      expect(formatCost(unknown)).not.toContain("$0");
    } finally {
      workspace.cleanup();
    }
  });
});
