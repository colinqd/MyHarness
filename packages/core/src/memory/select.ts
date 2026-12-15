import { estimateTextTokens } from "../context/manager.js";
import { matches } from "./store.js";
import type { MemoryEntry } from "./types.js";

export interface SelectMemoriesOptions {
  budgetTokens: number;
  /** Substring filter; matches text or tags. */
  query?: string;
  /** Every tag must be present. */
  tags?: string[];
  limit?: number;
}

export interface MemorySelection {
  entries: MemoryEntry[];
  /** Entries that matched but did not fit in the budget. */
  omitted: number;
  text: string;
  tokens: number;
}

/**
 * Newest-first selection within a token budget. Older entries are dropped first,
 * and the rendered block says how many were dropped so the model (and the log)
 * can tell a truncated memory from an empty one.
 */
export function selectMemories(entries: MemoryEntry[], options: SelectMemoriesOptions): MemorySelection {
  const query = options.query?.trim().toLowerCase();
  const tags = (options.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== "");
  // The input order is the append order from MemoryStore. When two entries share
  // a millisecond timestamp, prefer the later appended entry deterministically.
  const candidates = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => (query ? matches(entry, query) : true))
    .filter(({ entry }) => tags.every((tag) => entry.tags.some((item) => item.toLowerCase() === tag)))
    .sort((a, b) => b.entry.createdAt.localeCompare(a.entry.createdAt) || b.index - a.index)
    .slice(0, options.limit ?? Number.MAX_SAFE_INTEGER)
    .map(({ entry }) => entry);

  const selected: MemoryEntry[] = [];
  let used = 0;
  for (const entry of candidates) {
    const line = renderEntry(entry);
    const tokens = estimateTextTokens(line);
    if (used + tokens > options.budgetTokens) break;
    selected.push(entry);
    used += tokens;
  }
  const omitted = candidates.length - selected.length;
  const blocks = [header(used, options.budgetTokens)];
  for (const entry of selected) blocks.push(renderEntry(entry));
  if (omitted > 0) blocks.push(`(已省略 ${omitted} 条更早的条目 / ${omitted} older entries omitted)`);
  const text = blocks.join("\n");
  return { entries: selected, omitted, text, tokens: estimateTextTokens(text) };
}

/** `- [mem-ab12cd34 2026-12-13] text #tags` — the id and date let the model cite an entry. */
export function renderEntry(entry: MemoryEntry): string {
  const date = entry.createdAt.slice(0, 10);
  const tags = entry.tags.length > 0 ? ` ${entry.tags.map((tag) => `#${tag}`).join(" ")}` : "";
  return `- [${entry.id} ${date}] ${entry.text.replace(/\s+/g, " ").trim()}${tags}`;
}

function header(used: number, budget: number): string {
  return `memory entries (newest first; ${used}/${budget} tokens)`;
}
