/**
 * child-tools.ts — Delegation tools for a child allowed to spawn its own children.
 *
 * The parent extension builds these per child and injects them into the child
 * session, so every level shares one manager, one concurrency limit, and one
 * view of the tree. The child's own copy of this extension stays inert.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentTypeRegistry } from "../config/agent-types.ts";
import type { Subagent } from "../lifecycle/subagent.ts";
import type { ModelRegistry } from "../session/model-resolver.ts";
import type { AgentStackOverrides } from "../stacks/stack-resolver.ts";
import { AgentTool, type AgentToolManager, type AgentToolSettings } from "../tools/agent-tool.ts";
import { GetResultTool, type GetResultToolManager } from "../tools/get-result-tool.ts";
import { SteerTool, type SteerToolEvents, type SteerToolManager } from "../tools/steer-tool.ts";
import { type AwaitedRecord, allowsTarget, childLineage, childScope } from "./scope.ts";

export interface ChildDelegationDeps {
  manager: AgentToolManager &
    GetResultToolManager &
    SteerToolManager & {
      whileBlocked<T>(
        id: string,
        wait: () => Promise<T>,
        awaiting?: readonly AwaitedRecord[],
      ): Promise<T>;
    };
  registry: AgentTypeRegistry;
  settings: AgentToolSettings & { readonly maxDepth: number };
  stackOverrides: AgentStackOverrides;
  events: SteerToolEvents;
  agentDir: string;
  getModelRegistry(): ModelRegistry;
}

/**
 * Tools that let `record` delegate, scoped to the children it spawns.
 * Returns undefined when its lineage leaves no depth for another level.
 */
export function createChildDelegationTools(
  record: Subagent,
  deps: ChildDelegationDeps,
): ToolDefinition[] | undefined {
  if (record.lineage.remainingDepth < 1) return undefined;
  const { manager, registry, settings } = deps;
  const label = `Agent ${JSON.stringify(record.type)}`;
  const model = () => {
    const identity = record.execution.model ?? record.execution.baseline.model;
    return identity ? deps.getModelRegistry().find(identity.provider, identity.id) : undefined;
  };
  const scope = childScope({
    ownerId: record.id,
    lineageFor: (target) =>
      childLineage(
        {
          ownerId: record.id,
          depth: record.depth,
          remainingDepth: record.lineage.remainingDepth,
          maxDepth: settings.maxDepth,
          ...(record.lineage.propagatedStack
            ? { propagatedStack: record.lineage.propagatedStack }
            : {}),
        },
        target,
        label,
      ),
    whileBlocked: (wait, awaiting) => manager.whileBlocked(record.id, wait, awaiting),
  });

  const agentTool = new AgentTool(
    manager,
    {
      stackOverrides: deps.stackOverrides,
      buildChildBaseline: () => ({
        cwd: record.execution.baseline.cwd,
        model: record.execution.model ?? record.execution.baseline.model,
      }),
      getModelInfo: () => ({
        parentModel: model(),
        parentThinking: record.invocation?.thinking,
        modelRegistry: deps.getModelRegistry(),
      }),
      getSessionInfo: () => ({
        parentSessionFile: record.outputFile ?? "",
        parentSessionId: record.childSessionId ?? "",
      }),
    },
    settings,
    registry,
    deps.agentDir,
    {
      refreshRegistry: () => registry.reload(),
      stackOverrides: deps.stackOverrides,
      authorizeTarget: (type) => authorizeChildTarget(registry, record.type, label, type),
      getPropagatedStack: () => {
        const stack = record.lineage.propagatedStack;
        const fallbackModel = model();
        if (!stack || !fallbackModel) return undefined;
        return {
          stack,
          fallbackModel,
          fallbackThinking: record.invocation?.thinking,
          fallbackAllowedThinking: record.invocation?.allowedThinking,
          fallbackThinkingGuidance: record.invocation?.thinkingGuidance,
        };
      },
      scope,
      childrenCanDelegate: record.lineage.remainingDepth > 1,
    },
  );
  return [
    agentTool.toToolDefinition(),
    new GetResultTool(manager, registry, scope).toToolDefinition(),
    new SteerTool(manager, deps.events, scope).toToolDefinition(),
  ] as ToolDefinition[];
}

/** Whether a child running `delegatorType` may spawn `type`. */
export function authorizeChildTarget(
  registry: AgentTypeRegistry,
  delegatorType: string,
  label: string,
  type: string,
): string | undefined {
  const canonical = registry.resolveType(type);
  if (!canonical) return `Unknown agent type: ${JSON.stringify(type)}`;
  const target = registry.resolveAgentConfig(canonical);
  const mode = target.mode ?? "subagent";
  if (target.enabled === false || (mode !== "subagent" && mode !== "all")) {
    return `Agent type ${JSON.stringify(canonical)} is not available as a subagent`;
  }
  if (allowsTarget(registry.findAgentConfig(delegatorType), target)) return;
  return `${label} is not authorized to delegate to ${JSON.stringify(canonical)}.`;
}
