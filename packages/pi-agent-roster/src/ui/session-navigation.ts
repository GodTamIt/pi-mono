/**
 * Pure selection and transcript sourcing for `/subagents:sessions`.
 */

import {
  buildSessionContext,
  parseSessionEntries,
  type SessionEntry,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AgentConfigLookup } from "../config/agent-types.ts";
import { isRunningStatus, type SubagentStatus } from "../lifecycle/subagent-state.ts";
import type { ContextUsageSnapshot, LifetimeUsage } from "../lifecycle/usage.ts";
import type {
  AgentInvocation,
  AgentSessionEvent,
  SessionMessage,
  SubagentType,
  ThinkingLevel,
} from "../types.ts";
import { formatDuration, getDisplayName } from "./display.ts";

export interface NavigableSubagent {
  readonly id: string;
  readonly type: SubagentType;
  readonly description: string;
  readonly status: SubagentStatus;
  readonly startedAt: number;
  readonly completedAt: number | undefined;
  readonly toolUses: number;
  readonly activeTools: ReadonlyMap<string, string>;
  readonly responseText: string;
  readonly agentMessages: readonly SessionMessage[];
  readonly outputFile: string | undefined;
  readonly lifetimeUsage?: Readonly<LifetimeUsage> | undefined;
  readonly compactionCount?: number | undefined;
  readonly turnCount?: number | undefined;
  readonly maxTurns?: number | undefined;
  readonly invocation?: AgentInvocation | undefined;
  /** The agent that spawned this one; absent when the top-level session did. */
  readonly ownerId?: string | undefined;
  isSessionReady(): boolean;
  subscribeToUpdates(fn: (event: AgentSessionEvent) => void): (() => void) | undefined;
  getToolDefinition(name: string): ToolDefinition | undefined;
  getContextUsage?(): ContextUsageSnapshot | null;
}

/** Live run statistics for the transcript header, re-read on every render. */
export interface TranscriptStats {
  readonly status: SubagentStatus;
  readonly duration: string;
  readonly toolUses: number;
  readonly turnCount: number | undefined;
  readonly maxTurns: number | undefined;
  readonly stack: string | undefined;
  readonly model: string | undefined;
  readonly thinking: string | undefined;
  /** Thinking levels the child's model supports, lowest first, when known. */
  readonly thinkingLevels?: readonly ThinkingLevel[] | undefined;
  /** The agent definition's `allowed_thinking`, when it restricts callers. */
  readonly allowedThinking?: readonly ThinkingLevel[] | undefined;
  /** Null once the child session is released; the snapshot has no live window. */
  readonly context: ContextUsageSnapshot | null;
  readonly compactionCount: number;
  readonly lifetimeUsage: Readonly<LifetimeUsage> | undefined;
}

export interface NavigationIdentity {
  /** Picker value. It is deliberately independent of every rendered field. */
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly status: SubagentStatus;
  readonly duration: string;
  readonly toolUses: number;
  readonly sourceLabel: "live session" | "released snapshot";
  readonly outputFile?: string | undefined;
  /** The agent that spawned this one; absent when the top-level session did. */
  readonly parentId?: string | undefined;
}

export type NavigationEntry = NavigationIdentity &
  (
    | { readonly kind: "live"; readonly record: NavigableSubagent }
    | {
        readonly kind: "snapshot";
        readonly outputFile: string;
        /** The record outlives its released session and still carries run statistics. */
        readonly record: NavigableSubagent;
      }
  );

export interface StreamingState {
  readonly activeTools: ReadonlyMap<string, string>;
  readonly responseText: string;
}

/** A child-owned transcript source. It has no path back into the parent session. */
export interface TranscriptSource {
  getMessages(): readonly SessionMessage[];
  subscribe(onChange: (event?: AgentSessionEvent) => void): (() => void) | undefined;
  streaming(): StreamingState | undefined;
  getToolDefinition(name: string): ToolDefinition | undefined;
}

export function listNavigableAgents(
  agents: readonly NavigableSubagent[],
  registry: AgentConfigLookup,
): NavigationEntry[] {
  const live: NavigationEntry[] = [];
  const snapshots: NavigationEntry[] = [];
  for (const record of agents) {
    const identity = buildIdentity(record, registry);
    if (record.isSessionReady()) {
      live.push({
        ...identity,
        key: `live:${record.id}`,
        kind: "live",
        record,
        sourceLabel: "live session",
      });
    } else if (record.outputFile) {
      snapshots.push({
        ...identity,
        key: `snapshot:${record.id}`,
        kind: "snapshot",
        outputFile: record.outputFile,
        record,
        sourceLabel: "released snapshot",
      });
    }
  }
  return [...live, ...snapshots];
}

export function fileSnapshotSource(
  outputFile: string,
  readFile: (path: string) => string,
): TranscriptSource {
  const sessionEntries = parseSessionEntries(readFile(outputFile)).filter(isTranscriptEntry);
  const { messages } = buildSessionContext(sessionEntries);
  return {
    getMessages: () => messages,
    subscribe: () => undefined,
    streaming: () => undefined,
    getToolDefinition: () => undefined,
  };
}

export function liveSource(record: NavigableSubagent): TranscriptSource {
  return {
    getMessages: () => record.agentMessages,
    subscribe: (onChange) => record.subscribeToUpdates(onChange),
    streaming: () =>
      isRunningStatus(record.status)
        ? { activeTools: record.activeTools, responseText: record.responseText }
        : undefined,
    getToolDefinition: (name) => record.getToolDefinition(name),
  };
}

/** Read the record's current run statistics. */
export function readTranscriptStats(record: NavigableSubagent): TranscriptStats {
  let context: ContextUsageSnapshot | null = null;
  try {
    context = record.getContextUsage?.() ?? null;
  } catch {
    context = null;
  }
  return {
    status: record.status,
    duration: formatDuration(record.startedAt, record.completedAt),
    toolUses: record.toolUses,
    turnCount: record.turnCount,
    maxTurns: record.maxTurns,
    stack: record.invocation?.stack,
    model: record.invocation?.modelName,
    thinking: record.invocation?.thinking,
    context,
    compactionCount: record.compactionCount ?? 0,
    lifetimeUsage: record.lifetimeUsage,
  };
}

/** Keep one corrupt JSON value from hiding the valid path that precedes it. */
function isTranscriptEntry(value: unknown): value is SessionEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.id !== "string" ||
    (entry.parentId !== null && typeof entry.parentId !== "string") ||
    typeof entry.timestamp !== "string"
  ) {
    return false;
  }
  switch (entry.type) {
    case "message":
      return (
        typeof entry.message === "object" &&
        entry.message !== null &&
        typeof (entry.message as Record<string, unknown>).role === "string"
      );
    case "thinking_level_change":
      return typeof entry.thinkingLevel === "string";
    case "model_change":
      return typeof entry.provider === "string" && typeof entry.modelId === "string";
    case "compaction":
      return (
        typeof entry.summary === "string" &&
        typeof entry.firstKeptEntryId === "string" &&
        typeof entry.tokensBefore === "number"
      );
    case "branch_summary":
      return typeof entry.fromId === "string" && typeof entry.summary === "string";
    case "custom":
      return typeof entry.customType === "string";
    case "custom_message":
      return (
        typeof entry.customType === "string" &&
        (typeof entry.content === "string" || Array.isArray(entry.content)) &&
        typeof entry.display === "boolean"
      );
    case "label":
      return typeof entry.targetId === "string";
    case "session_info":
      return entry.name === undefined || typeof entry.name === "string";
    default:
      return false;
  }
}

function buildIdentity(
  record: NavigableSubagent,
  registry: AgentConfigLookup,
): Omit<NavigationIdentity, "key" | "sourceLabel"> {
  return {
    id: record.id,
    name: getDisplayName(record.type, registry),
    description: record.description,
    status: record.status,
    duration: formatDuration(record.startedAt, record.completedAt),
    toolUses: record.toolUses,
    outputFile: record.outputFile,
    ...(record.ownerId ? { parentId: record.ownerId } : {}),
  };
}
