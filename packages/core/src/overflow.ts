import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { isInside, normalizeWorkspace } from "./tools/path.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface OverflowRetentionOptions {
  /** Delete spill files older than this age. Default: 30 days. */
  retentionMs?: number;
  /** Start quota pruning above this total size. Default: 100 MiB. */
  maxBytes?: number;
  /** Quota pruning stops at or below this size. Default: 80 MiB. */
  targetBytes?: number;
  /** Start quota pruning above this file count. Default: 1,000. */
  maxFiles?: number;
  /** Quota pruning stops at or below this count. Default: 800. */
  targetFiles?: number;
  now?: number;
}

export interface OverflowPruneResult {
  removedFiles: number;
  removedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
  skippedReason?: string;
  errors?: string[];
}

interface SpillFile {
  path: string;
  size: number;
  mtimeMs: number;
}

const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_RETENTION_MS = 30 * DAY_MS;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_TARGET_BYTES = 80 * 1024 * 1024;
const DEFAULT_MAX_FILES = 1_000;
const DEFAULT_TARGET_FILES = 800;

/**
 * Prune only regular spill files in one session's overflow directory.
 * Symlinked directories and files are never followed or removed.
 */
export function pruneOverflowDirectory(
  workspace: string,
  sessionId: string,
  options: OverflowRetentionOptions = {},
): OverflowPruneResult {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("invalid overflow session id");
  }

  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const targetBytes = options.targetBytes ?? DEFAULT_TARGET_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const targetFiles = options.targetFiles ?? DEFAULT_TARGET_FILES;
  const now = options.now ?? Date.now();

  if (
    !Number.isFinite(retentionMs) || retentionMs < 0 ||
    !Number.isFinite(maxBytes) || maxBytes <= 0 ||
    !Number.isFinite(targetBytes) || targetBytes < 0 || targetBytes > maxBytes ||
    !Number.isInteger(maxFiles) || maxFiles < 1 ||
    !Number.isInteger(targetFiles) || targetFiles < 0 || targetFiles > maxFiles ||
    !Number.isFinite(now)
  ) {
    throw new RangeError("invalid overflow retention policy");
  }

  const root = normalizeWorkspace(workspace);
  const directory = resolve(root, ".harness", "overflow", sessionId);
  if (!isInside(root, directory)) {
    return emptyResult("overflow directory escapes the workspace");
  }
  if (!existsSync(directory)) return emptyResult();

  try {
    const directoryStat = lstatSync(directory);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      return emptyResult("overflow directory is not a real directory");
    }
    const realDirectory = resolve(realpathSync.native(directory));
    if (normalizePath(realDirectory) !== normalizePath(directory)) {
      return emptyResult("overflow directory resolves outside its expected workspace path");
    }
  } catch (error) {
    return emptyResult(error instanceof Error ? error.message : String(error));
  }

  const files: SpillFile[] = [];
  const errors: string[] = [];
  let removedFiles = 0;
  let removedBytes = 0;

  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    return emptyResult(error instanceof Error ? error.message : String(error));
  }

  for (const name of names) {
    if (!name.endsWith(".log") || name.includes("/") || name.includes("\\")) continue;
    const path = resolve(directory, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      files.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch (error) {
      errors.push(`could not inspect ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let remainingBytes = files.reduce((total, file) => total + file.size, 0);
  const remove = (file: SpillFile): boolean => {
    try {
      unlinkSync(file.path);
      removedFiles += 1;
      removedBytes += file.size;
      remainingBytes -= file.size;
      const index = files.indexOf(file);
      if (index >= 0) files.splice(index, 1);
      return true;
    } catch (error) {
      errors.push(`could not remove ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const cutoff = now - retentionMs;
  for (const file of [...files].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (file.mtimeMs < cutoff) remove(file);
  }

  if (remainingBytes > maxBytes || files.length > maxFiles) {
    const oldestFirst = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of oldestFirst) {
      if (remainingBytes <= targetBytes && files.length <= targetFiles) break;
      remove(file);
    }
  }

  return {
    removedFiles,
    removedBytes,
    remainingFiles: files.length,
    remainingBytes,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function emptyResult(skippedReason?: string): OverflowPruneResult {
  return {
    removedFiles: 0,
    removedBytes: 0,
    remainingFiles: 0,
    remainingBytes: 0,
    ...(skippedReason ? { skippedReason } : {}),
  };
}

function normalizePath(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
