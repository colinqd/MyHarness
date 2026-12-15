import type { SafetyMode, SafetyModeSource } from "../permissions/safety.js";
import type { CrewReport } from "../crew/types.js";
import type { SubagentReport } from "../subagents/types.js";
import type { ContentBlock, Message, RiskLevel, TurnEndReason, Usage } from "../types.js";

export const SESSION_FORMAT_VERSION = 1 as const;

export interface SessionEventBase {
  seq: number;
  at: string;
}

export interface SessionStartEvent extends SessionEventBase {
  type: "session";
  v: typeof SESSION_FORMAT_VERSION;
  id: string;
  workspace: string;
  provider: string;
  model: string;
  parentId?: string;
  safetyMode?: SafetyMode;
}

export interface SafetyModeChangedEvent extends SessionEventBase {
  type: "safety_mode_changed";
  from: SafetyMode | null;
  to: SafetyMode;
  source: SafetyModeSource;
}

export interface SubagentSpawnedEvent extends SessionEventBase {
  type: "subagent_spawned";
  subagentId: string;
  childSessionId: string;
  task: string;
  doneCriteria: string[];
  scopeOut?: string[];
  maxSteps: number;
  depth: number;
}

export interface SubagentReportEvent extends SessionEventBase {
  type: "subagent_report";
  subagentId: string;
  childSessionId: string;
  report: SubagentReport;
  failed?: boolean;
}

export interface CrewSpawnedEvent extends SessionEventBase {
  type: "crew_spawned";
  threadId: string;
  goal: string;
  doneCriteria: string[];
  scopeOut?: string[];
  depth: number;
  owner?: string;
  ownerLeaseUntil?: string;
}

export interface CrewReportEvent extends SessionEventBase {
  type: "crew_report";
  threadId: string;
  report: CrewReport;
  failed?: boolean;
}

export interface CrewDecisionEvent extends SessionEventBase {
  type: "crew_decision";
  threadId: string;
  askTitle: string;
  decision: string;
  by: "parent" | "user";
  rationale?: string;
}

export interface CrewAskRejectedEvent extends SessionEventBase {
  type: "crew_ask_rejected";
  threadId: string;
  askTitle: string;
  reason: string;
  by: "parent" | "user";
}

export interface GateApprovedEvent extends SessionEventBase {
  type: "gate_approved";
  branch: string;
  sha: string;
  approver: string;
  approvedAt: string;
  expiresAt: string;
}

export interface GateMergedEvent extends SessionEventBase {
  type: "gate_merged";
  branch: string;
  base: string;
  sha: string;
  approver: string;
  approvedAt: string;
  checks: Array<{ name: string; ok: boolean }>;
}

export interface InstructionLoadedEvent extends SessionEventBase {
  type: "instruction_loaded";
  sources: string[];
  skipped: string[];
  tokens: number;
  budgetTokens: number;
  truncated: boolean;
}

export interface CrewOwnerChangedEvent extends SessionEventBase {
  type: "crew_owner_changed";
  threadId: string;
  from?: string;
  to: string;
  by?: string;
  reason?: string;
  leaseUntil?: string;
}

export interface CrewOwnerRenewedEvent extends SessionEventBase {
  type: "crew_owner_renewed";
  threadId: string;
  owner: string;
  leaseUntil: string;
}

export interface CrewOwnerReleasedEvent extends SessionEventBase {
  type: "crew_owner_released";
  threadId: string;
  from: string;
  reason: string;
}

export interface CrewAskExpiredEvent extends SessionEventBase {
  type: "crew_ask_expired";
  threadId: string;
  askTitle: string;
  expiresAt: string;
}

export interface CrewAskEscalatedEvent extends SessionEventBase {
  type: "crew_ask_escalated";
  threadId: string;
  askTitle: string;
  reason: string;
  by: "parent" | "user";
}

export interface UserMessageEvent extends SessionEventBase {
  type: "user_message";
  text: string;
}

export interface AssistantMessageEvent extends SessionEventBase {
  type: "assistant_message";
  blocks: ContentBlock[];
  usage?: Usage;
  provider?: string;
  model?: string;
}

export interface ToolResultEvent extends SessionEventBase {
  type: "tool_result";
  callId: string;
  name: string;
  ok: boolean;
  content: string;
  durationMs?: number;
}

export interface PermissionAskedEvent extends SessionEventBase {
  type: "permission_asked";
  callId: string;
  tool: string;
  risk: RiskLevel;
  target?: string;
}

export interface PermissionEvent extends SessionEventBase {
  type: "permission";
  callId: string;
  tool: string;
  decision: "allow" | "ask" | "deny";
  allowed: boolean;
  reason: string;
  ruleId?: string;
  approver?: "policy" | "user" | "none";
  approvalTimedOut?: boolean;
  target?: string;
}

export interface ProviderRetryEvent extends SessionEventBase {
  type: "provider_retry";
  attempt: number;
  reason: string;
  waitMs: number;
  status?: number;
}

export interface CompactionEvent extends SessionEventBase {
  type: "compaction";
  droppedMessages: number;
  elidedToolResults: number;
  estimatedTokens: number;
}

export interface TurnEndEvent extends SessionEventBase {
  type: "turn_end";
  reason: TurnEndReason;
}

export interface ErrorEvent extends SessionEventBase {
  type: "error";
  message: string;
  code?: string;
}

/** A tool call a hook refused; the verdict is as hard as a policy deny. */
export interface HookDeniedEvent extends SessionEventBase {
  type: "hook_denied";
  hook: string;
  tool: string;
  reason: string;
}

/** Every hook run leaves an audit, including the ones that only rewrote input. */
export interface HookEventRecord extends SessionEventBase {
  type: "hook_event";
  hook: string;
  event: "preToolUse" | "postToolUse" | "userPrompt";
  outcome: "ok" | "deny" | "error" | "timeout";
  ms: number;
  reason?: string;
  failOpen?: boolean;
}

export type SessionEvent =
  | SessionStartEvent
  | SafetyModeChangedEvent
  | SubagentSpawnedEvent
  | SubagentReportEvent
  | CrewSpawnedEvent
  | CrewReportEvent
  | CrewDecisionEvent
  | CrewAskRejectedEvent
  | CrewAskEscalatedEvent
  | CrewOwnerChangedEvent
  | CrewOwnerRenewedEvent
  | CrewOwnerReleasedEvent
  | CrewAskExpiredEvent
  | InstructionLoadedEvent
  | GateMergedEvent
  | GateApprovedEvent
  | UserMessageEvent
  | AssistantMessageEvent
  | ToolResultEvent
  | PermissionAskedEvent
  | PermissionEvent
  | ProviderRetryEvent
  | CompactionEvent
  | TurnEndEvent
  | ErrorEvent
  | HookDeniedEvent
  | HookEventRecord;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type SessionEventInput = DistributiveOmit<SessionEvent, "seq" | "at">;

export function isSessionStart(event: SessionEvent): event is SessionStartEvent {
  return event.type === "session";
}

export function parseSessionLine(line: string): SessionEvent | undefined {
  if (line.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string" || typeof record.seq !== "number" || typeof record.at !== "string") {
    return undefined;
  }
  switch (record.type) {
    case "session":
    case "safety_mode_changed":
    case "subagent_spawned":
    case "subagent_report":
    case "crew_spawned":
    case "crew_report":
    case "crew_decision":
    case "crew_ask_rejected":
    case "crew_ask_escalated":
    case "crew_owner_changed":
    case "crew_owner_renewed":
    case "crew_owner_released":
    case "crew_ask_expired":
    case "instruction_loaded":
    case "gate_merged":
    case "gate_approved":
    case "user_message":
    case "assistant_message":
    case "tool_result":
    case "permission_asked":
    case "permission":
    case "provider_retry":
    case "compaction":
    case "turn_end":
    case "error":
    case "hook_denied":
    case "hook_event":
      return value as SessionEvent;
    default:
      return undefined;
  }
}

export interface SessionFileContents {
  events: SessionEvent[];
  skippedLines: number;
}

export function parseSessionFile(content: string): SessionFileContents {
  const events: SessionEvent[] = [];
  let skippedLines = 0;
  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const event = parseSessionLine(line);
    if (event) events.push(event);
    else skippedLines += 1;
  }
  return { events, skippedLines };
}

/** Fold the event stream into the provider-neutral message history. */
export function eventsToMessages(events: SessionEvent[]): Message[] {
  const messages: Message[] = [];
  for (const event of events) {
    switch (event.type) {
      case "user_message":
        messages.push({ role: "user", content: event.text });
        break;
      case "assistant_message":
        messages.push({ role: "assistant", content: event.blocks });
        break;
      case "tool_result":
        messages.push({
          role: "tool",
          toolCallId: event.callId,
          name: event.name,
          content: event.content,
          ...(event.ok ? {} : { isError: true }),
        });
        break;
      default:
        break;
    }
  }
  return messages;
}

export function totalUsage(events: SessionEvent[]): Usage {
  const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const event of events) {
    if (event.type !== "assistant_message" || !event.usage) continue;
    total.inputTokens += event.usage.inputTokens;
    total.outputTokens += event.usage.outputTokens;
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + (event.usage.cacheReadTokens ?? 0);
    total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + (event.usage.cacheWriteTokens ?? 0);
  }
  return total;
}
