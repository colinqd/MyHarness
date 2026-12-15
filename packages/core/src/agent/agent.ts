import { join } from "node:path";
import { pruneOverflowDirectory } from "../overflow.js";
import type { HarnessConfig } from "../config.js";
import { loadInstructions } from "../instructions/loader.js";
import type { HookAudit } from "../hooks/types.js";
import type { HookRunner } from "../hooks/runner.js";
import { MemoryStore } from "../memory/store.js";
import type { LoadedInstructions } from "../instructions/types.js";
import { ContextManager } from "../context/manager.js";
import type { PermissionEngine } from "../permissions/engine.js";
import { createDefaultSandboxBackend } from "../sandbox/factory.js";
import type { SandboxBackend } from "../sandbox/types.js";
import type { Session } from "../session/store.js";
import type { ToolRegistry } from "../tools/registry.js";
import type {
  AgentEvent,
  AssistantMessage,
  CompletionResult,
  Provider,
  ToolCallBlock,
  ToolDefinition,
  ToolResult,
  TurnEndReason,
  Usage,
} from "../types.js";

export interface AgentInstructionOptions {
  targetPath?: string | (() => string | undefined);
  globalPath?: string;
  sessionInstructions?: string[];
  budgetTokens?: number;
  skillsDir?: string;
  /** Overrides `~` for the global skill root (tests). */
  home?: string;
  enabled?: boolean;
  /** Long-lived memory injected between session instructions and project files. */
  memory?: {
    enabled?: boolean;
    query?: string;
    tags?: string[];
    budgetTokens?: number;
  };
}

export interface AgentOptions {
  /** `.harness/hooks/` runners: prompt context, pre/post tool use. */
  hooks?: HookRunner;
  config: HarnessConfig;
  provider: Provider;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  session: Session;
  context?: ContextManager;
  sandbox?: SandboxBackend;
  onEvent?: (event: AgentEvent) => void;
  instructions?: AgentInstructionOptions;
}

export interface TurnResult {
  sessionId: string;
  reason: TurnEndReason;
  text: string;
  steps: number;
  usage: Usage;
}

/** The same call failing this many times in a row is a stuck loop, not progress. */
const MAX_IDENTICAL_FAILURES = 3;
const MAX_PARALLEL_READ_TOOLS = 4;

interface PreparedToolCall {
  call: ToolCallBlock;
  tool?: ToolDefinition<unknown>;
  callInput: unknown;
  hookDenied?: { hook: string; reason: string };
  immediateResult?: ToolResult;
}

function isReadOnlyTool(tool: ToolDefinition<unknown> | undefined): boolean {
  return Boolean(
    tool &&
    tool.risk === "low" &&
    tool.idempotent &&
    tool.capabilities.length > 0 &&
    tool.capabilities.every((capability) => capability === "fs.read"),
  );
}

function stableToolKey(input: unknown): string {
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return String(input);
  }
}

export class Agent {
  private readonly context: ContextManager;
  private readonly sandbox: SandboxBackend;
  private lastDropped = 0;

  constructor(private readonly options: AgentOptions) {
    this.context =
      options.context ??
      new ContextManager({ tokenBudget: options.config.tokenBudget });
    this.sandbox =
      options.sandbox ??
      createDefaultSandboxBackend(options.config.workspace);
  }

  private get config(): HarnessConfig {
    return this.options.config;
  }

  private recordHookAudits(audits: HookAudit[]): void {
    for (const audit of audits) {
      this.options.session.append({
        type: "hook_event",
        hook: audit.hook,
        event: audit.event,
        outcome: audit.outcome,
        ms: audit.ms,
        ...(audit.reason !== undefined ? { reason: audit.reason } : {}),
        ...(audit.failOpen !== undefined ? { failOpen: audit.failOpen } : {}),
      });
    }
  }

  private async runPromptHooks(prompt: string): Promise<string[]> {
    const hooks = this.options.hooks;
    if (!hooks || hooks.empty) return [];
    const result = await hooks.userPrompt({
      prompt,
      workspace: this.config.workspace,
      sessionId: this.options.session.id,
    });
    this.recordHookAudits(result.audits);
    return result.contexts;
  }

  private async runPreToolHooks(
    tool: string,
    input: unknown,
  ): Promise<{ input: unknown; denied?: { hook: string; reason: string } }> {
    const hooks = this.options.hooks;
    if (!hooks || hooks.empty) return { input };
    const result = await hooks.preToolUse({
      tool,
      input,
      workspace: this.config.workspace,
      sessionId: this.options.session.id,
    });
    this.recordHookAudits(result.audits);
    return { input: result.input, ...(result.denied ? { denied: result.denied } : {}) };
  }

  private async runPostToolHooks(
    tool: string,
    input: unknown,
    result: ToolResult,
  ): Promise<{ content: string; isError: boolean }> {
    const hooks = this.options.hooks;
    if (!hooks || hooks.empty) return { content: result.content, isError: result.isError === true };
    const post = await hooks.postToolUse({
      tool,
      input,
      content: result.content,
      isError: result.isError === true,
      workspace: this.config.workspace,
      sessionId: this.options.session.id,
    });
    this.recordHookAudits(post.audits);
    return { content: post.content, isError: post.isError };
  }

  private loadInstructionContext(): LoadedInstructions | undefined {
    return loadInstructionContext({
      workspace: this.config.workspace,
      ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
    });
  }

  async runTurn(input: string, run: { signal?: AbortSignal } = {}): Promise<TurnResult> {
    const { session, provider, tools, permissions } = this.options;
    const emit = (event: AgentEvent) => this.options.onEvent?.(event);
    const signal = run.signal;
    const overflowDir = join(this.config.workspace, ".harness", "overflow", session.id);
    const pruned = pruneOverflowDirectory(this.config.workspace, session.id);
    if (pruned.removedFiles > 0) {
      process.emitWarning(`session ${session.id}: pruned ${pruned.removedFiles} overflow files (${pruned.removedBytes} bytes)`);
    }
    if (pruned.skippedReason) {
      process.emitWarning(`session ${session.id}: overflow cleanup skipped: ${pruned.skippedReason}`);
    }
    for (const error of pruned.errors ?? []) {
      process.emitWarning(`session ${session.id}: overflow cleanup: ${error}`);
    }

    session.append({ type: "user_message", text: input });
    emit({ type: "user", text: input });

    const promptContexts = await this.runPromptHooks(input);
    const instructions = this.loadInstructionContext();
    if (instructions) {
      session.append({
        type: "instruction_loaded",
        sources: instructions.layers.map((layer) => layer.label),
        skipped: instructions.skipped.map((item) => item.label),
        tokens: instructions.tokens,
        budgetTokens: instructions.budgetTokens,
        truncated: instructions.skipped.length > 0,
      });
    }

    let steps = 0;
    let lastText = "";
    let failedCall: { key: string; count: number; name: string; content: string } | undefined;

    const finish = (reason: TurnEndReason): TurnResult => {
      session.append({ type: "turn_end", reason });
      emit({ type: "turn_end", reason });
      return { sessionId: session.id, reason, text: lastText, steps, usage: session.usage() };
    };

    const prepareCall = async (call: ToolCallBlock): Promise<PreparedToolCall> => {
      emit({ type: "tool_start", callId: call.id, name: call.name, input: call.input });
      const tool = tools.get(call.name);
      let callInput = call.input as unknown;
      let hookDenied: { hook: string; reason: string } | undefined;
      if (tool) {
        const pre = await this.runPreToolHooks(call.name, callInput);
        callInput = pre.input;
        hookDenied = pre.denied;
      }
      if (hookDenied) {
        session.append({
          type: "hook_denied",
          hook: hookDenied.hook,
          tool: call.name,
          reason: hookDenied.reason,
        });
        return {
          call,
          tool,
          callInput,
          hookDenied,
          immediateResult: { content: `hook ${hookDenied.hook} denied ${call.name}: ${hookDenied.reason}`, isError: true },
        };
      }
      if (!tool) {
        return { call, callInput, immediateResult: { content: `unknown tool: ${call.name}`, isError: true } };
      }

      const target = summarizeTarget(callInput as Record<string, unknown>);
      session.append({
        type: "permission_asked",
        callId: call.id,
        tool: call.name,
        risk: tool.risk,
        ...(target ? { target } : {}),
      });
      const permission = await permissions.authorize({
        tool,
        input: callInput,
        workspace: this.config.workspace,
        callId: call.id,
        sessionId: session.id,
      });
      session.append({
        type: "permission",
        callId: call.id,
        tool: call.name,
        decision: permission.decision,
        allowed: permission.allowed,
        reason: permission.reason,
        ...(permission.ruleId ? { ruleId: permission.ruleId } : {}),
        ...(permission.approver ? { approver: permission.approver } : {}),
        ...(permission.approvalTimedOut ? { approvalTimedOut: true } : {}),
        ...(target ? { target } : {}),
      });
      emit({
        type: "permission",
        callId: call.id,
        tool: call.name,
        allowed: permission.allowed,
        reason: permission.reason,
      });
      return {
        call,
        tool,
        callInput,
        ...(!permission.allowed
          ? { immediateResult: { content: `permission denied: ${permission.reason}`, isError: true } }
          : {}),
      };
    };

    const executePrepared = async (prepared: PreparedToolCall): Promise<ToolResult> => {
      if (prepared.immediateResult) return prepared.immediateResult;
      const startedAt = Date.now();
      const result = await tools.execute(
        prepared.call.name,
        prepared.callInput,
        {
          workspace: this.config.workspace,
          sessionId: session.id,
          overflowDir,
          sandbox: this.sandbox,
          safetyMode: this.config.safety.mode,
          ...(signal ? { signal } : {}),
        },
        prepared.call.id,
      );
      result.metadata = { ...result.metadata, durationMs: Date.now() - startedAt };
      return result;
    };

    const finalizeCall = async (prepared: PreparedToolCall, initial: ToolResult): Promise<ToolResult> => {
      let result = initial;
      if (prepared.tool && !prepared.hookDenied) {
        const post = await this.runPostToolHooks(prepared.call.name, prepared.callInput, result);
        result = { ...result, content: post.content, isError: post.isError };
      }
      session.append({
        type: "tool_result",
        callId: prepared.call.id,
        name: prepared.call.name,
        ok: !result.isError,
        content: result.content,
        ...(typeof result.metadata?.durationMs === "number" ? { durationMs: result.metadata.durationMs } : {}),
      });
      emit({
        type: "tool_end",
        callId: prepared.call.id,
        name: prepared.call.name,
        ok: !result.isError,
        output: result.content,
      });
      return result;
    };

    const updateFailureStreak = (call: ToolCallBlock, result: ToolResult): void => {
      if (!result.isError) {
        failedCall = undefined;
        return;
      }
      const key = call.name + ":" + stableToolKey(call.input);
      failedCall =
        failedCall?.key === key
          ? { key, count: failedCall.count + 1, name: call.name, content: result.content }
          : { key, count: 1, name: call.name, content: result.content };
    };

    while (steps < this.config.maxSteps) {
      if (signal?.aborted) return finish("aborted");

      const fit = this.context.fit(session.messages());
      if (fit.droppedMessages > this.lastDropped) {
        session.append({
          type: "compaction",
          droppedMessages: fit.droppedMessages,
          elidedToolResults: fit.elidedToolResults,
          estimatedTokens: fit.estimatedTokens,
        });
        this.lastDropped = fit.droppedMessages;
      }

      const layered = instructions ? `${this.config.systemPrompt}\n\n${instructions.text}` : this.config.systemPrompt;
      const base =
        promptContexts.length > 0
          ? `${layered}\n\n[hook context]\n${promptContexts.join("\n\n")}`
          : layered;
      const system = fit.summary ? `${base}\n\n[context note] ${fit.summary}` : base;

      let completion: CompletionResult;
      let streamed = false;
      try {
        completion = await provider.complete({
          system,
          messages: fit.messages,
          tools: tools.specs(),
          ...(signal ? { signal } : {}),
          onDelta: (delta) => {
            if (delta.type !== "text") return;
            streamed = true;
            emit({ type: "assistant_delta", text: delta.text });
          },
          onRetry: (info) => {
            session.append({
              type: "provider_retry",
              attempt: info.attempt,
              reason: info.reason,
              waitMs: info.waitMs,
              ...(info.status !== undefined ? { status: info.status } : {}),
            });
            emit({
              type: "provider_retry",
              attempt: info.attempt,
              reason: info.reason,
              waitMs: info.waitMs,
              ...(info.status !== undefined ? { status: info.status } : {}),
            });
          },
        });
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return finish("aborted");
        const partial = partialStreamText(error);
        if (partial) {
          session.append({
            type: "assistant_message",
            blocks: [{ type: "text", text: partial }],
            provider: provider.id,
            model: provider.model,
          });
        }
        session.append({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
          ...(typeof (error as { code?: unknown }).code === "string" ? { code: (error as { code: string }).code } : {}),
        });
        finish("error");
        throw error;
      }

      steps += 1;
      const message: AssistantMessage = completion.message;
      session.append({
        type: "assistant_message",
        blocks: message.content,
        ...(completion.usage ? { usage: completion.usage } : {}),
        provider: completion.provider,
        model: completion.model,
      });

      lastText = "";
      for (const block of message.content) {
        if (block.type === "text") {
          lastText += block.text;
          emit({ type: "assistant", text: block.text, ...(streamed ? { streamed: true } : {}) });
        }
      }

      const calls = message.content.filter((block): block is ToolCallBlock => block.type === "tool_call");
      if (calls.length === 0) return finish(completion.stopReason === "length" ? "length" : "completed");

      let callIndex = 0;
      while (callIndex < calls.length) {
        if (signal?.aborted) return finish("aborted");
        const nextCall = calls[callIndex]!;
        if (isReadOnlyTool(tools.get(nextCall.name))) {
          const batch: ToolCallBlock[] = [];
          while (
            callIndex < calls.length &&
            batch.length < MAX_PARALLEL_READ_TOOLS &&
            isReadOnlyTool(tools.get(calls[callIndex]!.name))
          ) {
            batch.push(calls[callIndex]!);
            callIndex += 1;
          }

          // Prepare permissions and append decision events in provider order.
          // Only the actual read-only executions run concurrently.
          const prepared: PreparedToolCall[] = [];
          for (const call of batch) {
            if (signal?.aborted) return finish("aborted");
            prepared.push(await prepareCall(call));
          }
          const executed = await Promise.all(prepared.map((item) => executePrepared(item)));
          for (let index = 0; index < prepared.length; index += 1) {
            const result = await finalizeCall(prepared[index]!, executed[index]!);
            updateFailureStreak(prepared[index]!.call, result);
          }
        } else {
          // Writes, edits, shell commands and mixed/unknown capabilities remain serial.
          callIndex += 1;
          const prepared = await prepareCall(nextCall);
          const executed = await executePrepared(prepared);
          const result = await finalizeCall(prepared, executed);
          updateFailureStreak(nextCall, result);
        }
      }

      if (failedCall && failedCall.count >= MAX_IDENTICAL_FAILURES) {
        session.append({
          type: "error",
          message: `tool failures: ${failedCall.name} failed ${failedCall.count} times in a row with the same input; last error: ${failedCall.content}`,
          code: "tool_failures",
        });
        return finish("error");
      }
    }

    return finish("max_steps");
  }
}

export function loadInstructionContext(options: {
  workspace: string;
  instructions?: AgentInstructionOptions;
}): LoadedInstructions | undefined {
  // Instructions are on by default: a workspace AGENTS.md or a memory entry must
  // reach the model without every caller remembering to opt in. Callers opt out
  // with { enabled: false }.
  const settings = options.instructions ?? {};
  if (settings.enabled === false) return undefined;
  const targetPath =
    typeof settings.targetPath === "function" ? settings.targetPath() : settings.targetPath;
  const memory = settings.memory;
  const memoryEntries = memory?.enabled === false ? [] : MemoryStore.inWorkspace(options.workspace).list();
  return loadInstructions({
    workspace: options.workspace,
    ...(memoryEntries.length > 0
      ? {
          memory: {
            entries: memoryEntries,
            ...(memory?.query ? { query: memory.query } : {}),
            ...(memory?.tags ? { tags: memory.tags } : {}),
            ...(memory?.budgetTokens !== undefined ? { budgetTokens: memory.budgetTokens } : {}),
          },
        }
      : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(settings.globalPath ? { globalPath: settings.globalPath } : {}),
    ...(settings.sessionInstructions ? { sessionInstructions: settings.sessionInstructions } : {}),
    ...(settings.budgetTokens !== undefined ? { budgetTokens: settings.budgetTokens } : {}),
    ...(settings.skillsDir ? { skillsDir: settings.skillsDir } : {}),
    ...(settings.home ? { home: settings.home } : {}),
  });
}

/** Text a provider already delivered before its stream broke, so history keeps it. */
function partialStreamText(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const candidate = error as { code?: unknown; partialText?: unknown };
  if (candidate.code !== "provider_stream_broken") return "";
  return typeof candidate.partialText === "string" ? candidate.partialText : "";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("aborted"));
}

/** A short, log-safe summary of the tool input; full content stays out of the audit trail. */
function summarizeTarget(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  if (typeof record.path === "string") return record.path.slice(0, 300);
  if (typeof record.command === "string") return record.command.replace(/\s+/g, " ").trim().slice(0, 500);
  if (typeof record.pattern === "string") return record.pattern.slice(0, 300);
  return undefined;
}

