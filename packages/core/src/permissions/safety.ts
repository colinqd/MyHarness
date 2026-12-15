import { HarnessError, PathEscapeError } from "../errors.js";
import { inspectBashCommand, touchesProtectedSafetyPath } from "../tools/bash-guard.js";
import { isProtectedSafetyTarget, resolveWorkspacePath } from "../tools/path.js";
import type { PermissionPolicy, PolicyVerdict } from "./policy.js";
import { ruleFor, type ToolRules } from "./rules.js";
import { isSensitiveCommand, isSensitivePath } from "./policy.js";

export type SafetyMode = "strict" | "standard" | "permissive" | "off";

export type SafetyModeSource =
  | "cli"
  | "env"
  | "config"
  | "resume"
  | "interactive"
  | "default";

export const SAFETY_MODES: readonly SafetyMode[] = ["strict", "standard", "permissive", "off"];

const SAFETY_RANK: Record<SafetyMode, number> = {
  strict: 0,
  standard: 1,
  permissive: 2,
  off: 3,
};

export function isSafetyMode(value: unknown): value is SafetyMode {
  return typeof value === "string" && (SAFETY_MODES as readonly string[]).includes(value);
}

export function parseSafetyMode(value: string): SafetyMode {
  const normalized = value.trim().toLowerCase();
  if (isSafetyMode(normalized)) return normalized;
  throw new HarnessError(
    `invalid safety mode: ${value} (expected ${SAFETY_MODES.join("|")})`,
    "config_invalid",
  );
}

export function safetyRank(mode: SafetyMode): number {
  return SAFETY_RANK[mode];
}

/**
 * Subagents may inherit or narrow the parent mode, never escalate it.
 * M0 has no subagents; this is the contract M4 must call.
 */
export function assertSubagentSafety(parent: SafetyMode, requested: SafetyMode): SafetyMode {
  if (safetyRank(requested) > safetyRank(parent)) {
    throw new HarnessError(
      `subagent safety escalation denied: parent=${parent}, requested=${requested}`,
      "safety_escalation",
    );
  }
  return requested;
}

const PATH_TOOLS = new Set(["read", "write", "edit", "list", "glob"]);
const READ_TOOLS = new Set(["read", "list", "glob"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

const DESTRUCTIVE_COMMAND =
  /\brimraf\b|\brm\b[^\n]*\s-[a-z]*[rf][a-z]*\b/i;

const DESTRUCTIVE_WINDOWS =
  /\b(?:del|erase)\b[^\n]*\/[sq]\b|\b(?:rd|rmdir)\b[^\n]*\/s\b|\bremove-item\b[^\n]*(?:-recurse|-force)|\bgit\s+clean\s+-[a-z]*[xfd]/i;

const GIT_HISTORY_COMMAND =
  /\bgit\s+(?:push\b[^\n]*(?:--force(?!-with-lease)|\s-f\b)|reset\s+--hard|filter-branch|rebase\s+--root|reflog\s+expire|gc\b[^\n]*--prune=(?:now|all)|commit\b[^\n]*--amend)\b/i;

const BACKGROUND_COMMAND =
  /(^|[\s&|])(nohup|setsid|crontab|schtasks|systemd-run|pm2|supervisorctl|daemonize|start\s+\/b)\b/i;

const TRAILING_AMPERSAND = /(^|[^&])&\s*$/;

const NETWORK_COMMAND =
  /\b(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|ssh|scp|sftp|telnet|nc|ncat|ftp|gh|git\s+(?:clone|fetch|pull|push)|npm\s+(?:install|i|add|update|view)|pnpm\s+(?:install|add|update)|yarn\s+(?:add|install)|pip\s+(?:install|download)|uv\s+(?:add|pip)|cargo\s+install|go\s+get)\b/i;

/** The safety switch itself and the audit log are outside every mode, including off. */
export function isProtectedSafetyPath(workspace: string, input: string): boolean {
  let target: string;
  try {
    target = resolveWorkspacePath(workspace, input);
  } catch {
    return false;
  }
  return isProtectedSafetyTarget(workspace, target);
}

export function isProtectedSafetyCommand(command: string): boolean {
  return touchesProtectedSafetyPath(command);
}

function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_COMMAND.test(command) || DESTRUCTIVE_WINDOWS.test(command);
}

function isGitHistoryCommand(command: string): boolean {
  return GIT_HISTORY_COMMAND.test(command);
}

function isBackgroundCommand(command: string): boolean {
  return BACKGROUND_COMMAND.test(command) || TRAILING_AMPERSAND.test(command);
}

function isNetworkCommand(command: string): boolean {
  return NETWORK_COMMAND.test(command);
}

/**
 * The four safety modes are one policy with four tables. Hard boundaries that
 * survive every mode (safety config, session audit log) are checked before the
 * mode switch; `off` only disables approval and path/command restrictions, not
 * the audit trail or the switch's own immutability.
 */
export function createSafetyPolicy(options: { mode: SafetyMode; rules?: ToolRules }): PermissionPolicy {
  const mode = options.mode;
  const rules = options.rules;
  return {
    evaluate(request): PolicyVerdict {
      const { tool, input, workspace } = request;
      // Explicit deny rules are evaluated first. Allow rules are evaluated only
      // after immutable safety targets have been protected below.
      if (rules) {
        const denied = ruleFor(tool.name, rules.deny);
        if (denied) return deny("rules.deny", tool.name + " matches the deny rule " + denied);
      }
      const record = (input ?? {}) as Record<string, unknown>;
      const path = typeof record.path === "string" ? record.path : undefined;
      const command = tool.name === "bash" && typeof record.command === "string" ? record.command : undefined;

      if (path !== undefined && WRITE_TOOLS.has(tool.name) && isProtectedSafetyPath(workspace, path)) {
        return deny("safety.immutable", "writing the safety config or session audit log is not allowed");
      }
      if (command !== undefined && isProtectedSafetyCommand(command)) {
        return deny("safety.immutable", "commands that touch the safety config or session audit log are not allowed");
      }

      // Explicit allow rules may skip the mode table, but never the immutable
      // safety-config and session-audit boundaries above.
      if (rules) {
        const allowed = ruleFor(tool.name, rules.allow);
        if (allowed) return allow("rules.allow", tool.name + " matches the allow rule " + allowed);
      }

      if (mode === "off") {
        return allow("safety.off", "safety off: approvals and path/command restrictions disabled");
      }

      if (command !== undefined) return evaluateBash(mode, workspace, command);
      if (path !== undefined && PATH_TOOLS.has(tool.name)) return evaluatePath(mode, tool.name, workspace, path);

      if (tool.risk === "low") return allow("safety.read", "read-only tool");
      if (mode === "permissive") return allow("safety.permissive", "permissive mode");
      return ask("safety.exec", `${tool.risk} risk tool requires approval under ${mode}`);
    },
  };
}

function evaluatePath(mode: SafetyMode, toolName: string, workspace: string, path: string): PolicyVerdict {
  let target: string;
  try {
    target = resolveWorkspacePath(workspace, path);
  } catch (error) {
    if (!(error instanceof PathEscapeError)) throw error;
    return mode === "permissive"
      ? ask("safety.path.outside", "outside workspace requires approval in permissive mode")
      : deny("safety.path.outside", "path escapes workspace root");
  }

  if (isSensitivePath(target)) {
    if (READ_TOOLS.has(toolName) && mode !== "permissive") {
      return deny("safety.credential", "credential paths are denied");
    }
    return ask("safety.credential", `credential path requires approval under ${mode}`);
  }

  if (READ_TOOLS.has(toolName)) return allow("safety.read", "read-only workspace access");
  if (mode === "permissive") return allow("safety.permissive", "workspace write allowed in permissive mode");
  return ask("safety.write", `write requires approval under ${mode}`);
}

function evaluateBash(mode: SafetyMode, workspace: string, command: string): PolicyVerdict {
  const guard = inspectBashCommand(command, workspace);
  if (!guard.ok) {
    return mode === "permissive"
      ? ask("safety.hard_deny", `hard-deny command requires approval: ${guard.reason ?? "rejected"}`)
      : deny("safety.hard_deny", `command denied: ${guard.reason ?? "static guard"}`);
  }

  if (isSensitiveCommand(command)) {
    return mode === "permissive"
      ? ask("safety.credential", "credential reference requires approval in permissive mode")
      : deny("safety.credential", "credential path references are denied");
  }

  if (isGitHistoryCommand(command)) {
    return mode === "permissive"
      ? ask("safety.git_history", "git history rewrite requires approval in permissive mode")
      : deny("safety.git_history", "git history rewrite is denied");
  }

  if (isDestructiveCommand(command)) {
    return mode === "permissive"
      ? ask("safety.destructive", "destructive delete requires approval in permissive mode")
      : deny("safety.destructive", "destructive delete is denied");
  }

  if (isBackgroundCommand(command)) {
    return mode === "permissive"
      ? ask("safety.background", "background/persistent command requires approval in permissive mode")
      : deny("safety.background", "background/persistent commands are denied");
  }

  if (isNetworkCommand(command)) {
    if (mode === "strict") return deny("safety.network", "network is disabled in strict mode");
    if (mode === "permissive") return allow("safety.permissive", "network command allowed in permissive mode");
    return ask("safety.network", "network command requires approval in standard mode");
  }

  if (mode === "permissive") return allow("safety.permissive", "routine command allowed in permissive mode");
  return ask("safety.exec", `command execution requires approval under ${mode}`);
}

function allow(ruleId: string, reason: string): PolicyVerdict {
  return { decision: "allow", reason, ruleId };
}

function ask(ruleId: string, reason: string): PolicyVerdict {
  return { decision: "ask", reason, ruleId };
}

function deny(ruleId: string, reason: string): PolicyVerdict {
  return { decision: "deny", reason, ruleId };
}
