import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_BUDGET,
  MemoryStore,
  loadInstructions,
  selectMemories,
  type MemoryEntry,
} from "@harness/core";
import { runMemoryCommand } from "@harness/cli/memory";
import { createWorkspace } from "./helpers.js";

function entry(id: string, text: string, tags: string[] = [], createdAt = "2026-01-01T00:00:00.000Z"): MemoryEntry {
  return { id, text, tags, createdAt, source: "test" };
}

describe("memory store and CLI", () => {
  it("adds, lists, searches and forgets entries", async () => {
    const workspace = createWorkspace();
    try {
      const store = MemoryStore.inWorkspace(workspace.dir);
      const added = store.add({ text: "prefer pnpm 10.18.3", tags: ["tooling"], now: new Date("2026-02-01T00:00:00Z") });
      expect(added.id).toMatch(/^mem-[0-9a-f]{8}$/);
      store.add({ text: "always answer in Chinese", tags: ["style"], now: new Date("2026-02-02T00:00:00Z") });

      expect(store.list().map((item) => item.text)).toEqual(["prefer pnpm 10.18.3", "always answer in Chinese"]);
      expect(store.search("chinese").map((item) => item.id)).toHaveLength(1);
      expect(store.search("tooling").map((item) => item.id)).toEqual([added.id]);

      const code = await smuggle(() => runMemoryCommand(["list"], { cwd: workspace.dir }));
      expect(code.code).toBe(0);
      expect(code.output).toContain("[mem-");
      expect(code.output).toContain("prefer pnpm 10.18.3");

      expect(store.forget(added.id)).toBe(true);
      expect(store.list().map((item) => item.text)).toEqual(["always answer in Chinese"]);
      expect(store.forget(added.id)).toBe(false);
    } finally {
      workspace.cleanup();
    }
  });

  it("filters by tag", async () => {
    const workspace = createWorkspace();
    try {
      const store = MemoryStore.inWorkspace(workspace.dir);
      const sameMillisecond = new Date("2026-02-01T00:00:00.000Z");
      store.add({ text: "one", tags: ["alpha", "shared"], now: sameMillisecond });
      store.add({ text: "two", tags: ["beta"], now: sameMillisecond });
      store.add({ text: "three", tags: ["shared"], now: sameMillisecond });

      expect(store.byTag("shared").map((item) => item.text)).toEqual(["one", "three"]);
      const listed = await smuggle(() => runMemoryCommand(["list", "--tag", "beta"], { cwd: workspace.dir }));
      expect(listed.output).toContain("two");
      expect(listed.output).not.toContain("one");

      const selected = selectMemories(store.list(), {
        budgetTokens: 200,
        tags: ["shared"],
      });
      expect(selected.entries.map((item) => item.text)).toEqual(["three", "one"]);
    } finally {
      workspace.cleanup();
    }
  });
});

describe("memory as an instruction layer", () => {
  it("injects memory below session instructions and above project AGENTS.md", () => {
    const workspace = createWorkspace();
    try {
      const loaded = loadInstructions({
        workspace: workspace.dir,
        sessionInstructions: ["session rule wins"],
        memory: { entries: [entry("mem-0000aaaa", "memory rule applies", ["style"])] },
        budgetTokens: 2_000,
      });
      const labels = loaded.layers.map((layer) => layer.label);
      expect(labels[0]).toContain("session instructions");
      expect(labels[1]).toContain("memory (1 entries)");
      expect(loaded.layers[1]!.source).toBe("memory");
      expect(loaded.layers[1]!.content).toContain("[mem-0000aaaa 2026-01-01] memory rule applies #style");
      expect(labels.indexOf("project AGENTS.md")).toBe(-1);
    } finally {
      workspace.cleanup();
    }
  });

  it("truncates to the budget and annotates how many entries were dropped", () => {
    const entries = Array.from({ length: 30 }, (_, index) =>
      entry(
        `mem-${String(index).padStart(8, "0")}`,
        `older preference number ${index} with a reasonably long sentence to spend tokens`,
        [],
        new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
      ),
    );
    const selection = selectMemories(entries, { budgetTokens: 120 });

    expect(selection.entries.length).toBeGreaterThan(0);
    expect(selection.entries.length).toBeLessThan(entries.length);
    expect(selection.omitted).toBe(entries.length - selection.entries.length);
    expect(selection.text).toContain(`已省略 ${selection.omitted} 条更早的条目`);
    // newest first
    expect(selection.entries[0]!.id).toBe("mem-00000029");

    const empty = selectMemories(entries, { budgetTokens: 1 });
    expect(empty.entries).toHaveLength(0);
    expect(empty.omitted).toBe(entries.length);
    expect(DEFAULT_MEMORY_BUDGET).toBeGreaterThan(120);
  });

  it("skips corrupt lines instead of failing", () => {
    const workspace = createWorkspace();
    try {
      const store = MemoryStore.inWorkspace(workspace.dir);
      store.add({ text: "good entry", tags: ["ok"] });
      mkdirSync(join(workspace.dir, ".harness", "memory"), { recursive: true });
      appendFileSync(store.path, '{"id": "broken", "text": \n', "utf8");
      appendFileSync(store.path, JSON.stringify({ id: "no-text" }) + "\n", "utf8");

      const entries = store.list();
      expect(entries.map((item) => item.text)).toEqual(["good entry"]);

      const loaded = loadInstructions({ workspace: workspace.dir, memory: { entries } });
      expect(loaded.layers.some((layer) => layer.source === "memory")).toBe(true);

      // the raw file still has the broken lines, so a later add must not choke either
      store.add({ text: "after corruption" });
      expect(store.list().map((item) => item.text)).toEqual(["good entry", "after corruption"]);
      expect(readFileSync(store.path, "utf8")).toContain("after corruption");
    } finally {
      workspace.cleanup();
    }
  });
});

async function smuggle(run: () => Promise<number>): Promise<{ code: number; output: string }> {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  // @ts-expect-error - test-only stub of the stream writer
  process.stdout.write = (chunk: string) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const code = await run();
    return { code, output: chunks.join("") };
  } finally {
    process.stdout.write = write;
  }
}
