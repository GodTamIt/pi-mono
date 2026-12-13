import type {
  AgentToolResult,
  ExtensionContext,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AgentTypeRegistry } from "../config/agent-types.ts";
import { debugLog } from "../debug.ts";
import { type DelegationScope, topLevelScope } from "../delegation/scope.ts";
import type { ChildRuntimeBaseline } from "../lifecycle/child-runtime-baseline.ts";
import type { AgentSpawnConfig } from "../lifecycle/subagent-manager.ts";
import type { AgentStackOverrides } from "../stacks/stack-resolver.ts";
import type { ParentSessionInfo, Subagent } from "../types.ts";
import { type AgentDetails, sanitizeTerminalText, type Theme } from "../ui/display.ts";
import { spawnBackground } from "./background-spawner.ts";
import { runForeground } from "./foreground-runner.ts";
import { buildAgentGuidelines, buildTypeListText, textResult } from "./helpers.ts";
import {
  type InvocationRowRegistry,
  type InvocationRowRenderContext,
  renderInvocationRow,
  SubagentCallComponent,
} from "./invocation-row.ts";
import {
  type ModelInfo,
  type PropagatedStackSelection,
  resolveInvocationForAgent,
  resolveResumeConfig,
  resolveSpawnConfig,
} from "./spawn-config.ts";

// ---- Deps interfaces ----

/** Narrow manager interface — only the methods the Agent tool calls. */
export interface AgentToolManager {
  spawn: (
    baseline: ChildRuntimeBaseline,
    type: string,
    task: string,
    opts: AgentSpawnConfig,
  ) => string;
  spawnForeground: (
    baseline: ChildRuntimeBaseline,
    type: string,
    task: string,
    opts: Omit<AgentSpawnConfig, "isBackground">,
  ) => Subagent;
  resume: (
    id: string,
    task: string,
    signal: AbortSignal,
    budgets?: {
      maxTurns?: number | undefined;
      graceTurns?: number | undefined;
    },
    invocation?: {
      model: import("@earendil-works/pi-ai").Model<import("@earendil-works/pi-ai").Api> | undefined;
      snapshot: import("../types.ts").AgentInvocation;
    },
  ) => Promise<Subagent | undefined>;
  getRecord: (id: string) => Subagent | undefined;
}

/** Narrow runtime interface — the Agent tool's slice of SubagentRuntime. */
export interface AgentToolRuntime {
  readonly stackOverrides?: AgentStackOverrides | undefined;
  buildChildBaseline(): ChildRuntimeBaseline;
  getModelInfo(): ModelInfo;
  getSessionInfo(): { parentSessionFile: string; parentSessionId: string };
}

export interface AgentToolOptions {
  /** Reconcile discovery-dependent state immediately before delegation. */
  refreshRegistry?: (() => void) | undefined;
  stackOverrides?: AgentStackOverrides | undefined;
  authorizeTarget?: ((type: string) => string | undefined) | undefined;
  getPropagatedStack?: (() => PropagatedStackSelection | undefined) | undefined;
  /** The delegator these calls act for; defaults to the top-level session. */
  scope?: DelegationScope | undefined;
  /** Whether the caller's children may delegate in turn. Default: true. */
  childrenCanDelegate?: boolean | undefined;
}

/** Narrow settings accessor — only the fields the Agent tool reads. */
export type AgentToolSettings = {
  readonly defaultMaxTurns: number | undefined;
  readonly graceTurns: number | undefined;
  readonly maxConcurrent: number;
};

// ---- Class ----

export class AgentTool {
  private readonly scope: DelegationScope;

  constructor(
    private readonly manager: AgentToolManager,
    private readonly runtime: AgentToolRuntime,
    private readonly settings: AgentToolSettings,
    private readonly registry: AgentTypeRegistry,
    private readonly agentDir: string,
    private readonly options: AgentToolOptions = {},
    private readonly invocationRows?: InvocationRowRegistry | undefined,
  ) {
    this.scope = options.scope ?? topLevelScope({});
  }

  async execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((update: AgentToolResult<AgentDetails>) => void) | undefined,
    ctx: ExtensionContext,
  ) {
    // Revalidate discovery/auth immediately before any work can enter the queue.
    (this.options.refreshRegistry ?? (() => this.registry.reload()))();

    // ---- Resume existing agent ----
    if (params.resume !== undefined) {
      const config = resolveResumeConfig(params);
      if ("error" in config) return textResult(config.error);
      const resumeId = typeof params.resume === "string" ? params.resume.trim() : "";
      if (!resumeId) return textResult("resume must be a non-empty string");
      const existing = this.manager.getRecord(resumeId);
      if (!existing || !this.scope.canAccess(existing)) {
        return textResult(
          `Agent not found: "${resumeId}". Records are cleared at session start/switch, so it may be from a previous session.`,
        );
      }
      if (!this.scope.owns(existing)) {
        return textResult(
          `Agent "${resumeId}" was spawned by another agent; only the agent that spawned it can resume it.`,
        );
      }
      const authorizationError = this.options.authorizeTarget?.(existing.type);
      if (authorizationError) return textResult(authorizationError);
      if (existing.isActive())
        return textResult(`Agent "${resumeId}" is still running and cannot be resumed.`);
      if (!existing.isSessionReady() && !existing.sessionReleased) {
        return textResult(`Agent "${resumeId}" has no child transcript to resume.`);
      }
      const stackOverrides = this.options.stackOverrides ?? this.runtime.stackOverrides;
      const selection = resolveInvocationForAgent(
        existing.type,
        {
          ...(config.stack ? { stack: config.stack } : {}),
          ...(config.model ? { model: config.model } : {}),
          ...(config.thinking ? { thinking: config.thinking } : {}),
        },
        this.registry,
        this.runtime.getModelInfo(),
        { stackOverrides, propagatedStack: this.options.getPropagatedStack?.() },
      );
      if ("error" in selection) return textResult(selection.error);
      if (selection.notice) ctx.ui.notify(selection.notice, "warning");
      const resumeSignal = config.runInBackground
        ? new AbortController().signal
        : (signal ?? new AbortController().signal);
      const resume = this.manager.resume(
        resumeId,
        config.task,
        resumeSignal,
        {
          maxTurns: config.maxTurns,
          graceTurns: config.graceTurns,
        },
        {
          model: selection.model,
          snapshot: {
            ...existing.invocation,
            ...selection.invocation,
            maxTurns: config.maxTurns ?? existing.invocation?.maxTurns,
            graceTurns: config.graceTurns ?? existing.invocation?.graceTurns,
            runInBackground: config.runInBackground,
          },
        },
      );
      if (config.runInBackground) {
        void resume.catch((err) => debugLog("background subagent resume", err));
        return textResult(
          `Agent resumed in background.\n` +
            `Agent ID: ${resumeId}\n\n` +
            `You will be notified when this agent completes.\n` +
            `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.\n` +
            `Do not duplicate this agent's work.`,
        );
      }
      const record = await this.scope.whileBlocked(() => resume);
      if (!record) {
        return textResult(`Failed to resume agent "${resumeId}".`);
      }
      // Resume-return delivery edge: the resumed outcome is returned directly.
      record.markConsumed();
      return textResult(record.result?.trim() ?? record.error?.trim() ?? "No output.");
    }

    // ---- Config resolution (pure) ----
    const config = resolveSpawnConfig(
      params,
      this.registry,
      this.runtime.getModelInfo(),
      this.settings,
      {
        stackOverrides: this.options.stackOverrides ?? this.runtime.stackOverrides,
        propagatedStack: this.options.getPropagatedStack?.(),
      },
    );
    if ("error" in config) return textResult(config.error);
    const authorizationError = this.options.authorizeTarget?.(config.identity.subagentType);
    if (authorizationError) return textResult(authorizationError);
    const lineage = this.scope.lineageFor(
      this.registry.resolveAgentConfig(config.identity.subagentType),
    );
    if (typeof lineage === "string") return textResult(lineage);
    if (config.execution.notice) ctx.ui.notify(config.execution.notice, "warning");

    const baseline = this.runtime.buildChildBaseline();
    const { parentSessionFile, parentSessionId } = this.runtime.getSessionInfo();
    const parentSession: ParentSessionInfo = {
      parentSessionFile,
      parentSessionId,
      toolCallId,
    };

    // ---- Background execution ----
    if (config.execution.runInBackground) {
      return spawnBackground(this.manager, {
        config,
        baseline,
        parentSession,
        lineage,
        settings: this.settings,
      });
    }

    // ---- Foreground execution — stream progress via onUpdate ----
    return this.scope.whileBlocked(() =>
      runForeground(
        this.manager,
        { config, baseline, parentSession, lineage },
        signal,
        onUpdate,
        ctx,
      ),
    );
  }

  /**
   * Build the tool from the current registry and propagated stack. Rebuild it when
   * either changes: the agent list shows the thinking limit and guidance of the stack
   * each child would run.
   */
  toToolDefinition() {
    const registry = this.registry;
    const showDelegation = this.options.childrenCanDelegate ?? true;
    const typeListText = buildTypeListText(registry, this.agentDir, {
      showDelegation,
      propagatedStack: this.options.getPropagatedStack?.(),
    });
    const availableTypesText = registry.getSubagentTypes().join(", ");
    const marksDelegation =
      showDelegation &&
      registry
        .getSubagentTypes()
        .some((name) => (registry.resolveAgentConfig(name).maxDepth ?? 0) > 0);
    const invocationRows = this.invocationRows;
    const getRecord = (id: string) => this.manager.getRecord(id);

    // A delegating child has no user, and its background results arrive
    // before its run ends rather than as new top-level turns.
    const nested = this.scope.ownerId !== undefined;
    const guidelines = [
      nested
        ? "- Foreground calls block you until the child finishes; use them only for short " +
          "tasks whose result you need immediately."
        : "- Foreground calls block you and the user until the child finishes; use them only " +
          "for short tasks whose result you need immediately.",
      nested
        ? "- Prefer run_in_background for long or parallel work. After launching, keep working " +
          "or end your turn: each result is delivered to you before your run ends. Do not " +
          "poll or wait on it unless your very next step requires the result."
        : "- Prefer run_in_background for long or parallel work. After launching, keep working " +
          "or end your turn: you are notified automatically when it completes, and the user " +
          "can keep talking to you meanwhile. Do not poll or wait on it unless your very next " +
          "step requires the result.",
      "- Models have different effective thinking ranges; some need at least a certain level " +
        "to work well. Follow an agent's thinking guidance when it has one, otherwise match " +
        "the task's difficulty. Omit thinking to use the stack's level.",
      ...(marksDelegation
        ? [
            '- Agents marked "can delegate" may split their task across their own subagents; ' +
              "give them the whole problem rather than splitting it for them.",
          ]
        : []),
      ...buildAgentGuidelines(registry),
    ].join("\n");

    return defineTool({
      name: "subagent" as const,
      label: "Subagent",
      promptSnippet: "Delegate complex, multi-step tasks to a specialized agent.",
      description: `Delegate complex, multi-step tasks to a specialized, isolated agent.

Agent types:
${typeListText}

Guidance:
${guidelines}
`,
      parameters: Type.Object(
        {
          task: Type.String({
            description:
              "Self-contained task: the child has no parent context; include required facts, paths, constraints, and expected output.",
            minLength: 1,
            pattern: "\\S",
          }),
          description: Type.Optional(
            Type.String({
              description: "Optional short description for the UI; defaults to the task.",
            }),
          ),
          subagent_type: Type.Optional(
            Type.String({
              description: `The type of specialized agent to use. Required for a new child. Available types: ${availableTypesText}.`,
            }),
          ),
          model: Type.Optional(
            Type.String({
              description:
                "Optional model override when Pi's default primary is active. Unavailable when a roster primary propagates its stack.",
            }),
          ),
          thinking: Type.Optional(
            Type.String({
              description:
                "Optional thinking level for this child, within the agent's listed levels if " +
                "any. Omit to inherit the stack's level.",
            }),
          ),
          stack: Type.Optional(
            Type.String({
              description:
                "Optional named stack when Pi's default primary is active. Unavailable when a roster primary propagates its stack.",
              minLength: 1,
              pattern: "\\S",
            }),
          ),
          max_turns: Type.Optional(
            Type.Integer({
              description: "Maximum agentic turns. Omit for unlimited.",
              minimum: 1,
              maximum: 10000,
            }),
          ),
          grace_turns: Type.Optional(
            Type.Integer({
              description: "Additional turns after the soft limit. Omit for unlimited.",
              minimum: 0,
              maximum: 1000,
            }),
          ),
          run_in_background: Type.Optional(
            Type.Boolean({
              description:
                "Set to true to run in background. Returns agent ID immediately. You will be " +
                "notified automatically when it completes, so end your turn or continue other " +
                "work rather than waiting.",
            }),
          ),
          resume: Type.Optional(
            Type.String({
              description:
                "Child ID; resumes only that child's history with a new self-contained task.",
              minLength: 1,
              pattern: "\\S",
            }),
          ),
        },
        { additionalProperties: false },
      ),

      // Compose with Pi's native pending/success/error shell, like get_subagent_result.
      // The call slot remains visible before the first child update arrives.
      renderCall(
        args: { description?: unknown; task?: unknown } | undefined,
        theme: Theme,
        context: InvocationRowRenderContext,
      ) {
        return new SubagentCallComponent(args, theme, context);
      },

      renderResult(
        result: AgentToolResult<AgentDetails | undefined>,
        _options: ToolRenderResultOptions,
        theme: Theme,
        context: InvocationRowRenderContext,
      ) {
        const details = result.details;
        if (!details) {
          context.state.subagentCallSummarySuppressed = false;
          const text = result.content[0]?.type === "text" ? result.content[0].text : "";
          return new Text(sanitizeTerminalText(text, true), 0, 0);
        }
        context.state.subagentCallSummarySuppressed = true;
        const resultText = result.content[0]?.type === "text" ? result.content[0].text : "";
        return renderInvocationRow(details, resultText, theme, context, invocationRows, getRecord);
      },

      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: ((update: AgentToolResult<AgentDetails>) => void) | undefined,
        ctx: ExtensionContext,
      ) => this.execute(toolCallId, params, signal, onUpdate, ctx),
    });
  }
}
