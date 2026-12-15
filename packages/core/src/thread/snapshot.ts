import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { HarnessError } from "../errors.js";

export interface WorkspaceSnapshotInfo {
  sourceWorkspace: string;
  sourceCommit: string;
  changedFiles: number;
  untrackedFiles: number;
  snapshotHash: string;
}

const MAX_UNTRACKED_FILES = 2_000;
const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_UNTRACKED_BYTES = 100 * 1024 * 1024;

function git(cwd: string, args: string[], input?: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    ...(input !== undefined ? { input } : {}),
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr || "").trim() || `exit ${result.status ?? "?"}`;
    throw new HarnessError(`workspace snapshot git ${args[0]} failed: ${detail}`, "workspace_snapshot");
  }
  return result.stdout ?? "";
}

/**
 * Replays tracked working-tree changes and copies non-ignored untracked files
 * from a source checkout into a freshly-created worktree. It never mutates the
 * source checkout. Limits prevent unexpectedly large snapshots.
 */
export function captureWorkspaceSnapshot(sourceWorkspace: string, targetWorkspace: string): WorkspaceSnapshotInfo {
  const source = resolve(sourceWorkspace);
  const target = resolve(targetWorkspace);
  const sourceCommit = git(source, ["rev-parse", "HEAD"]).trim();
  const diff = git(source, ["diff", "--binary", "HEAD"]);
  const changed = git(source, ["diff", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean);
  if (diff !== "") git(target, ["apply", "--binary", "-"], diff);

  const untracked = git(source, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean)
    .filter((path) => !isExcluded(path));
  if (untracked.length > MAX_UNTRACKED_FILES) {
    throw new HarnessError(`workspace snapshot has too many untracked files (${untracked.length})`, "workspace_snapshot");
  }

  const hash = createHash("sha256");
  hash.update(diff);
  let totalBytes = 0;
  for (const path of untracked) {
    const parts = path.split(/[\\/]/);
    if (parts.some((part) => part === "" || part === "." || part === "..")) {
      throw new HarnessError(`workspace snapshot contains an unsafe path: ${path}`, "workspace_snapshot");
    }
    const sourcePath = resolve(source, ...parts);
    const sourceRelative = relative(source, sourcePath);
    if (sourceRelative === "" || sourceRelative.startsWith(".." + sep) || sourceRelative === "..") {
      throw new HarnessError(`workspace snapshot path escapes its source: ${path}`, "workspace_snapshot");
    }
    const stat = lstatSync(sourcePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new HarnessError(`workspace snapshot does not support untracked non-regular files: ${path}`, "workspace_snapshot");
    }
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      throw new HarnessError(`workspace snapshot file exceeds 20 MiB: ${path}`, "workspace_snapshot");
    }
    totalBytes += stat.size;
    if (totalBytes > MAX_TOTAL_UNTRACKED_BYTES) {
      throw new HarnessError("workspace snapshot exceeds 100 MiB of untracked files", "workspace_snapshot");
    }
    const targetPath = resolve(target, ...parts);
    const targetRelative = relative(target, targetPath);
    if (targetRelative === "" || targetRelative.startsWith(".." + sep) || targetRelative === "..") {
      throw new HarnessError(`workspace snapshot destination escapes its worktree: ${path}`, "workspace_snapshot");
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(sourcePath, targetPath);
    if (process.platform !== "win32") {
      try { chmodSync(targetPath, stat.mode & 0o777); } catch { /* preserve content even if mode bits are unsupported */ }
    }
    hash.update(path);
    hash.update("\0");
    hash.update(String(stat.size));
    hash.update("\0");
    hash.update(requireFileBytes(sourcePath));
  }

  return {
    sourceWorkspace: source,
    sourceCommit,
    changedFiles: changed.length,
    untrackedFiles: untracked.length,
    snapshotHash: hash.digest("hex"),
  };
}

function requireFileBytes(path: string): Buffer {
  // Loaded only after the per-file and aggregate size checks above.
  return requireReadFile(path);
}

function isExcluded(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return normalized === ".harness" || normalized.startsWith(".harness/") ||
    normalized === ".git" || normalized.startsWith(".git/") ||
    normalized === "node_modules" || normalized.startsWith("node_modules/");
}

function requireReadFile(path: string): Buffer {
  // Kept as a small helper so the hash includes content, not just filenames.
  return readFileSync(path);
}

import { readFileSync } from "node:fs";
