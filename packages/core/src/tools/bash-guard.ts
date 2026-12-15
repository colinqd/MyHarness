import { resolve } from "node:path";

export interface CommandCheck {
  ok: boolean;
  reason?: string;
}

const DENY_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+(-[A-Za-z]*[rf][A-Za-z]*\s+)+(\/|~|\.\.)/, reason: "recursive delete outside a relative path" },
  { pattern: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: "filesystem formatting" },
  { pattern: /\bdd\b[^\n]*\bof=\/(dev|sd|hd)/i, reason: "raw device write" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: "machine power control" },
  { pattern: /\bformat\s+[a-z]:/i, reason: "disk formatting" },
  { pattern: /:?\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bomb" },
  { pattern: />\s*\/dev\/(sd|hd|nvme)/i, reason: "raw device write" },
  { pattern: /\bgit\s+push\b[^\n]*(?:\s-f\b|--force(?!-with-lease))/i, reason: "force push without lease" },
  { pattern: /\bgit\s+(reset\s+--hard|filter-branch|rebase\s+--root)\b/i, reason: "git history rewrite" },
];

const ABSOLUTE_WINDOWS = /(^|[\s"'=,:(/\\])[A-Za-z]:[\\/]/;

const PROTECTED_SAFETY_PATH =
  /(harness\.config\.json|\.harness[\\/](?:config|safety)\.json|\.harness[\\/](?:sessions|audit)(?:[\\/]|$))/i;

/**
 * The safety config and the append-only audit log must not be touched through the shell,
 * even in off mode. This is intentionally a substring match: commands that merely mention
 * these paths are rejected, because proving a command cannot write is not possible statically.
 */
export function touchesProtectedSafetyPath(command: string): boolean {
  return PROTECTED_SAFETY_PATH.test(command);
}
const ABSOLUTE_POSIX = /(^|[\s"'=,:(])\/(?!\/)/m;
const HOME_REFERENCE = /(^|[\s"'=,:(])(~|\$HOME\b|\$\{HOME\}|%USERPROFILE%)/i;

/**
 * M0 static guard. It is deliberately conservative and is NOT a sandbox:
 * it keeps the shell's cwd inside the workspace, rejects obvious escapes and
 * destructive commands, and leaves real isolation to the permission layer plus
 * a future container/landlock backend (see docs/architecture/permissions.md).
 */
export function inspectBashCommand(command: string, workspace: string): CommandCheck {
  if (command.trim() === "") return { ok: false, reason: "empty command" };
  if (command.includes("\0")) return { ok: false, reason: "NUL byte in command" };

  for (const { pattern, reason } of DENY_PATTERNS) {
    if (pattern.test(command)) return { ok: false, reason };
  }

  if (ABSOLUTE_WINDOWS.test(command)) {
    return { ok: false, reason: "absolute Windows paths are not allowed in bash (workspace jail)" };
  }
  if (ABSOLUTE_POSIX.test(command)) {
    return { ok: false, reason: "absolute POSIX paths are not allowed in bash (workspace jail)" };
  }
  if (HOME_REFERENCE.test(command)) {
    return { ok: false, reason: "home directory references are not allowed in bash" };
  }
  if (/(^|[\s"'=,:(/\\])\.\.([\s"'/\\),;|&]|$)/.test(command)) {
    return { ok: false, reason: "parent-directory traversal is not allowed in bash" };
  }

  const cwd = resolve(workspace);
  if (!cwd) return { ok: false, reason: "workspace is not resolved" };
  return { ok: true };
}
