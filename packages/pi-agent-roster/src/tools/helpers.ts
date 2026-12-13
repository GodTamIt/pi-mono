import type { AgentConfigLookup } from "../config/agent-types.ts";
import { getLifetimeTotal, type LifetimeUsage } from "../lifecycle/usage.ts";
import { childStackThinking, type PropagatedStackThinking } from "../stacks/stack-resolver.ts";
import { type AgentDetails, formatTokens } from "../ui/display.ts";

/** Parenthetical status note for completed agent result text. */
export function getStatusNote(status: string): string {
  switch (status) {
    case "aborted":
      return " (aborted \u2014 max turns exceeded, output may be incomplete)";
    case "steered":
      return " (wrapped up \u2014 reached turn limit)";
    case "stopped":
      return " (stopped by user)";
    default:
      return "";
  }
}

/** Build AgentDetails from a base + record-specific fields. */
export function buildDetails(
  base: Pick<
    AgentDetails,
    | "displayName"
    | "description"
    | "subagentType"
    | "modelName"
    | "tags"
    | "task"
    | "isBackground"
    | "stack"
    | "thinking"
    | "graceTurns"
  >,
  record: {
    toolUses: number;
    startedAt: number;
    completedAt?: number | undefined;
    status: string;
    result?: string | undefined;
    error?: string | undefined;
    id?: string | undefined;
    lifetimeUsage: LifetimeUsage;
    /** Live-activity counters exposed as getters on Subagent. */
    turnCount?: number | undefined;
    maxTurns?: number | undefined;
    getContextPercent?: (() => number | null) | undefined;
  },
  overrides?: Partial<AgentDetails> | undefined,
): AgentDetails {
  return {
    ...base,
    toolUses: record.toolUses,
    tokens: formatLifetimeTokens(record),
    turnCount: record.turnCount,
    maxTurns: record.maxTurns,
    contextPercent: record.getContextPercent?.() ?? null,
    durationMs: (record.completedAt ?? Date.now()) - record.startedAt,
    status: record.status as AgentDetails["status"],
    agentId: record.id,
    output: record.result,
    error: record.error,
    ...overrides,
  };
}

/** Tool execute return value for a text response. */
export function textResult(msg: string, details?: AgentDetails) {
  return { content: [{ type: "text" as const, text: msg }], details };
}

/** Format an agent's lifetime token total, or "" when zero. */
export function formatLifetimeTokens(o: { lifetimeUsage: LifetimeUsage }): string {
  const t = getLifetimeTotal(o.lifetimeUsage);
  return t > 0 ? formatTokens(t) : "";
}

/**
 * Narrow registry interface needed by buildTypeListText.
 * Extends AgentConfigLookup with the two name-listing methods.
 */
export interface TypeListRegistry extends AgentConfigLookup {
  getDefaultAgentNames(): string[];
  getUserAgentNames(): string[];
}

/** What the type list says about each agent beyond its description. */
export interface TypeListOptions {
  /** Mark agents that may delegate; omit when the caller's children cannot. */
  showDelegation?: boolean;
  /** The stack a roster primary propagates; its limits and guidance replace the defaults. */
  propagatedStack?: PropagatedStackThinking | undefined;
}

/**
 * Build the full agent-type list text for the Agent tool description.
 * Extracted from index.ts so it can be called inside createAgentTool.
 */
export function buildTypeListText(
  registry: TypeListRegistry,
  agentDir: string,
  options: TypeListOptions = {},
): string {
  const defaultNames = registry
    .getDefaultAgentNames()
    .filter((name) => isSubagentAgent(registry, name));
  const userNames = registry.getUserAgentNames().filter((name) => isSubagentAgent(registry, name));

  const describe = (name: string, showModel: boolean) => {
    const cfg = registry.resolveAgentConfig(name);
    const { allowedThinking, thinkingGuidance } = childStackThinking(cfg, options.propagatedStack);
    const notes = [
      ...(showModel && cfg.model ? [getModelLabelFromConfig(cfg.model)] : []),
      ...(allowedThinking ? [`thinking: ${allowedThinking.join(", ")}`] : []),
      ...(options.showDelegation && (cfg.maxDepth ?? 0) > 0 ? ["can delegate"] : []),
    ];
    const line = `- ${name}: ${cfg.description}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
    return thinkingGuidance ? `${line}\n  Thinking guidance: ${thinkingGuidance}` : line;
  };
  const defaultDescs = defaultNames.map((name) => describe(name, true));
  const customDescs = userNames.map((name) => describe(name, false));

  return [
    ...(defaultDescs.length > 0 ? ["Default agents:", ...defaultDescs] : []),
    ...(customDescs.length > 0 ? ["", "Custom agents:", ...customDescs] : []),
    "",
    `Custom agents can be defined in .pi/agents/<name>.md (project) or ${agentDir}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.`,
  ].join("\n");
}

/** True when an agent config is enabled and may run as a child. */
function isSubagentAgent(registry: AgentConfigLookup, name: string): boolean {
  const config = registry.resolveAgentConfig(name);
  return (
    config.enabled !== false &&
    ((config.mode ?? "subagent") === "subagent" || config.mode === "all")
  );
}

/**
 * Collect the per-agent usage guidelines for the subagent tool's Guidelines: block.
 * Sourced from each enabled default agent's `toolGuideline`, in registry order,
 * so a disabled built-in drops its guideline automatically.
 */
export function buildAgentGuidelines(registry: TypeListRegistry): string[] {
  return registry
    .getDefaultAgentNames()
    .filter((name) => isSubagentAgent(registry, name))
    .map((name) => registry.resolveAgentConfig(name).toolGuideline)
    .filter((line): line is string => line !== undefined);
}

/** Derive a short model label from a model string. */
export function getModelLabelFromConfig(model: string): string {
  // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
  const name = model.slice(model.lastIndexOf("/") + 1);
  // Strip trailing date suffix (e.g. "claude-haiku-4-5-20251001" → "claude-haiku-4-5")
  return name.replace(/-\d{8}$/, "");
}
