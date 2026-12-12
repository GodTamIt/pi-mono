/**
 * subagent-session.ts — The born-complete child-session value object (issue #265).
 *
 * A SubagentSession wraps one SDK AgentSession plus its turn-driving and teardown.
 * It is born complete: `createSubagentSession()` returns a fully usable instance
 * (session created, extensions bound, recursion guard applied), so the only thing
 * left for `Subagent` to do is coordinate — drive the turn loop, steer, dispose.
 *
 * Turn driving lives here, on the object that owns the AgentSession, rather than
 * reaching through `subagentSession.session` from `Subagent` (Law of Demeter).
 */

import type {
  AgentSession,
  AgentSessionEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { extractText } from "../session/context.ts";
import { getAgentConversation } from "../session/conversation.ts";
import type { AgentInvocation, SessionMessage } from "../types.ts";
import type { ChildLifecyclePublisher } from "./child-lifecycle.ts";
import { emitChildSessionShutdown } from "./child-shutdown.ts";
import { normalizeMaxTurns } from "./turn-limits.ts";
import {
  type ContextUsageSnapshot,
  getSessionContextPercent,
  getSessionContextUsage,
  type SessionStatsLike,
} from "./usage.ts";

/** Outcome of one turn loop. */
export interface TurnLoopResult {
  responseText: string;
  /** True if the agent was hard-aborted (max turns + grace exceeded). */
  aborted: boolean;
  /** True if the agent was steered to wrap up (soft turn limit) but finished in time. */
  steered: boolean;
}

/** Per-call options for the initial run's turn loop. */
export interface TurnLoopOptions {
  /** Per-call max-turns override — highest precedence. */
  maxTurns?: number | undefined;
  /** Runtime-config fallback when neither per-call nor per-agent limit is set. */
  defaultMaxTurns?: number | undefined;
  /** Grace turns after the soft-limit steer message before a hard abort. */
  graceTurns?: number | undefined;
  signal?: AbortSignal | undefined;
  /**
   * Runs after the prompt's segment and before the run finishes. Further
   * segments it starts, such as deliveries of the child's own completed
   * agents, share the run's turn budgets.
   */
  afterPrompt?: ((run: TurnRun) => Promise<void>) | undefined;
}

/** Session-level facts known at creation, supplied by the factory. */
export interface SubagentSessionMeta {
  /** Path to the persisted session JSONL file, if the session was persisted. */
  outputFile: string | undefined;
  /** Child session id — the registry key carried on session-created/disposed events. */
  sessionId: string;
  /** Child session directory — carried on the completed event as transcript location. */
  sessionDir: string;
  agentName: string;
  /** Per-agent max-turns from the resolved agent config — middle precedence. */
  agentMaxTurns: number | undefined;
  /** Per-agent grace-turns from the resolved agent config. */
  agentGraceTurns: number | undefined;
  lifecycle: ChildLifecyclePublisher;
  invocation?: AgentInvocation | undefined;
}

/**
 * One child AgentSession plus its turn-driving and teardown — born complete.
 */
export class SubagentSession {
  private disposed = false;

  constructor(
    private readonly _session: AgentSession,
    private readonly meta: SubagentSessionMeta,
  ) {}

  /**
   * Wrapped session — for lifecycle-internal use only.
   * @internal consumers outside lifecycle/ use the delegate methods below.
   */
  get session(): AgentSession {
    return this._session;
  }

  get outputFile(): string | undefined {
    return this.meta.outputFile;
  }

  /** Stable child session identity used by read-only lifecycle UI. */
  get sessionId(): string {
    return this.meta.sessionId;
  }

  /** Drive the initial run's turn loop; emits `completed` on success. */
  async runTurnLoop(prompt: string, opts: TurnLoopOptions): Promise<TurnLoopResult> {
    const run = new TurnRun(this._session, this.meta, opts);
    await run.prompt(prompt);
    await opts.afterPrompt?.(run);
    return run.finish();
  }

  /** Re-prompt the same child-owned session with independently resolved budgets. */
  async resumeTurnLoop(task: string, opts: TurnLoopOptions): Promise<string> {
    const result = await this.runTurnLoop(task, opts);
    return result.responseText;
  }

  /** Deliver a steer to the live session. */
  async steer(message: string): Promise<void> {
    await this._session.steer(message);
  }

  /** Return the session's conversation as formatted text. */
  getConversation(): string {
    return getAgentConversation(this._session);
  }

  /** Return the session context window utilization (0-100), or null when unavailable. */
  getContextPercent(): number | null {
    return getSessionContextPercent(this._session);
  }

  /** Return context-window tokens, size, and utilization, or null when unavailable. */
  getContextUsage(): ContextUsageSnapshot | null {
    return getSessionContextUsage(this._session);
  }

  /** Subscribe to session events. Satisfies `SubscribableSession`. */
  subscribe(fn: (event: AgentSessionEvent) => void): () => void {
    return this._session.subscribe(fn);
  }

  /** Return session token statistics. Satisfies `SessionLike`. */
  getSessionStats(): SessionStatsLike {
    return this._session.getSessionStats();
  }

  /** The session's message history. */
  get messages(): readonly unknown[] {
    return this._session.messages as readonly unknown[];
  }

  /** The session's message history, typed for Pi's session-rendering machinery. */
  get agentMessages(): readonly SessionMessage[] {
    return this._session.messages;
  }

  /** Resolve a registered tool definition by name, for Pi's tool-execution components. */
  getToolDefinition(name: string): ToolDefinition | undefined {
    return this._session.getToolDefinition(name);
  }

  /**
   * Tear down: child `session_shutdown` + session.dispose() + emit `disposed`
   * (registry unregister).
   *
   * The order is load-bearing. The shutdown emit runs first because
   * `AgentSession.dispose()` invalidates the extension runner, after which every
   * handler's context throws (#709). The `disposed` event runs last because it
   * unregisters the child from the permission system, so a shutdown handler
   * still resolves against a live registration.
   *
   * Idempotent: the guard is set before the first await, so concurrent callers
   * (a retention sweep racing a manager teardown) emit and dispose exactly once.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await emitChildSessionShutdown(this._session);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- dispose may not exist on all session implementations
    this._session.dispose?.();
    this.meta.lifecycle.disposed({ sessionId: this.meta.sessionId });
  }
}

/** A custom message delivered into a child session as its own turn. */
export interface TurnMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}

/** One run of a child session: one or more prompt segments sharing turn budgets. */
export class TurnRun {
  private turnCount = 0;
  private softLimitReached = false;
  private aborted = false;
  private responseText = "";
  private readonly maxTurns: number | undefined;
  private readonly graceTurns: number | undefined;

  constructor(
    private readonly session: AgentSession,
    private readonly meta: SubagentSessionMeta,
    private readonly opts: TurnLoopOptions,
  ) {
    this.maxTurns = normalizeMaxTurns(opts.maxTurns ?? meta.agentMaxTurns ?? opts.defaultMaxTurns);
    this.graceTurns = opts.graceTurns ?? meta.agentGraceTurns;
  }

  /** True once the hard turn limit aborted the run or its signal fired. */
  get exhausted(): boolean {
    return this.aborted || this.opts.signal?.aborted === true;
  }

  /** The signal that stops the whole run. */
  get signal(): AbortSignal | undefined {
    return this.opts.signal;
  }

  /** Run one segment that starts from a user prompt. */
  prompt(text: string): Promise<void> {
    return this.segment(() => this.session.prompt(text));
  }

  /** Run one segment that starts from steering text, never run as a command or template. */
  steer(text: string): Promise<void> {
    return this.segment(() => this.session.prompt(text, { expandPromptTemplates: false }));
  }

  /** Run one segment that starts from custom messages, delivered together. */
  deliver(messages: readonly TurnMessage[]): Promise<void> {
    return this.segment(async () => {
      const last = messages.at(-1);
      if (!last) return;
      for (const message of messages.slice(0, -1)) {
        await this.session.sendCustomMessage(message, { triggerTurn: false });
      }
      await this.session.sendCustomMessage(last, { triggerTurn: true });
    });
  }

  /** Emit `completed` and report the run's outcome. */
  finish(): TurnLoopResult {
    this.meta.lifecycle.completed({
      sessionDir: this.meta.sessionDir,
      agentName: this.meta.agentName,
      aborted: this.aborted,
      steered: this.softLimitReached,
      stack: this.meta.invocation?.stack,
      model: this.meta.invocation?.modelName,
      thinking: this.meta.invocation?.thinking,
    });
    return {
      responseText: this.responseText,
      aborted: this.aborted,
      steered: this.softLimitReached,
    };
  }

  private async segment(drive: () => Promise<void>): Promise<void> {
    const session = this.session;
    const { maxTurns, graceTurns } = this;
    const unsubTurns = session.subscribe((event: AgentSessionEvent) => {
      if (event.type !== "turn_end" || maxTurns == null) return;
      this.turnCount++;
      const isFinalResponse =
        event.message.role === "assistant" && event.message.stopReason === "stop";
      if (!this.softLimitReached && this.turnCount >= maxTurns && !isFinalResponse) {
        this.softLimitReached = true;
        void session.steer(
          "You have reached your turn limit. Wrap up immediately: follow your required output format exactly and emit the final answer once.",
        );
        if (graceTurns === 0) {
          this.aborted = true;
          void session.abort();
        }
      } else if (
        this.softLimitReached &&
        graceTurns !== undefined &&
        this.turnCount >= maxTurns + graceTurns &&
        !isFinalResponse
      ) {
        this.aborted = true;
        void session.abort();
      }
    });

    const collector = collectResponseText(session);
    const cleanupAbort = forwardAbortSignal(session, this.opts.signal);
    try {
      await drive();
    } finally {
      unsubTurns();
      collector.unsubscribe();
      cleanupAbort();
    }
    this.responseText = collector.getText().trim() || getLastAssistantText(session);
  }
}

// ── Private turn-loop helpers ───────────────────────────────────────────────────

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
  let text = "";
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "message_start") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
  });
  return { getText: () => text, unsubscribe };
}

/** Get the last assistant text from the completed session history. */
function getLastAssistantText(session: AgentSession): string {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i];
    if (msg?.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal | undefined): () => void {
  if (!signal) return () => {};
  const onAbort = (): void => {
    void session.abort();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}
