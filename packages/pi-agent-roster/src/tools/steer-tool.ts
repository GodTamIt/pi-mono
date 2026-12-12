import { defineTool } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type DelegationScope, topLevelScope } from "../delegation/scope.ts";
import type { SteerOutcome, Subagent } from "../types.ts";
import { formatContextPercent, sanitizeTerminalText, type Theme } from "../ui/display.ts";
import { formatLifetimeTokens, textResult } from "./helpers.ts";

/** Cap the call-row steering preview so a long message stays readable. */
const STEER_PREVIEW_MAX = 80;

// ---- Deps interfaces ----

export interface SteerToolManager {
  getRecord(id: string): Subagent | undefined;
}

export interface SteerToolEvents {
  emit(name: string, data: unknown): void;
}

// ---- Class ----

export class SteerTool {
  constructor(
    private readonly manager: SteerToolManager,
    private readonly events: SteerToolEvents,
    private readonly scope: DelegationScope = topLevelScope({}),
  ) {}

  async execute(
    _toolCallId: string,
    params: { agent_id: string; steering: string },
    _signal: AbortSignal,
    _onUpdate: unknown,
    _ctx: unknown,
  ) {
    const steering = params.steering?.trim();
    if (!steering) return textResult("steering must be a non-empty string");
    const record = this.manager.getRecord(params.agent_id);
    if (!record || !this.scope.canAccess(record)) {
      return textResult(
        `Agent not found: "${params.agent_id}". Records are cleared at session start/switch, so it may be from a previous session.`,
      );
    }

    let outcome: SteerOutcome;
    try {
      outcome = await record.steer(steering);
    } catch (err) {
      return textResult(
        `Failed to steer agent: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    switch (outcome.kind) {
      case "rejected":
        return textResult(
          `Agent "${params.agent_id}" is not running (status: ${outcome.status}). Cannot steer a non-running agent.`,
        );
      case "buffered":
        this.events.emit("subagents:steered", { id: record.id, steering });
        return textResult(
          `Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`,
        );
      case "delivered":
        this.events.emit("subagents:steered", { id: record.id, steering });
        return this.renderDelivered(record);
    }
  }

  /** Render the success message with live state for a delivered steer. */
  private renderDelivered(record: Subagent) {
    const tokens = formatLifetimeTokens(record);
    const contextPercent = record.getContextPercent();
    const stateParts: string[] = [];
    if (tokens) stateParts.push(tokens);
    stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`);
    if (contextPercent !== null)
      stateParts.push(`context ${formatContextPercent(contextPercent)} full`);
    if (record.compactionCount)
      stateParts.push(
        `${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`,
      );
    return textResult(
      `Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
        `Current state: ${stateParts.join(" · ")}`,
    );
  }

  toToolDefinition() {
    return defineTool({
      name: "steer_subagent" as const,
      label: "Steer Agent",
      promptSnippet: "Send a mid-run message to redirect a running background agent.",
      description:
        "Send a steering message to a running agent. The message will interrupt the agent after its current tool execution " +
        "and be injected into its conversation, allowing you to redirect its work mid-run. Only works on running agents.",
      parameters: Type.Object(
        {
          agent_id: Type.String({
            description: "The agent ID to steer (must be currently running).",
          }),
          steering: Type.String({
            description: "Required explicit steering text added to the child's own conversation.",
            minLength: 1,
            pattern: "\\S",
          }),
        },
        { additionalProperties: false },
      ),

      renderCall(
        args: { agent_id?: string | undefined; steering?: string | undefined } | undefined,
        theme: Theme,
      ) {
        let content = theme.fg("toolTitle", theme.bold("Steer Agent"));
        const rawAgentId = args?.agent_id;
        const agentId = rawAgentId ? sanitizeTerminalText(rawAgentId).trim() : "";
        if (agentId) content += ` ${theme.fg("muted", agentId)}`;
        const steering = args?.steering;
        if (typeof steering === "string") {
          const preview = sanitizeTerminalText(steering).trim();
          if (preview) {
            const bounded =
              preview.length > STEER_PREVIEW_MAX
                ? `${preview.slice(0, STEER_PREVIEW_MAX)}…`
                : preview;
            content += ` ${theme.fg("dim", `"${bounded}"`)}`;
          }
        }
        return new Text(content, 0, 0);
      },

      execute: (
        toolCallId: string,
        params: { agent_id: string; steering: string },
        signal: AbortSignal,
        onUpdate: unknown,
        ctx: unknown,
      ) => this.execute(toolCallId, params, signal, onUpdate, ctx),
    });
  }
}
