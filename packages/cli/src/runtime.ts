import {
  Agent,
  MockProvider,
  OpenAIProvider,
  PermissionEngine,
  JsonlAuditSink,
  createDefaultRegistry,
  createSafetyPolicy,
  loadToolRules,
  loadConfig,
  resolveModel,
  type AgentEvent,
  type ApprovalHandler,
  type ConfigOverrides,
  type HarnessConfig,
  type Provider,
  type ToolDefinition,
  type ProviderKind,
  type SafetyMode,
  type Session,
} from "@harness/core";

export interface ProviderBundle {
  provider: Provider;
  notice?: string;
}

export interface CreateProviderOptions {
  /** Injected for tests; the adapter never touches the network directly. */
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function createProvider(config: HarnessConfig, options: CreateProviderOptions = {}): ProviderBundle {
  const env = options.env ?? process.env;
  if (env.HARNESS_FORCE_MOCK === "1") {
    return { provider: new MockProvider() };
  }
  if (config.provider === "openai") {
    if (!config.apiKey) {
      return {
        provider: new MockProvider(),
        notice: "[harness] OPENAI_API_KEY is not set; falling back to the mock provider",
      };
    }
    return {
      provider: new OpenAIProvider({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: config.model,
        timeoutMs: config.timeoutMs,
        stream: config.stream,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      }),
    };
  }
  return { provider: new MockProvider() };
}

export interface ProviderSetupOptions {
  /** `--model`: highest priority. */
  model?: string;
  /** `--cwd`: workspace root. */
  workspace?: string;
  providerKind?: ProviderKind;
  sessionDir?: string;
  safety?: SafetyMode;
  stream?: boolean;
  /** Test seams. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Where notices go; defaults to stderr. */
  onNotice?: (line: string) => void;
}

export interface ProviderSetup {
  config: HarnessConfig;
  provider: Provider;
  /** The model actually in use, after `--model` > `MODEL` > detection > default. */
  model: string;
  modelSource: "explicit" | "env" | "detected" | "default";
}

/**
 * The one place every command builds its provider, so `harness`, `harness thread`,
 * `harness crew` and `harness auto` cannot disagree about which model they run.
 */
export async function setupProvider(options: ProviderSetupOptions = {}): Promise<ProviderSetup> {
  const env = options.env ?? process.env;
  const overrides: ConfigOverrides = {
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.providerKind ? { provider: options.providerKind } : {}),
    ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
    ...(options.safety ? { safety: { mode: options.safety } } : {}),
    ...(options.stream !== undefined ? { stream: options.stream } : {}),
  };
  const config = loadConfig(overrides, env);
  const envModel = env.MODEL?.trim() ?? env.HARNESS_MODEL?.trim();
  // HARNESS_FORCE_MOCK means "never touch the network", so detection is skipped and
  // the mock id is what the thread log records — which is then the truth.
  const resolved = env.HARNESS_FORCE_MOCK === "1"
    ? {
        model: options.model?.trim() || envModel || "mock-1",
        source: (options.model ? "explicit" : envModel ? "env" : "default") as ProviderSetup["modelSource"],
      }
    : await resolveModel({
        ...(options.model ? { explicit: options.model } : {}),
        ...(envModel ? { envModel } : {}),
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        baseUrl: config.baseUrl,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
  const effective: HarnessConfig = { ...config, model: resolved.model };
  const notice = options.onNotice ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (resolved.source === "detected") {
    notice(`[harness] model ${resolved.model} (auto-detected from /models; pass --model to override)`);
  }
  const bundle = createProvider(effective, {
    env,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (bundle.notice) notice(bundle.notice);
  return { config: effective, provider: bundle.provider, model: resolved.model, modelSource: resolved.source };
}

export interface CreateAgentOptions {
  config: HarnessConfig;
  provider: Provider;
  session: Session;
  onEvent?: (event: AgentEvent) => void;
  approval?: ApprovalHandler;
  autoApprove?: boolean;
  /** Tools registered on top of the built-in set (MCP servers, for example). */
  extraTools?: ToolDefinition<Record<string, unknown>>[];
}

export function createAgent(options: CreateAgentOptions): Agent {
  const tools = createDefaultRegistry({ maxOutputChars: options.config.toolOutputLimit });
  for (const tool of options.extraTools ?? []) tools.register(tool);
  const approval: ApprovalHandler | undefined =
    options.approval ?? (options.autoApprove ? async () => true : undefined);
  const auditSink = new JsonlAuditSink(options.config.workspace);
  const permissions = new PermissionEngine({
    policy: createSafetyPolicy({ mode: options.config.safety.mode, rules: loadToolRules(options.config.workspace) }),
    ...(approval ? { approval } : {}),
    approvalTimeoutMs: 60_000,
    onAudit: (record) => auditSink.append(record),
  });

  return new Agent({
    config: options.config,
    provider: options.provider,
    tools,
    permissions,
    session: options.session,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });
}

export function describeTools(registry = createDefaultRegistry()): string {
  return registry
    .list()
    .map((tool) => `  ${tool.name.padEnd(6)} ${tool.risk.padEnd(6)} ${tool.description}`)
    .join("\n");
}
