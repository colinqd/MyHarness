export const VERSION = "0.1.0";

export * from "./types.js";
export * from "./errors.js";
export * from "./config.js";
export { Agent, type AgentOptions, type TurnResult } from "./agent/agent.js";
export {
  RestrictedDirectBackend,
  BwrapBackend,
  WindowsJobObjectBackend,
  SandboxManager,
  SandboxPolicyError,
  createDefaultSandboxBackend,
  SandboxViolationError,
  truncateUtf8,
  type RestrictedDirectBackendOptions,
  type SandboxBackend,
  type SandboxCapabilities,
  type SandboxEnforcement,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxNetworkMode,
} from "./sandbox/index.js";
export { ContextManager, estimateTokens, estimateTextTokens, type ContextFit, type ContextManagerOptions } from "./context/manager.js";
export { ToolRegistry, type ToolRegistryOptions } from "./tools/registry.js";
export {
  bashTool,
  createDefaultRegistry,
  editTool,
  globTool,
  inspectBashCommand,
  isInside,
  isProtectedSafetyTarget,
  listTool,
  normalizeWorkspace,
  readTool,
  resolveToolPath,
  resolveWorkspacePath,
  runShellCommand,
  assertToolWritablePath,
  toDisplayPath,
  touchesProtectedSafetyPath,
  writeTool,
} from "./tools/index.js";
export { MockProvider, type MockProviderOptions, type MockTurn } from "./providers/mock.js";
export {
  OpenAIProvider,
  ProviderStreamError,
  toOpenAIMessage,
  type OpenAIProviderOptions,
} from "./providers/openai.js";
export { SseDecoder } from "./providers/sse.js";
export {
  EMPTY_COST,
  addCost,
  costSchema,
  formatCost,
  formatDollars,
  sumCosts,
  tokensOf,
  type CostInfo,
  type TokensByKind,
} from "./cost.js";
export {
  BUILTIN_PRICING,
  PRICING_FILE,
  costOf,
  dollarsFor,
  formatPrice,
  loadPricing,
  withPrice,
  type ModelPrice,
  type PriceTable,
} from "./pricing.js";
export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_POLICY,
  DEFAULT_TIMEOUT_MS,
  backoffDelayMs,
  describeRetry,
  explainHttpFailure,
  isRetryableStatus,
  parseRetryAfter,
  retryWaitMs,
  type RetryPolicy,
} from "./providers/retry.js";
export { Session, SessionStore, newSessionId, type SessionCreateOptions, type SessionInfo } from "./session/store.js";
export { migrateSessionEvents, type SessionMigrationResult } from "./session/migrations.js";
export { pruneOverflowDirectory, type OverflowPruneResult, type OverflowRetentionOptions } from "./overflow.js";
export {
  SESSION_FORMAT_VERSION,
  eventsToMessages,
  parseSessionFile,
  parseSessionLine,
  totalUsage,
  type AssistantMessageEvent,
  type CompactionEvent,
  type ErrorEvent,
  type SafetyModeChangedEvent,
  type PermissionAskedEvent,
  type PermissionEvent,
  type SessionEvent,
  type SessionEventInput,
  type SessionStartEvent,
  type ToolResultEvent,
  type TurnEndEvent,
  type UserMessageEvent,
} from "./session/event-log.js";
export {
  createDefaultPolicy,
  type PermissionDecision,
  type PermissionPolicy,
  type PermissionRequest,
  type PolicyOptions,
  type PolicyVerdict,
} from "./permissions/policy.js";
export {
  SAFETY_MODES,
  assertSubagentSafety,
  createSafetyPolicy,
  isProtectedSafetyCommand,
  isProtectedSafetyPath,
  isSafetyMode,
  parseSafetyMode,
  safetyRank,
  type SafetyMode,
  type SafetyModeSource,
} from "./permissions/safety.js";
export { JsonlAuditSink } from "./permissions/audit.js";
export {
  PermissionEngine,
  type ApprovalHandler,
  type AuditRecord,
  type AuthorizeRequest,
  type AuthorizeResult,
  type PermissionEngineOptions,
} from "./permissions/engine.js";
export {
  PERMISSIONS_FILE,
  loadToolRules,
  matchesToolRule,
  ruleFor,
  type ToolRules,
} from "./permissions/rules.js";

export * from "./thread/index.js";
export * from "./memory/index.js";

export * from "./subagents/index.js";

export * from "./crew/index.js";

export * from "./instructions/index.js";
export * from "./skills/index.js";
export * from "./plugins/index.js";

export * from "./gate/index.js";

export * from "./artifacts/index.js";

export * from "./automations/index.js";
export * from "./mcp/index.js";
export * from "./hooks/index.js";

export {
  DEFAULT_MODEL,
  isModelForbiddenError,
  listRemoteModels,
  modelForbiddenMessage,
  resolveModel,
  type ModelSource,
  type ResolvedModel,
} from "./providers/model-resolver.js";
