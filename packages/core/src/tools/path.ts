import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PathEscapeError } from "../errors.js";
import type { SafetyMode } from "../permissions/safety.js";

export function normalizeWorkspace(workspace: string): string {
  const absolute = resolve(workspace);
  return existsSync(absolute) ? realpathSync.native(absolute) : absolute;
}

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const first = rel.split(sep)[0];
  return first !== "..";
}

function assertInside(root: string, target: string): void {
  if (!isInside(root, target)) throw new PathEscapeError(target);
  if (!existsSync(target)) return;
  const realTarget = realpathSync.native(target);
  if (!isInside(realpathSync.native(root), realTarget)) throw new PathEscapeError(target);
}

/**
 * Resolve a user supplied path against the workspace root and refuse to leave it.
 * Absolute paths are accepted only when they already point inside the workspace.
 */
export function resolveWorkspacePath(workspace: string, input: string): string {
  if (input.includes("\0")) throw new PathEscapeError(input);
  const root = normalizeWorkspace(workspace);
  const target = resolve(root, input);
  assertInside(root, target);
  return target;
}

/** Parent directories are created lazily, so verify the nearest existing ancestor too. */
export function assertWritablePath(workspace: string, target: string): void {
  const root = normalizeWorkspace(workspace);
  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  assertInside(root, probe);
  if (existsSync(target) && statSync(target).isDirectory()) {
    throw new PathEscapeError(`target is a directory: ${target}`);
  }
}

/** Off mode bypasses the workspace jail; the safety policy still protects config/session paths. */
export function resolveToolPath(workspace: string, input: string, safetyMode?: SafetyMode): string {
  if (input.includes("\0")) throw new PathEscapeError(input);
  if (safetyMode === "off") return resolve(workspace, input);
  return resolveWorkspacePath(workspace, input);
}

export function assertToolWritablePath(workspace: string, target: string, safetyMode?: SafetyMode): void {
  if (safetyMode === "off") return;
  assertWritablePath(workspace, target);
}

const PROTECTED_SAFETY_FILES = new Set(["harness.config.json", ".harness/config.json", ".harness/safety.json"]);

/**
 * The safety switch and the append-only audit log are outside every mode, including off.
 * Returns true for paths inside the workspace that must never be written by a tool.
 */
export function isProtectedSafetyTarget(workspace: string, target: string): boolean {
  const root = normalizeWorkspace(workspace);
  const rel = relative(root, target).split(sep).join("/").toLowerCase();
  if (PROTECTED_SAFETY_FILES.has(rel)) return true;
  return rel === ".harness/sessions" || rel.startsWith(".harness/sessions/") || rel === ".harness/audit" || rel.startsWith(".harness/audit/");
}

export function toDisplayPath(workspace: string, target: string): string {
  const root = normalizeWorkspace(workspace);
  const rel = relative(root, target);
  return (rel === "" ? "." : rel).split(sep).join("/");
}

export function joinInside(workspace: string, ...parts: string[]): string {
  const target = resolve(join(workspace, ...parts));
  if (!isInside(normalizeWorkspace(workspace), target)) throw new PathEscapeError(target);
  return target;
}
