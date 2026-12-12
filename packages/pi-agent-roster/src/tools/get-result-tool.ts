import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentConfigLookup } from "../config/agent-types.ts";
import { type DelegationScope, topLevelScope } from "../delegation/scope.ts";
import type { Subagent } from "../types.ts";
import { formatDuration, getDisplayName } from "../ui/display.ts";
import { type AgentReport, formatAgentReport } from "./get-result-report.ts";
import { formatLifetimeTokens, textResult } from "./helpers.ts";
import { type UserMessageContext, untilSettledOrUserMessage } from "./yield-to-user.ts";

/** The slice of Pi's ExtensionContext a wait consults; absent in non-session callers. */
export type GetResultToolContext = UserMessageContext;

export const WAIT_YIELDED_NOTE =
  "Stopped waiting because the user sent a message. The agent is still running and you will be " +
  "notified automatically when it completes; respond to the user instead of waiting again.";

/** The same note for a delegating child, whose only interrupter is its own spawner. */
export const NESTED_WAIT_YIELDED_NOTE =
  "Stopped waiting because you were sent a steering message. The agent is still running and " +
  "its result is delivered to you before your run ends; handle the message instead of waiting " +
  "again.";

// ---- Deps interfaces ----

export interface GetResultToolManager {
  getRecord(id: string): Subagent | undefined;
}

// ---- Class ----

export class GetResultTool {
  constructor(
    private readonly manager: GetResultToolManager,
    private readonly registry: AgentConfigLookup,
    private readonly scope: DelegationScope = topLevelScope({}),
  ) {}

  async execute(
    _toolCallId: string,
    params: { agent_id: string; wait?: boolean | undefined; verbose?: boolean | undefined },
    signal: AbortSignal,
    _onUpdate: unknown,
    ctx: GetResultToolContext | undefined,
  ) {
    const record = this.manager.getRecord(params.agent_id);
    if (!record || !this.scope.canAccess(record)) {
      return textResult(
        `Agent not found: "${params.agent_id}". Records are cleared at session start/switch, so it may be from a previous session.`,
      );
    }

    // Wait for completion if requested. The record owns the decision of whether
    // it is still awaitable — a queued agent counts, because scheduleVia()
    // captures its limiter promise at spawn. A parent interrupt ends the wait
    // without cancelling the agent, leaving the outcome uncollected below.
    // A user message queued behind this tool call ends the wait the same way:
    // Pi only delivers steering after the tool returns, so blocking here would
    // hold the user's message until the child finished.
    let yielded = false;
    if (params.wait) {
      yielded = await this.scope.whileBlocked(
        () =>
          untilSettledOrUserMessage(
            (waitSignal) => record.waitUntilSettled(waitSignal),
            signal,
            ctx,
          ),
        [record],
      );
    }

    // Pull-delivery edge: the parent is collecting the settled outcome here, so
    // mark it consumed. The completion nudge scheduled by onSubagentCompleted
    // re-reads record.consumed at fire time and suppresses itself. Inspecting
    // another agent's child leaves it for that agent to collect.
    if (!record.isActive() && this.scope.owns(record)) {
      record.markConsumed();
    }

    const report = formatAgentReport(this.buildReport(record, params.verbose));
    const note = this.scope.ownerId === undefined ? WAIT_YIELDED_NOTE : NESTED_WAIT_YIELDED_NOTE;
    return textResult(yielded && record.isActive() ? `${note}\n\n${report}` : report);
  }

  private buildReport(record: Subagent, verbose?: boolean): AgentReport {
    return {
      id: record.id,
      displayName: getDisplayName(record.type, this.registry),
      status: record.status,
      toolUses: record.toolUses,
      tokens: formatLifetimeTokens(record),
      contextPercent: record.getContextPercent(),
      compactionCount: record.compactionCount,
      duration: formatDuration(record.startedAt, record.completedAt),
      description: record.description,
      stack: record.invocation?.stack,
      model: record.invocation?.modelName,
      thinking: record.invocation?.thinking,
      result: record.result,
      error: record.error,
      stoppedWhileQueued: record.stoppedWhileQueued,
      conversation: verbose ? record.getConversation() : undefined,
      // Transcript pointer: lets the parent read the full session from disk,
      // and covers verbose after the live session was released (no conversation).
      transcriptPath: record.outputFile,
    };
  }

  toToolDefinition() {
    const nested = this.scope.ownerId !== undefined;
    return defineTool({
      name: "get_subagent_result" as const,
      label: "Get Agent Result",
      promptSnippet: "Check status and retrieve results from a background agent.",
      description:
        "Check status and retrieve results from a background agent. Use the agent ID returned " +
        "by subagent with run_in_background. " +
        (nested
          ? "Each result is delivered to you before your run ends, so you rarely need to poll " +
            "or wait."
          : "You are notified automatically when a background agent completes, so you rarely " +
            "need to poll or wait."),
      parameters: Type.Object(
        {
          agent_id: Type.String({
            description: "The agent ID to check.",
          }),
          wait: Type.Optional(
            Type.Boolean({
              description:
                "If true, block until the agent completes. Only use when your very next step " +
                "cannot proceed without this result; otherwise end your turn or keep working, " +
                "since completion is announced automatically. " +
                (nested
                  ? "The wait ends early if you are sent a steering message. "
                  : "The wait ends early if the user sends a message. ") +
                "Default: false.",
            }),
          ),
          verbose: Type.Optional(
            Type.Boolean({
              description:
                "If true, include the agent's full conversation (messages + tool calls). Default: false.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      execute: (
        toolCallId: string,
        params: { agent_id: string; wait?: boolean | undefined; verbose?: boolean | undefined },
        signal: AbortSignal,
        onUpdate: unknown,
        ctx: GetResultToolContext | undefined,
      ) => this.execute(toolCallId, params, signal, onUpdate, ctx),
    });
  }
}
