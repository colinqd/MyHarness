import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { HarnessError } from "../errors.js";

export interface WorkspaceSnapshotInfo {
  sourceWorkspace: string;
  sourceCommit: string;
  changedFiles: number;
  untrackedFiles: number;
  snapshotHash: string;
}

const MAX_SNAPSHOT_FILES = 2_000;
const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_SNAPSHOT_BYTES = 100 * 1024 * 1024;

function git(cwd: string, args: string[], input?: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: MAX_TOTAL_SNAPSHOT_BYTES + 20 * 1024 * 1024,
    windowsHide: true,
    ...(input !== undefined ? { input } : {}),
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? ((result.stderr || "").trim() || `exit ${result.status ?? "?"}`);
    throw new HarnessError(`workspace snapshot git ${args[0]} failed: ${detail}`, "workspace_snapshot");
  }
  return result.stdout ?? "";
}

function safeParts(path: string): string[] {
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\\"))) {
    throw new HarnessError(`workspace snapshot contains an unsafe path: ${path}`, "workspace_snapshot");
  }
  return parts;
}

function assertWithin(base: string, target: string, path: string, label: string): void {
  const rel = relative(base, target);
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep)) {
    throw new HarnessError(`workspace snapshot ${label} escapes its root: ${path}`, "workspace_snapshot");
  }
}

function assertSafeParents(root: string, parts: string[], path: string, label: string): void {
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = resolve(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new HarnessError(`workspace snapshot ${label} contains a symlink or non-directory parent: ${path}`, "workspace_snapshot");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
}

function assertSafeTargetLeaf(pathname: string, path: string): void {
  try {
    const stat = lstatSync(pathname);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new HarnessError(`workspace snapshot destination is not a regular file: ${path}`, "workspace_snapshot");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function writeSnapshotFile(
  sourcePath: string,
  targetPath: string,
  path: string,
  hash: ReturnType<typeof createHash>,
): number {
  const stat = lstatSync(sourcePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new HarnessError(`workspace snapshot does not support non-regular files: ${path}`, "workspace_snapshot");
  }
  if (stat.size > MAX_SINGLE_FILE_BYTES) {
    throw new HarnessError(`workspace snapshot file exceeds 20 MiB: ${path}`, "workspace_snapshot");
  }
  const bytes = readFileSync(sourcePath);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, bytes, { mode: stat.mode & 0o777 });
  if (process.platform !== "win32") {
    try { chmodSync(targetPath, stat.mode & 0o777); } catch { /* preserve content if mode bits are unsupported */ }
  }
  hash.update(path);
  hash.update("\0");
  hash.update(bytes);
  return bytes.byteLength;
}

/**
 * Copies the exact working-tree bytes for tracked changes and non-ignored
 * untracked regular files into a fresh worktree. The source checkout is never
 * mutated. Bounded sizes prevent accidental large workspace duplication.
 */
export function captureWorkspaceSnapshot(sourceWorkspace: string, targetWorkspace: string): WorkspaceSnapshotInfo {
  const source = resolve(sourceWorkspace);
  const sourceRoot = resolve(git(source, ["rev-parse", "--show-toplevel"]).trim());
  const target = resolve(targetWorkspace);
  const sourceCommit = git(sourceRoot, ["rev-parse", "HEAD"]).trim();
  const stagedDiff = git(sourceRoot, ["diff", "--cached", "--binary", "HEAD"]);
  const diff = git(sourceRoot, ["diff", "--binary", "HEAD"]);
  const changed = git(sourceRoot, ["diff", "--no-renames", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean);
  const untracked = git(sourceRoot, ["ls-files", "--full-name", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean)
    .filter((path) => !isExcluded(path));

  if (changed.length + untracked.length > MAX_SNAPSHOT_FILES) {
    throw new HarnessError(`workspace snapshot has too many files (${changed.length + untracked.length})`, "workspace_snapshot");
  }

  const hash = createHash("sha256");
  hash.update(sourceCommit);
  hash.update("\0");
  hash.update(stagedDiff);
  hash.update("\\0working-tree\\0");
  hash.update(diff);
  // Apply the source index separately so staged and unstaged state remains distinct.
  if (stagedDiff !== "") git(target, ["apply", "--cached", "--binary", "-"], stagedDiff);
  let totalBytes = 0;

  // Copy tracked changes from the source working tree rather than relying on
  // git apply's checkout filters; this preserves exact LF/CRLF bytes on Windows.
  for (const path of changed) {
    const parts = safeParts(path);
    const sourcePath = resolve(sourceRoot, ...parts);
    const targetPath = resolve(target, ...parts);
    assertWithin(sourceRoot, sourcePath, path, "source path");
    assertWithin(target, targetPath, path, "destination path");
    assertSafeParents(sourceRoot, parts, path, "source path");
    assertSafeParents(target, parts, path, "destination path");

    let sourceStat;
    try {
      sourceStat = lstatSync(sourcePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (existsSync(targetPath)) {
        const targetStat = lstatSync(targetPath);
        if (targetStat.isDirectory()) {
          throw new HarnessError(`workspace snapshot deletion collides with a directory: ${path}`, "workspace_snapshot");
        }
        unlinkSync(targetPath);
      }
      hash.update(path);
      hash.update("\0deleted\0");
      continue;
    }

    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
      throw new HarnessError(`workspace snapshot does not support tracked non-regular files: ${path}`, "workspace_snapshot");
    }
    assertSafeTargetLeaf(targetPath, path);
    const size = writeSnapshotFile(sourcePath, targetPath, path, hash);
    totalBytes += size;
    if (totalBytes > MAX_TOTAL_SNAPSHOT_BYTES) {
      throw new HarnessError("workspace snapshot exceeds 100 MiB", "workspace_snapshot");
    }
  }

  for (const path of untracked) {
    const parts = safeParts(path);
    const sourcePath = resolve(sourceRoot, ...parts);
    const targetPath = resolve(target, ...parts);
    assertWithin(sourceRoot, sourcePath, path, "source path");
    assertWithin(target, targetPath, path, "destination path");
    assertSafeParents(sourceRoot, parts, path, "source path");
    assertSafeParents(target, parts, path, "destination path");
    assertSafeTargetLeaf(targetPath, path);
    const size = writeSnapshotFile(sourcePath, targetPath, path, hash);
    totalBytes += size;
    if (totalBytes > MAX_TOTAL_SNAPSHOT_BYTES) {
      throw new HarnessError("workspace snapshot exceeds 100 MiB", "workspace_snapshot");
    }
  }

  return {
    sourceWorkspace: source,
    sourceCommit,
    changedFiles: changed.length,
    untrackedFiles: untracked.length,
    snapshotHash: hash.digest("hex"),
  };
}

function isExcluded(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return normalized === ".harness" || normalized.startsWith(".harness/") ||
    normalized === ".git" || normalized.startsWith(".git/") ||
    normalized === "node_modules" || normalized.startsWith("node_modules/");
}
