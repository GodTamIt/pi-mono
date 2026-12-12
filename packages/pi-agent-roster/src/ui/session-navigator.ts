/**
 * The `/subagents:sessions` picker and read-only child transcript overlay.
 */

import {
  type ExtensionCommandContext,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type MarkdownTheme,
  matchesKey,
  stripTerminalSequences,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AgentConfigLookup } from "../config/agent-types.ts";
import type { SubagentStatus } from "../lifecycle/subagent-state.ts";
import type { ContextUsageSnapshot } from "../lifecycle/usage.ts";
import type { ThinkingLevel } from "../types.ts";
import { formatContextPercent, sanitizeTerminalText } from "./display.ts";
import { GLYPHS } from "./glyphs.ts";
import { type RosterPickerItem, showRosterPicker } from "./roster-picker.ts";
import {
  fileSnapshotSource,
  listNavigableAgents,
  liveSource,
  type NavigableSubagent,
  type NavigationIdentity,
  readTranscriptStats,
  type TranscriptSource,
  type TranscriptStats,
} from "./session-navigation.ts";
import { TranscriptContent } from "./transcript-content.ts";
import { statusPresentation } from "./widget-renderer.ts";

const MIN_VIEWPORT = 3;
const VIEWPORT_HEIGHT_PCT = 85;
const OVERLAY_WIDTH_PCT = 90;
/** Narrow terminals keep the previous fixed width (clamped to the terminal). */
const MIN_OVERLAY_WIDTH = 120;
const CONTEXT_BAR_WIDTH = 20;
const MIN_CONTEXT_BAR_WIDTH = 70;
/** Header label column: the longest label, "Thinking", plus two spaces. */
const LABEL_WIDTH = 10;
/** Below this inner width the header drops labels and its least useful rows. */
const NARROW_WIDTH = 60;
const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Pi's themes color each thinking level; the overlay borrows them, as Pi's editor does. */
type OverlayTheme = Pick<Theme, "bold" | "fg"> & Partial<Pick<Theme, "getThinkingBorderColor">>;

export type OverlayComponentFactory<R> = (
  tui: TUI,
  theme: Theme,
  keybindings: unknown,
  done: (result: R) => void,
) => Component;

export type SessionNavigatorUI = Pick<
  ExtensionCommandContext["ui"],
  "custom" | "notify" | "select"
>;

export interface SessionNavigatorParams {
  ui: SessionNavigatorUI;
  mode: ExtensionCommandContext["mode"];
  hasUI: boolean;
  agents: readonly NavigableSubagent[];
  registry: AgentConfigLookup;
  cwd: string;
  readFile: (path: string) => string;
  /** Thinking levels a `provider/model` name supports, when the model is known. */
  thinkingLevels?: ((modelName: string) => readonly ThinkingLevel[] | undefined) | undefined;
}

export interface TranscriptOverlayOptions {
  tui: TUI;
  theme: OverlayTheme;
  source: TranscriptSource;
  session: NavigationIdentity;
  done: (result: undefined) => void;
  cwd: string;
  markdownTheme: MarkdownTheme;
  /** Live run statistics; when omitted the header shows identity only. */
  stats?: (() => TranscriptStats) | undefined;
}

function spawnedBy(entry: NavigationIdentity): string {
  return entry.parentId ? ` · spawned by ${sanitizeTerminalText(entry.parentId)}` : "";
}

export class SessionNavigatorHandler {
  async handle({
    ui,
    mode,
    hasUI,
    agents,
    registry,
    cwd,
    readFile,
    thinkingLevels,
  }: SessionNavigatorParams): Promise<void> {
    const entries = listNavigableAgents(agents, registry);
    if (entries.length === 0) {
      ui.notify("No subagent sessions to view.", "info");
      return;
    }

    const items: RosterPickerItem[] = entries.map((entry) => ({
      value: entry.key,
      label: `${entry.name} · ${entry.status}`,
      description: entry.description,
      secondary: `ID ${entry.id}${spawnedBy(entry)} · ${entry.duration} · ${entry.toolUses} tool uses · ${entry.sourceLabel}`,
    }));
    const selectedKey = await showRosterPicker({ ui, mode, hasUI }, "Subagent sessions", items);
    const entry = entries.find((candidate) => candidate.key === selectedKey);
    if (!entry) return;

    if (mode !== "tui") {
      const output = entry.outputFile ? ` · output ${sanitizeTerminalText(entry.outputFile)}` : "";
      ui.notify(
        `${sanitizeTerminalText(entry.name)} · ${entry.status} · ${entry.duration} · ${entry.toolUses} tool uses · ${entry.sourceLabel} · ID ${sanitizeTerminalText(entry.id)}${spawnedBy(entry)}${output}`,
        "info",
      );
      return;
    }

    let source: TranscriptSource;
    try {
      source =
        entry.kind === "live"
          ? liveSource(entry.record)
          : fileSnapshotSource(entry.outputFile, readFile);
    } catch {
      ui.notify("Could not read the session transcript file.", "error");
      return;
    }

    // Neither fact changes during a run, so read them once rather than per frame.
    const modelName = entry.record.invocation?.modelName;
    const thinkingFacts = {
      thinkingLevels: modelName ? safely(() => thinkingLevels?.(modelName)) : undefined,
      allowedThinking: allowedThinkingOf(registry, entry.record.type),
    };
    await ui.custom<undefined>(
      (tui, theme, _keybindings, done) =>
        new TranscriptOverlay({
          tui,
          theme,
          source,
          session: entry,
          done,
          cwd,
          markdownTheme: getMarkdownTheme(),
          stats: () => ({ ...readTranscriptStats(entry.record), ...thinkingFacts }),
        }),
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: `${OVERLAY_WIDTH_PCT}%`,
          minWidth: MIN_OVERLAY_WIDTH,
          maxHeight: `${VIEWPORT_HEIGHT_PCT}%`,
        },
      },
    );
  }
}

function allowedThinkingOf(
  registry: AgentConfigLookup,
  type: string,
): readonly ThinkingLevel[] | undefined {
  return safely(() => registry.resolveAgentConfig(type).allowedThinking);
}

/** Header extras are optional: a lookup that fails leaves the field out. */
function safely<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export class TranscriptOverlay implements Component {
  private scrollOffset = 0;
  private autoScroll = true;
  private unsubscribe: (() => void) | undefined;
  private closed = false;
  private renderedInnerWidth: number | undefined;
  private renderedViewportHeight: number | undefined;

  private readonly tui: TUI;
  private readonly theme: OverlayTheme;
  private readonly session: NavigationIdentity;
  private readonly done: (result: undefined) => void;
  private readonly content: TranscriptContent;
  private readonly stats: (() => TranscriptStats) | undefined;

  constructor({
    tui,
    theme,
    source,
    session,
    done,
    cwd,
    markdownTheme,
    stats,
  }: TranscriptOverlayOptions) {
    this.tui = tui;
    this.theme = theme;
    this.session = session;
    this.done = done;
    this.stats = stats;
    this.content = new TranscriptContent({ tui, cwd, markdownTheme, source });
    this.unsubscribe = source.subscribe((event) => {
      if (this.closed) return;
      this.content.apply(event);
      this.tui.requestRender();
    });
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) {
      this.close();
      return;
    }

    const totalLines = this.content.lineCount(this.inputWidth());
    const viewportHeight = this.renderedViewportHeight ?? this.viewportHeight(1, 1);
    const maxScroll = Math.max(0, totalLines - viewportHeight);
    let handled = true;

    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "down") || matchesKey(data, "j")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
      this.autoScroll = false;
    } else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "home")) {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (matchesKey(data, "end")) {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    } else {
      handled = false;
    }

    if (handled) this.tui.requestRender();
  }

  render(width: number): string[] {
    if (width < 6) return [];
    const innerWidth = width - 4;
    this.renderedInnerWidth = innerWidth;
    const stats = this.readStats();
    const header = this.header(innerWidth, stats);
    const totalLines = this.content.lineCount(innerWidth);
    const footer = this.footer(innerWidth, stats, totalLines, this.scrollOffset);
    const viewportHeight = this.viewportHeight(header.length, footer.length);
    this.renderedViewportHeight = viewportHeight;
    const maxScroll = Math.max(0, totalLines - viewportHeight);
    if (this.autoScroll) this.scrollOffset = maxScroll;
    const visibleStart = Math.min(this.scrollOffset, maxScroll);
    const visible = this.content.slice(innerWidth, visibleStart, viewportHeight);
    const finalFooter = this.footer(innerWidth, stats, totalLines, visibleStart);

    const border = this.borderPaint(stats);
    const row = (content: string): string => {
      const clipped = clipToWidth(content, innerWidth);
      const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
      return `${border("│")} ${clipped}${padding} ${border("│")}`;
    };
    const divider = border(`├${"─".repeat(width - 2)}┤`);
    const lines = [this.topBorder(width, stats, border)];
    lines.push(...header.map(row), divider);
    for (let index = 0; index < viewportHeight; index++) lines.push(row(visible[index] ?? ""));
    lines.push(divider, ...finalFooter.map(row));
    lines.push(border(`╰${"─".repeat(width - 2)}╯`));
    return lines;
  }

  invalidate(): void {
    this.content.invalidate();
  }

  dispose(): void {
    this.closed = true;
    this.releaseSubscription();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseSubscription();
    this.done(undefined);
  }

  private releaseSubscription(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** The border takes the child's thinking color, like Pi's editor border. */
  private borderPaint(stats: TranscriptStats | undefined): (text: string) => string {
    const level = thinkingLevelOf(stats?.thinking);
    if (level && this.theme.getThinkingBorderColor) return this.theme.getThinkingBorderColor(level);
    return (text) => this.theme.fg("border", text);
  }

  /** `╭─ ● name running ──── live session ─╮`, dropping the right label before the title. */
  private topBorder(
    width: number,
    stats: TranscriptStats | undefined,
    border: (text: string) => string,
  ): string {
    const status = stats?.status ?? this.session.status;
    const presentation = statusPresentation(status);
    const icon = this.theme.fg(presentation.color, statusIcon(status));
    const name = this.theme.bold(sanitizeTerminalText(this.session.name));
    const state = this.theme.fg(presentation.color, presentation.text);
    const title = ` ${icon} ${name} ${state} `;
    const label = ` ${this.theme.fg("dim", sanitizeTerminalText(this.session.sourceLabel))} `;
    const available = width - 4;
    const fitted = visibleWidth(title) <= available ? title : clipToWidth(title, available, "");
    const right = visibleWidth(fitted) + visibleWidth(label) <= available ? label : "";
    const fill = "─".repeat(Math.max(0, available - visibleWidth(fitted) - visibleWidth(right)));
    return `${border("╭─")}${fitted}${border(fill)}${right}${border("─╮")}`;
  }

  private header(width: number, stats: TranscriptStats | undefined): string[] {
    const available = Math.max(1, width);
    const narrow = available < NARROW_WIDTH;
    const dim = (text: string) => this.theme.fg("dim", text);
    const lines: string[] = [];
    if (this.session.description && available >= 20) {
      const description = sanitizeTerminalText(this.session.description);
      lines.push(...boundedWrap(description, available, narrow ? 1 : 2));
    }
    const session = [
      `ID ${sanitizeTerminalText(this.session.id)}`,
      this.session.parentId ? `spawned by ${sanitizeTerminalText(this.session.parentId)}` : "",
      narrow ? sanitizeTerminalText(this.session.sourceLabel) : "",
    ]
      .filter(Boolean)
      .map(dim);
    if (!stats || available < 20) {
      lines.push(...packParts(session, dim(" · "), available).slice(0, 2));
      return lines;
    }
    const rows: Array<[string, string[]]> = [
      ["Session", session],
      ["Model", this.modelParts(stats)],
      ["Thinking", this.thinkingParts(stats, available)],
      ["Context", this.contextParts(stats, available)],
      ["Run", this.runParts(stats)],
      ["Tokens", this.tokenParts(stats)],
    ];
    if (lines.length > 0 && !narrow) lines.push("");
    // Narrow panes keep the rows that change during a run, so the viewport survives.
    const kept = narrow
      ? rows.filter(([label]) => ["Thinking", "Context", "Run"].includes(label))
      : rows;
    for (const [label, parts] of kept) lines.push(...this.labeledRow(label, parts, available));
    return lines;
  }

  /** A dim label column, then the parts packed into the rest of the row. */
  private labeledRow(label: string, parts: readonly string[], width: number): string[] {
    if (parts.length === 0) return [];
    const separator = this.theme.fg("dim", " · ");
    if (width < NARROW_WIDTH) {
      const tag = this.theme.fg("dim", `${label.toLowerCase()} `);
      return packParts([`${tag}${parts[0]}`, ...parts.slice(1)], separator, width).slice(0, 1);
    }
    const valueWidth = width - LABEL_WIDTH;
    return packParts(parts, separator, valueWidth).map(
      (line, index) =>
        `${index === 0 ? this.theme.fg("dim", label.padEnd(LABEL_WIDTH)) : " ".repeat(LABEL_WIDTH)}${line}`,
    );
  }

  private readStats(): TranscriptStats | undefined {
    try {
      return this.stats?.();
    } catch {
      return undefined;
    }
  }

  private modelParts(stats: TranscriptStats): string[] {
    const dim = (text: string) => this.theme.fg("dim", text);
    return [
      stats.model ? sanitizeTerminalText(stats.model) : dim("default"),
      ...(stats.stack ? [`${dim("stack ")}${sanitizeTerminalText(stats.stack)}`] : []),
    ];
  }

  /**
   * The level, a gauge over the levels the model supports (each cell in its
   * level's color), and the range the agent allows. Thinking levels mean
   * different things on different models, so the range is the useful context.
   */
  private thinkingParts(stats: TranscriptStats, width: number): string[] {
    const dim = (text: string) => this.theme.fg("dim", text);
    const level = thinkingLevelOf(stats.thinking);
    if (!level) {
      return [stats.thinking ? sanitizeTerminalText(stats.thinking) : dim("off")];
    }
    const paint = (cell: ThinkingLevel, text: string) =>
      this.theme.getThinkingBorderColor
        ? this.theme.getThinkingBorderColor(cell)(text)
        : this.theme.fg("accent", text);
    const supported = stats.thinkingLevels?.filter((item) => THINKING_LEVELS.includes(item));
    const current = this.theme.bold(paint(level, level));
    const parts: string[] = [];
    if (supported && supported.length > 0 && width >= NARROW_WIDTH) {
      const reached = THINKING_LEVELS.indexOf(level);
      const gauge = supported
        .map((cell) => (THINKING_LEVELS.indexOf(cell) <= reached ? paint(cell, "▰") : dim("▱")))
        .join("");
      parts.push(`${gauge} ${current}`);
      const first = supported[0];
      const last = supported.at(-1);
      if (first && last) {
        parts.push(
          dim(first === last ? `model supports ${first}` : `model range ${first}–${last}`),
        );
      }
    } else {
      parts.push(current);
    }
    if (stats.allowedThinking?.length) {
      parts.push(dim(`allowed ${stats.allowedThinking.join(", ")}`));
    }
    return parts;
  }

  private contextParts(stats: TranscriptStats, width: number): string[] {
    const dim = (text: string) => this.theme.fg("dim", text);
    const context = stats.context;
    const parts: string[] = [];
    const percent = context?.percent ?? null;
    if (percent !== null) {
      const bar = width >= MIN_CONTEXT_BAR_WIDTH ? `${this.contextBar(percent)} ` : "";
      parts.push(`${bar}${this.theme.fg(contextColor(percent), formatContextPercent(percent))}`);
    }
    if (!context) {
      parts.push(dim("unavailable after release"));
    } else {
      const used = context.tokens === null ? "?" : compactCount(context.tokens);
      const window = context.contextWindow ? ` / ${compactCount(context.contextWindow)}` : "";
      parts.push(`${used}${window}${dim(" tokens")}`);
    }
    const free = freeTokens(context);
    if (free !== undefined) parts.push(dim(`${compactCount(free)} free`));
    const compactions = stats.compactionCount;
    if (compactions > 0) {
      parts.push(dim(`${compactions} ${compactions === 1 ? "compaction" : "compactions"}`));
    }
    return parts;
  }

  private runParts(stats: TranscriptStats): string[] {
    const dim = (text: string) => this.theme.fg("dim", text);
    return [
      ...(stats.turnCount !== undefined
        ? [`${dim("turn ")}${stats.turnCount}/${stats.maxTurns ?? "∞"}`]
        : []),
      `${stats.toolUses}${dim(stats.toolUses === 1 ? " tool use" : " tool uses")}`,
      dim(sanitizeTerminalText(stats.duration)),
    ];
  }

  private tokenParts(stats: TranscriptStats): string[] {
    const usage = stats.lifetimeUsage;
    if (!usage) return [];
    const dim = (text: string) => this.theme.fg("dim", text);
    return [
      `${compactCount(usage.input)}${dim(" in")}`,
      `${compactCount(usage.output)}${dim(" out")}`,
      `${compactCount(usage.cacheWrite)}${dim(" cache write")}`,
      `${compactCount(usage.input + usage.output + usage.cacheWrite)}${dim(" total")}`,
    ];
  }

  private contextBar(percent: number): string {
    const clamped = Math.max(0, Math.min(100, percent));
    const filled = Math.round((clamped / 100) * CONTEXT_BAR_WIDTH);
    return (
      this.theme.fg(contextColor(percent), "█".repeat(filled)) +
      this.theme.fg("dim", "░".repeat(CONTEXT_BAR_WIDTH - filled))
    );
  }

  /** Live status on the left; scroll position and keys on the right. */
  private footer(
    width: number,
    stats: TranscriptStats | undefined,
    totalLines: number,
    visibleStart: number,
  ): string[] {
    const dim = (text: string) => this.theme.fg("dim", text);
    const viewport = this.renderedViewportHeight ?? MIN_VIEWPORT;
    const percent =
      totalLines <= viewport
        ? "100%"
        : `${Math.round(((Math.min(visibleStart, totalLines) + viewport) / totalLines) * 100)}%`;
    const controls =
      width < 50
        ? "↑↓/jk scroll · q close"
        : width < 90
          ? "↑↓/jk · PgUp/Dn · q/Esc close"
          : "↑↓/jk · PgUp/PgDn · Home/End · q/Esc/Ctrl+C close";
    const navigation = dim(`${totalLines} lines · ${percent}   ${controls}`);
    const full = stats ? this.statusStrip(stats, false) : "";
    const status = visibleWidth(full) <= width || !stats ? full : this.statusStrip(stats, true);
    if (!status)
      return this.splitRow(dim(`${totalLines} lines · ${percent}`), dim(controls), width);
    if (visibleWidth(status) + visibleWidth(navigation) + 2 <= width) {
      return [
        `${status}${" ".repeat(width - visibleWidth(status) - visibleWidth(navigation))}${navigation}`,
      ];
    }
    return [
      clipToWidth(status, width),
      ...this.splitRow(dim(`${totalLines} lines · ${percent}`), dim(controls), width),
    ];
  }

  /** `● running · high thinking · ctx 42% · turn 7/30`, or `● running · high · 42%` compact. */
  private statusStrip(stats: TranscriptStats, compact: boolean): string {
    const dim = (text: string) => this.theme.fg("dim", text);
    const presentation = statusPresentation(stats.status);
    const level = thinkingLevelOf(stats.thinking);
    const thinking = level
      ? `${this.theme.getThinkingBorderColor ? this.theme.getThinkingBorderColor(level)(level) : level}${compact ? "" : dim(" thinking")}`
      : undefined;
    const percent = stats.context?.percent ?? null;
    const parts = [
      this.theme.fg(presentation.color, `${statusIcon(stats.status)} ${presentation.text}`),
      thinking,
      percent !== null
        ? `${compact ? "" : dim("ctx ")}${this.theme.fg(contextColor(percent), formatContextPercent(percent))}`
        : undefined,
      stats.turnCount !== undefined && !compact
        ? `${dim("turn ")}${stats.turnCount}/${stats.maxTurns ?? "∞"}`
        : undefined,
    ].filter((part): part is string => part !== undefined);
    return parts.join(dim(" · "));
  }

  private splitRow(left: string, right: string, width: number): string[] {
    if (visibleWidth(left) + visibleWidth(right) + 1 > width) return [left, right];
    return [`${left}${" ".repeat(width - visibleWidth(left) - visibleWidth(right))}${right}`];
  }

  private inputWidth(): number {
    return this.renderedInnerWidth ?? Math.max(1, overlayWidth(this.tui.terminal.columns) - 4);
  }

  private viewportHeight(headerLines: number, footerLines: number): number {
    const maxRows = Math.floor((this.tui.terminal.rows * VIEWPORT_HEIGHT_PCT) / 100);
    const chromeLines = 4 + headerLines + footerLines;
    return Math.max(MIN_VIEWPORT, maxRows - chromeLines);
  }
}

function statusIcon(status: SubagentStatus): string {
  return statusPresentation(status).icon || GLYPHS.agentsActive;
}

function thinkingLevelOf(value: string | undefined): ThinkingLevel | undefined {
  return THINKING_LEVELS.find((level) => level === value);
}

function boundedWrap(text: string, width: number, maxLines: number): string[] {
  const lines = wrapTextWithAnsi(text, width);
  if (lines.length <= maxLines) return lines;
  const visible = lines.slice(0, maxLines);
  visible[maxLines - 1] = clipToWidth(`${visible[maxLines - 1] ?? ""}…`, width, "…");
  return visible;
}

function clipToWidth(text: string, width: number, ellipsis?: string): string {
  const clipped = truncateToWidth(text, width, ellipsis);
  return text.includes("\u001b") ? clipped : stripTerminalSequences(clipped);
}

/** Mirror pi-tui's overlay layout for the configured width options. */
function overlayWidth(columns: number): number {
  const percentWidth = Math.floor((columns * OVERLAY_WIDTH_PCT) / 100);
  return Math.max(1, Math.min(columns, Math.max(percentWidth, MIN_OVERLAY_WIDTH)));
}

/** Thresholds match the token annotations elsewhere: <70% calm, 70–85% warning, ≥85% error. */
function contextColor(percent: number): "accent" | "warning" | "error" {
  return percent >= 85 ? "error" : percent >= 70 ? "warning" : "accent";
}

function freeTokens(context: ContextUsageSnapshot | null): number | undefined {
  if (!context || context.tokens === null || context.contextWindow === undefined) return undefined;
  return Math.max(0, context.contextWindow - context.tokens);
}

/** Token count without a unit: "950", "33.8k", "1.2M". */
function compactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

/** Pack parts into rows, breaking only between parts; an over-wide part is clipped. */
function packParts(parts: readonly string[], separator: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const part of parts) {
    const safePart = visibleWidth(part) <= width ? part : clipToWidth(part, width);
    const candidate = row ? `${row}${separator}${safePart}` : safePart;
    if (row && visibleWidth(candidate) > width) {
      rows.push(row);
      row = safePart;
    } else {
      row = candidate;
    }
  }
  if (row) rows.push(row);
  return rows;
}
