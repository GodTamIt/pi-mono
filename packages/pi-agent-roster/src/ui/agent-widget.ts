/**
 * agent-widget.ts — Persistent widget showing running/completed agents above the editor.
 *
 * Displays a tree of agents with animated spinners, live stats, and activity descriptions.
 * Uses the callback form of setWidget for themed rendering.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentTypeRegistry } from "../config/agent-types.ts";
import type { Subagent } from "../lifecycle/subagent.ts";
import type { SubagentManager, SubagentManagerObserver } from "../lifecycle/subagent-manager.ts";
import type { CompactionInfo } from "../types.ts";
import { ERROR_STATUSES, type Theme } from "./display.ts";
import type { FooterStatus } from "./footer-status.ts";
import { renderWidgetLines, type WidgetAgent } from "./widget-renderer.ts";

// ---- Types ----

/** Minimal agent shape needed for widget lifecycle decisions. */
interface AgentSummary {
  readonly id: string;
  readonly status: string;
  readonly completedAt?: number | undefined;
}

/** Lightweight state snapshot used by AgentWidget.update() to decide what to show. */
export interface WidgetState {
  readonly runningCount: number;
  readonly queuedCount: number;
  readonly hasFinished: boolean;
  /** True when runningCount > 0 || queuedCount > 0. Included for call-site readability. */
  readonly hasActive: boolean;
}

/**
 * Count agents by status and return a lightweight state snapshot.
 * Pure function — no IO, no side effects. Exported for direct unit testing.
 */
export function assembleWidgetState(
  agents: readonly AgentSummary[],
  shouldShowFinished: (agentId: string, status: string) => boolean,
): WidgetState {
  let runningCount = 0;
  let queuedCount = 0;
  let hasFinished = false;
  for (const a of agents) {
    if (a.status === "running") {
      runningCount++;
    } else if (a.status === "queued") {
      queuedCount++;
    } else if (a.completedAt && shouldShowFinished(a.id, a.status)) {
      hasFinished = true;
    }
  }
  const hasActive = runningCount > 0 || queuedCount > 0;
  return { runningCount, queuedCount, hasFinished, hasActive };
}

/** The slice of the TUI the widget factory callback touches. */
export interface TuiSurface {
  readonly terminal: { readonly columns: number };
  readonly mode: "regular" | "fullscreen";
  requestRender(): void;
}

export type UICtx = {
  setStatus(key: string, text: string | undefined): void;
  setWidget(
    key: string,
    content:
      | string[]
      | undefined
      | ((tui: TuiSurface, theme: Theme) => { render(): string[]; invalidate(): void }),
    options?: { placement?: "aboveEditor" | "belowEditor" } | undefined,
  ): void;
};

// ---- Widget manager ----

export class AgentWidget implements SubagentManagerObserver {
  private uiCtx: UICtx | undefined;
  private mode: ExtensionContext["mode"] | undefined;
  private hasUI = false;
  private widgetFrame = 0;
  private widgetInterval: ReturnType<typeof setInterval> | undefined;
  /** Tracks each observed completion so resumed agents get a fresh linger window. */
  private finishedTurnAge = new Map<string, { completedAt: number; age: number }>();
  /** Number of complete subsequent parent turns for which terminal agents remain visible. */
  private static readonly ERROR_LINGER_TURNS = 2;

  /** Whether the widget callback is currently registered with the TUI. */
  private widgetRegistered = false;
  /** Cached TUI reference from widget factory callback, used for fullscreen animation. */
  private tui: TuiSurface | undefined;
  constructor(
    private manager: SubagentManager,
    private registry: AgentTypeRegistry,
    private footerStatus: FooterStatus,
  ) {}

  /** Set the UI context (grabbed from first tool execution). */
  setUICtx(ctx: UICtx, mode: ExtensionContext["mode"] = "tui", hasUI = true) {
    if (ctx === this.uiCtx && mode === this.mode && hasUI === this.hasUI) return;

    if (this.widgetRegistered) this.uiCtx?.setWidget("agents", undefined);
    if (this.widgetInterval) {
      clearInterval(this.widgetInterval);
      this.widgetInterval = undefined;
    }
    this.uiCtx = hasUI ? ctx : undefined;
    this.mode = mode;
    this.hasUI = hasUI;
    this.widgetRegistered = false;
    this.tui = undefined;
    this.update();
  }

  /**
   * Called on each new turn (tool_execution_start).
   * Ages finished agents and clears those that have lingered long enough.
   */
  onTurnStart() {
    // Age all finished agents
    for (const completion of this.finishedTurnAge.values()) {
      completion.age++;
    }
    // Trigger a widget refresh (will filter out expired agents)
    this.update();
  }

  // ---- SubagentManagerObserver: react to lifecycle, self-drive the timer ----

  /** A subagent started running — ensure the update loop is live and render. */
  onSubagentStarted(_record: Subagent) {
    this.startLoop();
  }

  /** A background subagent was created (queued) — ensure the loop is live and render. */
  onSubagentCreated(_record: Subagent) {
    this.startLoop();
  }

  /** A subagent completed — render so the finished state is seeded and shown. */
  onSubagentCompleted(_record: Subagent) {
    this.update();
  }

  /** A nested run finished or a waiting count changed — render; RPC has no refresh timer. */
  onSubagentChanged(_record: Subagent) {
    this.update();
  }

  /** A subagent finished a resume — render so the refreshed result is shown. */
  onSubagentResumed(_record: Subagent) {
    this.update();
  }

  /** A subagent's session compacted — render to refresh the compaction count. */
  onSubagentCompacted(_record: Subagent, _info: CompactionInfo) {
    this.update();
  }

  /** Start the update timer (if not already running) and render immediately. */
  private startLoop() {
    this.ensureTimer();
    this.update();
  }

  /** Ensure the widget update timer is running. */
  private ensureTimer() {
    if (this.mode === "tui") this.widgetInterval ??= setInterval(() => this.update(), 80);
  }

  /** Check if a finished agent should still be shown in the widget. */
  private shouldShowFinished(agentId: string, status: string): boolean {
    const age = this.finishedTurnAge.get(agentId)?.age ?? 0;
    const maxAge = ERROR_STATUSES.has(status) ? AgentWidget.ERROR_LINGER_TURNS : 1;
    // Age advances at turn start. Equality means the requested subsequent turn
    // has begun and must remain visible until the following turn starts.
    return age <= maxAge;
  }

  /**
   * Background agents only — the widget's sole audience (ADR-0004 Decision A).
   * Foreground runs are rendered by the `subagent` tool's inline `onUpdate` stream,
   * so funneling both `listAgents()` call sites through this accessor applies the
   * background predicate exactly once at the source.
   */
  private listBackgroundAgents(): Subagent[] {
    return this.manager
      .listAgents()
      .filter(
        (record) => record.invocation?.runInBackground === true || record.ownerId !== undefined,
      );
  }

  /** Project a live Subagent record onto a pure-data WidgetAgent snapshot. */
  private toWidgetAgent(record: Subagent): WidgetAgent {
    return {
      id: record.id,
      type: record.type,
      status: record.status,
      description: record.description,
      toolUses: record.toolUses,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      error: record.error,
      lifetimeUsage: record.lifetimeUsage,
      compactionCount: record.compactionCount,
      turnCount: record.turnCount,
      maxTurns: record.maxTurns,
      graceTurns: record.graceTurns,
      stack: record.invocation?.stack,
      model: record.invocation?.modelName,
      thinking: record.invocation?.thinking,
      activeTools: record.activeTools,
      responseText: record.responseText,
      contextPercent: record.getContextPercent(),
      ownerId: record.ownerId,
      waitingOn: record.waitingOn,
    };
  }

  /** Delegate rendering to the pure widget-renderer module. */
  private renderWidget(tui: TuiSurface, theme: Theme): string[] {
    return this.renderWidgetAtWidth(tui.terminal.columns, theme);
  }

  private renderWidgetAtWidth(terminalWidth: number, theme: Theme): string[] {
    return renderWidgetLines({
      agents: this.listBackgroundAgents().map((r) => this.toWidgetAgent(r)),
      registry: this.registry,
      spinnerFrame: this.widgetFrame,
      terminalWidth,
      theme,
      shouldShowFinished: (id, status) => this.shouldShowFinished(id, status),
    });
  }

  /**
   * Unregister the widget, clear active-agent counts, stop the interval timer, and
   * purge stale `finishedTurnAge` entries for agents no longer in `backgroundAgents`.
   * Called only from `update`'s idle path — not from `dispose`.
   */
  private clearWidget(backgroundAgents: readonly AgentSummary[]): void {
    if (this.widgetRegistered) {
      this.uiCtx?.setWidget("agents", undefined);
      this.widgetRegistered = false;
      this.tui = undefined;
    }
    this.footerStatus.setAgentCounts(0, 0);
    if (this.widgetInterval) {
      clearInterval(this.widgetInterval);
      this.widgetInterval = undefined;
    }
    for (const [id] of this.finishedTurnAge) {
      if (!backgroundAgents.some((a) => a.id === id)) this.finishedTurnAge.delete(id);
    }
  }

  private updateStatusBar(state: WidgetState): void {
    this.footerStatus.setAgentCounts(state.runningCount, state.queuedCount);
  }

  /**
   * Seed linger tracking for any newly-observed finished agent.
   * The widget owns detection of completions it observes via `listAgents()`,
   * so no external bookkeeping call is needed.
   * Idempotent — only seeds when an entry is absent, so repeated updates within
   * a turn neither reset nor advance the age.
   */
  private seedFinishedAgents(agents: readonly AgentSummary[]): void {
    for (const a of agents) {
      if (!a.completedAt) continue;
      const observed = this.finishedTurnAge.get(a.id);
      if (observed?.completedAt !== a.completedAt) {
        this.finishedTurnAge.set(a.id, { completedAt: a.completedAt, age: 0 });
      }
    }
  }

  /** Force an immediate widget update. */
  update() {
    if (!this.uiCtx || !this.hasUI) return;

    const backgroundAgents = this.listBackgroundAgents();
    this.seedFinishedAgents(backgroundAgents);
    const state = assembleWidgetState(backgroundAgents, (id, status) =>
      this.shouldShowFinished(id, status),
    );

    if (!state.hasActive && !state.hasFinished) {
      this.clearWidget(backgroundAgents);
      return;
    }

    this.updateStatusBar(state);
    this.widgetFrame++;

    if (this.mode !== "tui") {
      const identityTheme: Theme = {
        fg: (_color, text) => text,
        bold: (text) => text,
      };
      this.uiCtx.setWidget("agents", this.renderWidgetAtWidth(100, identityTheme), {
        placement: "aboveEditor",
      });
      this.widgetRegistered = true;
      return;
    }

    // Register the widget callback once. Fullscreen mode can safely animate it;
    // recurring regular-mode renders move terminal scrollback back to the bottom.
    if (!this.widgetRegistered) {
      this.uiCtx.setWidget(
        "agents",
        (tui, theme) => {
          this.tui = tui;
          return {
            render: () => this.renderWidget(tui, theme),
            invalidate: () => {
              // Theme changed — force re-registration so factory captures fresh theme.
              this.widgetRegistered = false;
              this.tui = undefined;
            },
          };
        },
        { placement: "aboveEditor" },
      );
      this.widgetRegistered = true;
    } else if (this.tui?.mode === "fullscreen") {
      // ScrollView preserves its offset in fullscreen mode, so live animation is safe there.
      this.tui.requestRender();
    }
  }

  // fallow-ignore-next-line unused-class-member
  dispose() {
    if (this.widgetInterval) {
      clearInterval(this.widgetInterval);
      this.widgetInterval = undefined;
    }
    if (this.uiCtx) this.uiCtx.setWidget("agents", undefined);
    this.footerStatus.setAgentCounts(0, 0);
    this.widgetRegistered = false;
    this.tui = undefined;
    this.uiCtx = undefined;
    this.mode = undefined;
    this.hasUI = false;
    this.finishedTurnAge.clear();
  }
}
