/**
 * scope.ts — Who is delegating, and what that delegator may see and spawn.
 *
 * The top-level session and every delegating child each get a scope. Tools
 * consult it instead of assuming the primary session is the only delegator.
 */

import { normalizeAgentId } from "../config/custom-agents.ts";
import type { AgentConfig } from "../types.ts";

/** Where a child sits in the delegation tree. */
export interface SubagentLineage {
  /** The agent that spawned this child; undefined when the top-level session did. */
  readonly ownerId?: string | undefined;
  /** 1 for the top-level session's children. */
  readonly depth: number;
  /** Levels this child may still spawn below itself. */
  readonly remainingDepth: number;
  /** Roster primary stack name that propagates through the whole tree. */
  readonly propagatedStack?: string | undefined;
}

export const TOP_LEVEL_CHILD_LINEAGE: SubagentLineage = { depth: 1, remainingDepth: 0 };

/** The record fields a scope inspects. */
export interface ScopedRecord {
  readonly ownerId: string | undefined;
}

/** An agent a blocking wait ends on. */
export interface AwaitedRecord {
  isActive(): boolean;
}

export interface DelegationScope {
  /** Agent that owns children spawned here; undefined for the top-level session. */
  readonly ownerId: string | undefined;
  /** Lineage for a new child running `target`, or why this delegator cannot spawn one. */
  lineageFor(target: AgentConfig): SubagentLineage | string;
  /** Whether this delegator may inspect or steer `record`. */
  canAccess(record: ScopedRecord): boolean;
  /** Whether this delegator spawned `record`, so it may resume and collect it. */
  owns(record: ScopedRecord): boolean;
  /**
   * Run a blocking wait with this delegator's concurrency slot released.
   * `awaiting` names the agents whose settling ends the wait, when known.
   */
  whileBlocked<T>(wait: () => Promise<T>, awaiting?: readonly AwaitedRecord[]): Promise<T>;
}

export interface DelegatorDepth {
  /** Depth of the delegator itself: 0 for the top-level session. */
  depth: number;
  /** Levels the delegator may spawn below itself, before the global cap. */
  remainingDepth: number;
  /** Global `maxDepth` setting, read live. */
  maxDepth: number;
}

/**
 * Lineage for a child of `target` spawned by a delegator at `delegator.depth`.
 * The child may delegate further only when its own `max_depth` opts in.
 */
export function childLineage(
  delegator: DelegatorDepth & { ownerId?: string | undefined; propagatedStack?: string },
  target: AgentConfig,
  label: string,
): SubagentLineage | string {
  const available = Math.min(delegator.remainingDepth, delegator.maxDepth - delegator.depth);
  if (available < 1) {
    return `${label} cannot spawn subagents: no delegation depth is left (max_depth or the maxDepth setting).`;
  }
  const depth = delegator.depth + 1;
  return {
    ...(delegator.ownerId ? { ownerId: delegator.ownerId } : {}),
    depth,
    remainingDepth: Math.max(
      0,
      Math.min(available - 1, target.maxDepth ?? 0, delegator.maxDepth - depth),
    ),
    ...(delegator.propagatedStack ? { propagatedStack: delegator.propagatedStack } : {}),
  };
}

/** Levels a primary may spawn below itself: unlimited within the cap unless it sets `max_depth`. */
export function primaryRemainingDepth(primary: AgentConfig | undefined, maxDepth: number): number {
  return Math.min(primary?.maxDepth ?? maxDepth, maxDepth);
}

/** Whether `delegator`'s `allowed_agents` list admits `target`. Omission admits every agent. */
export function allowsTarget(delegator: AgentConfig | undefined, target: AgentConfig): boolean {
  if (!delegator?.allowedAgents) return true;
  const allowed = new Set(delegator.allowedAgents.map(normalizeAgentId));
  return allowed.has(normalizeAgentId(target.id ?? target.name));
}

/** A scope for the top-level session: it may inspect and steer every agent in the tree. */
export function topLevelScope(options: {
  lineageFor?: ((target: AgentConfig) => SubagentLineage | string) | undefined;
}): DelegationScope {
  return {
    ownerId: undefined,
    lineageFor: options.lineageFor ?? (() => TOP_LEVEL_CHILD_LINEAGE),
    canAccess: () => true,
    owns: (record) => record.ownerId === undefined,
    whileBlocked: (wait) => wait(),
  };
}

/** A scope for a delegating child: it sees only the agents it spawned. */
export function childScope(options: {
  ownerId: string;
  lineageFor: (target: AgentConfig) => SubagentLineage | string;
  whileBlocked: <T>(wait: () => Promise<T>, awaiting?: readonly AwaitedRecord[]) => Promise<T>;
}): DelegationScope {
  return {
    ownerId: options.ownerId,
    lineageFor: options.lineageFor,
    canAccess: (record) => record.ownerId === options.ownerId,
    owns: (record) => record.ownerId === options.ownerId,
    whileBlocked: options.whileBlocked,
  };
}
