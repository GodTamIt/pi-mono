/**
 * create-subagent-session.ts — Assembly factory for born-complete child sessions (issue #265).
 *
 * `createSubagentSession()` does the assembly portion that the old runner's
 * `runAgent()` did up front: detect the environment, assemble the session config,
 * create the SDK session (with the recursion guard as a tool denylist), publish
 * `spawning`/`session-created`, and bind extensions. It returns a fully usable
 * `SubagentSession` — `Subagent` then only coordinates (turn loop, steer, dispose).
 *
 * The factory takes a resolved `cwd` value, never the WorkspaceProvider: `cwd`
 * is a value the factory consumes directly (detectEnv, assembleSessionConfig,
 * createSession), so threading the provider through here would be a relay smell.
 */

import { dirname } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  SettingsManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type AgentConfigLookup, BUILTIN_TOOL_NAMES } from "../config/agent-types.ts";
import {
  resolvePermittedToolNames,
  unknownPermissionToolNames,
} from "../config/tool-permissions.ts";
import type { EnvInfo } from "../session/env.ts";
import type { ModelRegistry } from "../session/model-resolver.ts";
import { type AssemblerIO, assembleSessionConfig } from "../session/session-config.ts";
import type {
  AgentConfig,
  AgentInvocation,
  ParentSessionInfo,
  ShellExec,
  SubagentType,
  ThinkingLevel,
} from "../types.ts";
import type { ChildLifecyclePublisher } from "./child-lifecycle.ts";
import type { ChildRuntimeBaseline } from "./child-runtime-baseline.ts";
import { SubagentSession } from "./subagent-session.ts";

/**
 * Recursion guard: names of tools registered by this extension that subagents
 * must NOT inherit. Passed to the SDK as a denylist, which it applies whenever
 * it rebuilds the child's tool registry — including the rebuild triggered by a
 * child extension registering a tool of its own. Filtering the active set once
 * after `bindExtensions` would be undone by that rebuild (#725). A child that
 * may delegate receives parent-scoped replacements through `customTools`
 * instead, so only the names it was not given stay excluded.
 */
const EXCLUDED_TOOL_NAMES = ["subagent", "get_subagent_result", "steer_subagent"];

// ── IO boundary ───────────────────────────────────────────────────────────────

/** Minimal resource-loader contract used by the factory. */
export interface ResourceLoaderLike {
  reload(): Promise<void>;
  getExtensions(): {
    extensions: Array<{ tools: ReadonlyMap<string, unknown> }>;
  };
}

/** Minimal session-manager contract used by the factory. */
export interface SessionManagerLike {
  newSession(opts: { parentSession?: string }): string | undefined;
  getSessionFile(): string | undefined;
  getSessionId(): string;
}

/** Options passed to EnvironmentIO/SessionFactoryIO methods. */
export interface ResourceLoaderOptions {
  cwd: string;
  agentDir: string;
  /** Settings the loader resolves packages from; defaults to the ambient ones when absent. */
  settingsManager?: SettingsManager | undefined;
  noPromptTemplates?: boolean | undefined;
  noThemes?: boolean | undefined;
  noContextFiles?: boolean | undefined;
  systemPromptOverride?: (() => string) | undefined;
  /** Override the append system prompt. Receives the current base value; return the replacement. */
  appendSystemPromptOverride?: ((base: string[]) => string[]) | undefined;
}

/** Options passed to SessionFactoryIO.createSession. */
export interface CreateSessionOptions {
  cwd: string;
  agentDir: string;
  sessionManager: SessionManagerLike;
  settingsManager: SettingsManager;
  modelRegistry: ModelRegistry;
  model?: Model<Api> | undefined;
  /** Allowlist: only these tool names are enabled in the session. */
  tools: string[];
  /** Denylist applied after `tools`, on every tool-registry rebuild. */
  excludeTools?: string[] | undefined;
  /** Tools supplied by the parent; they replace same-named extension tools. */
  customTools?: ToolDefinition[] | undefined;
  resourceLoader: ResourceLoaderLike;
  thinkingLevel?: ThinkingLevel | undefined;
}

/**
 * Environment discovery - detect runtime context and resolve directories.
 *
 * Decouples the factory from direct process/SDK reads so each can be stubbed
 * independently in tests.
 */
export interface EnvironmentIO {
  detectEnv: (exec: ShellExec, cwd: string) => Promise<EnvInfo>;
  getAgentDir: () => string;
  deriveSessionDir: (parentSessionFile: string | undefined, effectiveCwd: string) => string;
}

/**
 * Session factory - create SDK objects for a child agent session.
 *
 * Decouples the factory from direct Pi SDK imports and sibling-module IO,
 * making it testable via plain stub objects without vi.mock().
 */
export interface SessionFactoryIO {
  createResourceLoader: (opts: ResourceLoaderOptions) => ResourceLoaderLike;
  createSessionManager: (cwd: string, sessionDir: string) => SessionManagerLike;
  openSessionManager: (path: string, cwd: string) => SessionManagerLike;
  createSettingsManager: (cwd: string, agentDir: string) => SettingsManager;
  /**
   * Settings view the child's resource loader resolves packages from.
   * The composition root decides whether any package extensions are excluded;
   * the identity function reproduces the child's default full inheritance.
   */
  createLoaderSettingsManager: (parent: SettingsManager) => SettingsManager;
  createSession: (opts: CreateSessionOptions) => Promise<{ session: AgentSession }>;
  assemblerIO: AssemblerIO;
}

/**
 * IO boundary injected into createSubagentSession().
 *
 * Intersection of EnvironmentIO and SessionFactoryIO — callers satisfy both
 * sub-interfaces via TypeScript's structural typing.
 */
export type SubagentSessionIO = EnvironmentIO & SessionFactoryIO;

/**
 * Dependencies injected at construction time — the IO boundary plus the two
 * static domain deps (exec, registry) every creation needs.
 */
export interface SubagentSessionDeps {
  io: SubagentSessionIO;
  exec: ShellExec;
  registry: AgentConfigLookup;
  /** Publishes the child-execution lifecycle so consumers can observe it. */
  lifecycle: ChildLifecyclePublisher;
}

/** Per-spawn parameters — the fields that vary per child session. */
export interface CreateSubagentSessionParams {
  baseline: ChildRuntimeBaseline;
  /** Live SDK values resolved only after admission. */
  modelRegistry: ModelRegistry;
  defaultModel?: Model<Api> | undefined;
  type: SubagentType;
  /** Resolved workspace cwd; undefined → parent cwd. */
  cwd?: string | undefined;
  /** Parent session identity (file path + session ID). */
  parentSession?: ParentSessionInfo | undefined;
  model?: Model<Api> | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  invocation?: AgentInvocation | undefined;
  /** Existing child transcript to reconstruct; never a parent transcript. */
  resumeTranscriptPath?: string | undefined;
  /** Parent-scoped delegation tools for a child allowed to spawn its own children. */
  delegationTools?: ToolDefinition[] | undefined;
}

/**
 * Build a born-complete SubagentSession: assemble config, create the SDK
 * session, publish lifecycle events, bind extensions, apply the recursion guard.
 */
export async function createSubagentSession(
  params: CreateSubagentSessionParams,
  deps: SubagentSessionDeps,
): Promise<SubagentSession> {
  const { baseline, type } = params;
  const parentSessionId = params.parentSession?.parentSessionId;
  deps.lifecycle.spawning({
    agentName: type,
    parentSessionId,
    ...(params.invocation?.stack ? { stack: params.invocation.stack } : {}),
    ...(params.invocation?.modelName ? { model: params.invocation.modelName } : {}),
    ...(params.invocation?.thinking ? { thinking: params.invocation.thinking } : {}),
  });

  // Resolve working directory upfront - needed for detectEnv before assembly.
  const effectiveCwd = params.cwd ?? baseline.cwd;
  const env = await deps.io.detectEnv(deps.exec, effectiveCwd);

  // Assemble session configuration (synchronous, no SDK objects).
  const cfg = assembleSessionConfig(
    type,
    {
      cwd: baseline.cwd,
      parentModel: params.defaultModel,
      modelRegistry: params.modelRegistry,
    },
    {
      cwd: params.cwd,
      model: params.model,
      thinkingLevel: params.thinkingLevel,
      thinkingLevelResolved: params.invocation !== undefined,
    },
    env,
    deps.registry,
    deps.io.assemblerIO,
  );

  const agentDir = deps.io.getAgentDir();
  const sessionSettings = deps.io.createSettingsManager(cfg.effectiveCwd, agentDir);
  const loaderSettings = deps.io.createLoaderSettingsManager(sessionSettings);

  // Ambient prompt fragments remain isolated. Context discovery is independently
  // controlled by the profile and is appended by Pi's custom prompt builder.
  const delegationTools = params.delegationTools ?? [];
  const delegated = new Set(delegationTools.map((tool) => tool.name));
  let enabledToolNames: string[] | undefined;
  let loader: ResourceLoaderLike;
  const assemblePrompt = (): string => {
    const availableToolNames = getAvailableToolNames(loader);
    // Delegation tools are always nameable in `permission`, whether or not the
    // child ends up receiving them.
    for (const name of EXCLUDED_TOOL_NAMES) {
      if (!availableToolNames.includes(name)) availableToolNames.push(name);
    }
    validatePermissionTools(type, availableToolNames, cfg.agentConfig);
    enabledToolNames = resolvePermittedToolNames(
      availableToolNames,
      cfg.agentConfig.permission,
    ).filter((name) => delegated.has(name) || !EXCLUDED_TOOL_NAMES.includes(name));
    const prompt = deps.io.assemblerIO.buildAgentPrompt(
      cfg.agentConfig,
      cfg.effectiveCwd,
      env,
      enabledToolNames,
    );
    // Pi treats an empty custom prompt as a request for its default prompt.
    return prompt || " ";
  };
  loader = deps.io.createResourceLoader({
    cwd: cfg.effectiveCwd,
    agentDir,
    settingsManager: loaderSettings,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: !(cfg.agentConfig.contextFiles ?? true),
    systemPromptOverride: assemblePrompt,
    appendSystemPromptOverride: () => [],
  });
  await loader.reload();
  // Test doubles and alternate loaders may not evaluate the override during reload.
  if (!enabledToolNames) assemblePrompt();
  const permittedToolNames = enabledToolNames ?? [];

  // Create a persisted SessionManager so transcripts are written in Pi's
  // official JSONL format. Falls back to a temp directory when the parent
  // session is not persisted (e.g. headless/API mode).
  const sessionDir = params.resumeTranscriptPath
    ? dirname(params.resumeTranscriptPath)
    : deps.io.deriveSessionDir(params.parentSession?.parentSessionFile, cfg.effectiveCwd);
  const sessionManager = params.resumeTranscriptPath
    ? deps.io.openSessionManager(params.resumeTranscriptPath, cfg.effectiveCwd)
    : deps.io.createSessionManager(cfg.effectiveCwd, sessionDir);
  if (!params.resumeTranscriptPath) {
    sessionManager.newSession(
      params.parentSession?.parentSessionId === undefined
        ? {}
        : { parentSession: params.parentSession.parentSessionId },
    );
  }
  const sessionId = sessionManager.getSessionId();

  const { session } = await deps.io.createSession({
    cwd: cfg.effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager: sessionSettings,
    modelRegistry: params.modelRegistry,
    model: cfg.model,
    tools: permittedToolNames,
    excludeTools: EXCLUDED_TOOL_NAMES.filter((name) => !delegated.has(name)),
    ...(delegationTools.length ? { customTools: delegationTools } : {}),
    resourceLoader: loader,
    thinkingLevel: cfg.thinkingLevel,
  });

  const subagentSession = new SubagentSession(session, {
    outputFile: sessionManager.getSessionFile(),
    sessionId,
    sessionDir,
    agentName: type,
    agentMaxTurns: cfg.agentMaxTurns,
    agentGraceTurns: cfg.agentGraceTurns,
    lifecycle: deps.lifecycle,
    invocation: params.invocation,
  });

  // Publish session-created before bindExtensions() so observers (e.g. the
  // permission system) can register the child synchronously and have their
  // entry in place for the first permission check during child extension
  // initialization. The event bus dispatches synchronously, so a synchronous
  // subscriber completes before this returns.
  deps.lifecycle.sessionCreated({
    sessionId,
    parentSessionId,
    ...(params.invocation
      ? {
          agentName: type,
          ...(params.invocation.stack ? { stack: params.invocation.stack } : {}),
          ...(params.invocation.modelName ? { model: params.invocation.modelName } : {}),
          ...(params.invocation.thinking ? { thinking: params.invocation.thinking } : {}),
        }
      : {}),
  });

  try {
    // Bind extensions so that session_start fires and extensions can initialize.
    await session.bindExtensions({});
  } catch (err) {
    // Binding failed after session-created — dispose (child session_shutdown +
    // session.dispose() + emit disposed) before rethrowing so neither the
    // registration nor a partially-initialized extension's resources leak.
    await subagentSession.dispose();
    throw err;
  }

  return subagentSession;
}

function getAvailableToolNames(loader: ResourceLoaderLike): string[] {
  const available = [...BUILTIN_TOOL_NAMES];
  const seen = new Set(available);
  for (const extension of loader.getExtensions().extensions) {
    for (const name of extension.tools.keys()) {
      if (!seen.has(name)) available.push(name);
      seen.add(name);
    }
  }
  return available;
}

function validatePermissionTools(
  type: SubagentType,
  available: readonly string[],
  agent: AgentConfig,
): void {
  const unknown = unknownPermissionToolNames(available, agent.permission);
  if (!unknown.length) return;
  const location = agent.source
    ? `${agent.source}:${agent.name}.md:permission`
    : `agent ${JSON.stringify(type)} permission`;
  throw new Error(
    `${location} references unknown child tools: ${unknown.join(", ")}. Install or enable the child extension that registers them, or remove those permission entries.`,
  );
}
