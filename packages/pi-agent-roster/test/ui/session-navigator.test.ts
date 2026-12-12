import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AgentTypeRegistry } from "../../src/config/agent-types.ts";
import type { AgentConfig, SessionMessage, ThinkingLevel } from "../../src/types.ts";
import type { TranscriptSource, TranscriptStats } from "../../src/ui/session-navigation.ts";
import {
  SessionNavigatorHandler,
  TranscriptOverlay,
  type TranscriptOverlayOptions,
} from "../../src/ui/session-navigator.ts";
import { makeNavigable } from "../helpers/make-navigable.ts";
import { TEST_AGENTS } from "../helpers/test-agents.ts";
import { fakeSource, mockTui } from "../helpers/transcript-fixtures.ts";

const registry = new AgentTypeRegistry(() => new Map());

// Pi's per-entry components read the global interactive theme; Pi initializes it
// at startup before any command runs. Tests must initialize it explicitly.
beforeAll(() => initTheme(undefined, false));

function ansiTheme() {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
}

/** Indices of the two full-width `├───┤` dividers around the viewport. */
function dividerIndices(lines: readonly string[]): number[] {
  return lines.flatMap((line, index) => (line.startsWith("├") ? [index] : []));
}

/** The wide header row for `label`, without its border and label column. */
function headerRow(lines: readonly string[], label: string): string {
  const prefix = `│ ${label.padEnd(10)}`;
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (!line) throw new Error(`header row ${label} missing`);
  return line.slice(prefix.length, -1).trimEnd();
}

/** Rows between the closing divider and the bottom border. */
function footerRows(lines: readonly string[]): string[] {
  const closing = dividerIndices(lines).at(-1);
  if (closing === undefined) throw new Error("closing divider missing");
  return lines.slice(closing + 1, -1).map((line) => line.slice(2, -1).trimEnd());
}

function makeStats(overrides: Partial<TranscriptStats> = {}): TranscriptStats {
  return {
    status: "running",
    duration: "65.0s (running)",
    toolUses: 12,
    turnCount: 4,
    maxTurns: undefined,
    stack: "deep",
    model: "anthropic/claude-opus",
    thinking: "high",
    context: { tokens: 45_200, contextWindow: 200_000, percent: 22.6 },
    compactionCount: 1,
    lifetimeUsage: { input: 120_000, output: 8_400, cacheWrite: 30_000 },
    ...overrides,
  };
}

function makeOverlay(
  opts: {
    source?: TranscriptSource;
    done?: (r: undefined) => void;
    tui?: TUI;
    stats?: () => TranscriptStats;
    theme?: TranscriptOverlayOptions["theme"];
  } = {},
) {
  return new TranscriptOverlay({
    tui: opts.tui ?? mockTui(),
    theme: opts.theme ?? ansiTheme(),
    source: opts.source ?? fakeSource(),
    session: {
      key: "live:child-1",
      id: "child-1",
      name: "Agent",
      description: "Unicode task 設計 🚀",
      status: "running",
      duration: "2.0s",
      toolUses: 1,
      sourceLabel: "live session",
    },
    done: opts.done ?? vi.fn(),
    cwd: "/test/cwd",
    markdownTheme: getMarkdownTheme(),
    stats: opts.stats,
  });
}

describe("TranscriptOverlay", () => {
  it("renders the transcript content", () => {
    const lines = makeOverlay().render(80);
    expect(lines.some((l) => l.includes("Hello world"))).toBe(true);
  });

  it("keeps one subscription and requests a render on change", () => {
    const tui = mockTui();
    let captured: (() => void) | undefined;
    const subscribe = vi.fn((onChange: () => void) => {
      captured = onChange;
      return () => {};
    });
    const source = fakeSource({ subscribe });
    const overlay = makeOverlay({ source, tui });
    overlay.render(80);
    overlay.render(60);
    captured?.();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(tui.requestRender).toHaveBeenCalledOnce();
  });

  it.each(["\x1b", "q", "\x03"])("closes on %j and releases its subscription", (key) => {
    const done = vi.fn();
    const unsubscribe = vi.fn();
    const overlay = makeOverlay({ source: fakeSource({ subscribe: () => unsubscribe }), done });
    overlay.handleInput(key);
    expect(done).toHaveBeenCalledWith(undefined);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("unsubscribes on dispose", () => {
    const unsub = vi.fn();
    const overlay = makeOverlay({ source: fakeSource({ subscribe: () => unsub }) });
    overlay.dispose();
    expect(unsub).toHaveBeenCalledOnce();
  });

  it("does not request a render after dispose", () => {
    const tui = mockTui();
    let captured: (() => void) | undefined;
    const source = fakeSource({
      subscribe: (onChange) => {
        captured = onChange;
        return () => {};
      },
    });
    const overlay = makeOverlay({ source, tui });
    overlay.dispose();
    captured?.();
    expect(tui.requestRender).not.toHaveBeenCalled();
  });

  it("appends the streaming-activity indicator while running", () => {
    const source = fakeSource({
      streaming: () => ({ activeTools: new Map([["k", "read"]]), responseText: "" }),
    });
    const out = makeOverlay({ source }).render(80).join("\n");
    expect(out).toContain("◍");
  });

  describe("scroll bounds", () => {
    // A 200-column terminal caps this overlay at 120 columns. Input must use
    // that rendered width rather than the terminal width when finding bounds.
    const OVERLAY_WIDTH = 120;
    const wrappingMessages = Array.from({ length: 30 }, (_, i) => ({
      role: "user",
      content: `${String(i).padStart(3, "0")} ${"wrap".repeat(46)}`,
    })) as unknown as SessionMessage[];

    function overlayAtBottom() {
      const overlay = makeOverlay({
        tui: mockTui(40, 200),
        source: fakeSource({ getMessages: () => wrappingMessages }),
      });
      const atBottom = overlay.render(OVERLAY_WIDTH);
      return { overlay, atBottom };
    }

    it("scrolls up from the bottom on a terminal wider than the overlay", () => {
      const { overlay, atBottom } = overlayAtBottom();
      overlay.handleInput("\x1b[A");
      expect(overlay.render(OVERLAY_WIDTH)).not.toEqual(atBottom);
    });

    it("returns to the bottom when scrolling back down", () => {
      const { overlay, atBottom } = overlayAtBottom();
      overlay.handleInput("\x1b[A");
      overlay.handleInput("\x1b[B");
      expect(overlay.render(OVERLAY_WIDTH)).toEqual(atBottom);
    });
  });

  it("supports arrows, j/k, pages and aliases, Home, and End without global shortcuts", () => {
    const source = fakeSource({
      getMessages: () =>
        Array.from({ length: 40 }, (_, i) => ({
          role: "user",
          content: `row ${i}`,
        })) as SessionMessage[],
    });
    const tui = mockTui();
    const overlay = makeOverlay({ source, tui });
    const bottom = overlay.render(80);

    for (const key of ["\x1b[A", "k", "\x1b[5~", "\x1b[1;2A", "\x1b[H"]) {
      overlay.handleInput(key);
    }
    expect(overlay.render(80)).not.toEqual(bottom);
    for (const key of ["\x1b[B", "j", "\x1b[6~", "\x1b[1;2B", "\x1b[F"]) {
      overlay.handleInput(key);
    }
    expect(overlay.render(80)).toEqual(bottom);
    const renders = vi.mocked(tui.requestRender).mock.calls.length;
    overlay.handleInput("x");
    expect(tui.requestRender).toHaveBeenCalledTimes(renders);
  });

  it.each([40, 60, 80, 120])(
    "wraps ANSI/Unicode-safe chrome and content at %i columns",
    (width) => {
      const lines = makeOverlay({
        source: fakeSource({
          getMessages: () =>
            [
              { role: "user", content: `\u001b[31m${"界🚀".repeat(40)}\u001b[0m` },
            ] as unknown as SessionMessage[],
        }),
      }).render(width);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      expect(lines.join("\n")).toContain("Agent");
      expect(lines.join("\n")).toContain("child-1");
      expect(lines.join("\n")).toContain("live");
      expect(lines.join("\n")).toContain("session");
    },
  );

  it("pins compact monochrome chrome", () => {
    const output = makeOverlay({
      tui: mockTui(12, 40),
      source: fakeSource({ getMessages: () => [] }),
    })
      .render(40)
      .join("\n");

    expect(output).toMatchInlineSnapshot(`
      "╭─ ● Agent running ───── live session ─╮
      │ Unicode task 設計 🚀                 │
      │ ID child-1 · live session            │
      ├──────────────────────────────────────┤
      │                                      │
      │                                      │
      │                                      │
      ├──────────────────────────────────────┤
      │ 0 lines · 100%                       │
      │ ↑↓/jk scroll · q close               │
      ╰──────────────────────────────────────╯"
    `);
    expect(output).not.toContain("\u001b");
  });

  it("bounds chrome at the minimum render width and keeps a three-row viewport", () => {
    const overlay = makeOverlay({
      tui: mockTui(8, 6),
      source: fakeSource({ getMessages: () => [] }),
    });

    expect(overlay.render(5)).toEqual([]);
    const lines = overlay.render(6);
    expect(lines.every((line) => visibleWidth(line) <= 6)).toBe(true);
    expect(lines.every((line) => !line.includes("\u001b"))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(13);
    const dividers = dividerIndices(lines);
    expect(dividers).toHaveLength(2);
    const [beforeViewport = 0, afterViewport = 0] = dividers;
    expect(afterViewport - beforeViewport - 1).toBe(3);
  });

  it("caps a long narrow header instead of allowing it to consume the viewport", () => {
    const overlay = new TranscriptOverlay({
      tui: mockTui(10, 24),
      theme: ansiTheme(),
      source: fakeSource({ getMessages: () => [] }),
      session: {
        key: "live:long",
        id: "child-with-a-very-long-id",
        name: "Long-running architecture specialist",
        description: "界🚀".repeat(100),
        status: "running",
        duration: "2.0s",
        toolUses: 1,
        sourceLabel: "live session",
      },
      done: vi.fn(),
      cwd: "/test/cwd",
      markdownTheme: getMarkdownTheme(),
    });

    const lines = overlay.render(24);
    const [beforeViewport = 0, afterViewport = 0] = dividerIndices(lines);
    // One description line plus at most two identity lines sit under the top border.
    expect(beforeViewport - 1).toBeLessThanOrEqual(3);
    expect(afterViewport - beforeViewport - 1).toBe(3);
    expect(lines.length).toBeLessThanOrEqual(13);
    expect(lines.every((line) => visibleWidth(line) <= 24)).toBe(true);
    expect(lines.slice(1, beforeViewport).join("\n")).toContain("…");
  });

  it("refreshes its content when the source changes", () => {
    let messages = [{ role: "user", content: "first" }] as unknown as SessionMessage[];
    let captured: (() => void) | undefined;
    const source = fakeSource({
      getMessages: () => messages,
      subscribe: (onChange) => {
        captured = onChange;
        return () => {};
      },
    });
    const overlay = makeOverlay({ source });
    expect(overlay.render(80).join("\n")).toContain("first");
    messages = [{ role: "user", content: "second" }] as unknown as SessionMessage[];
    captured?.();
    expect(overlay.render(80).join("\n")).toContain("second");
  });
});

describe("TranscriptOverlay stats header", () => {
  it("shows context occupancy, run facts, and lifetime usage when wide", () => {
    const lines = makeOverlay({ stats: () => makeStats() }).render(140);
    expect(lines[1]).toContain("Unicode task 設計 🚀");
    expect(headerRow(lines, "Session")).toBe("ID child-1");
    expect(headerRow(lines, "Model")).toBe("anthropic/claude-opus · stack deep");
    expect(headerRow(lines, "Context")).toBe(
      `${"█".repeat(5)}${"░".repeat(15)} 22.6% · 45.2k / 200.0k tokens · 154.8k free · 1 compaction`,
    );
    expect(headerRow(lines, "Run")).toBe("turn 4/∞ · 12 tool uses · 65.0s (running)");
    expect(headerRow(lines, "Tokens")).toBe(
      "120.0k in · 8.4k out · 30.0k cache write · 158.4k total",
    );

    const fresh = makeOverlay({
      stats: () => makeStats({ compactionCount: 0, maxTurns: 30 }),
    }).render(140);
    expect(headerRow(fresh, "Context")).not.toContain("compaction");
    expect(headerRow(fresh, "Run")).toContain("turn 4/30");
  });

  it("re-reads stats on every render so live status and context update", () => {
    let stats = makeStats();
    const overlay = makeOverlay({ stats: () => stats });
    const before = overlay.render(140);
    expect(before[0]).toContain("● Agent running");
    expect(headerRow(before, "Context")).toContain("22.6%");
    stats = makeStats({
      status: "completed",
      context: { tokens: 180_000, contextWindow: 200_000, percent: 90 },
    });
    const after = overlay.render(140);
    expect(after[0]).toContain("✓ Agent completed");
    expect(headerRow(after, "Context")).toContain("90% · 180.0k / 200.0k tokens");
    expect(footerRows(after)[0]).toMatch(/^✓ completed · high thinking · ctx 90% · turn 4\/∞/);
  });

  it("colors the fill by threshold", () => {
    const fg = vi.fn((_color: string, text: string) => text);
    new TranscriptOverlay({
      tui: mockTui(),
      theme: { fg, bold: (text: string) => text },
      source: fakeSource(),
      session: {
        key: "live:child-1",
        id: "child-1",
        name: "Agent",
        description: "",
        status: "running",
        duration: "2.0s",
        toolUses: 1,
        sourceLabel: "live session",
      },
      done: vi.fn(),
      cwd: "/test/cwd",
      markdownTheme: getMarkdownTheme(),
      stats: () => makeStats({ context: { tokens: 180_000, contextWindow: 200_000, percent: 90 } }),
    }).render(140);
    expect(fg).toHaveBeenCalledWith("error", "90%");
  });

  it("labels unknown tokens and a released session without inventing numbers", () => {
    const unknown = makeOverlay({
      stats: () => makeStats({ context: { tokens: null, contextWindow: 200_000, percent: null } }),
    }).render(140);
    expect(headerRow(unknown, "Context")).toBe("? / 200.0k tokens · 1 compaction");
    expect(footerRows(unknown)[0]).not.toContain("ctx");

    const released = makeOverlay({ stats: () => makeStats({ context: null }) }).render(140);
    expect(headerRow(released, "Context")).toBe("unavailable after release · 1 compaction");
    expect(headerRow(released, "Tokens")).toContain("120.0k in");
  });

  it.each([24, 40, 60, 80, 120, 200])("keeps the stats header within %i columns", (width) => {
    const lines = makeOverlay({ tui: mockTui(40, width), stats: () => makeStats() }).render(width);
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    if (width < 70) expect(lines.join("\n")).not.toContain("░");
  });

  it("bounds the narrow stats header so the viewport keeps its minimum", () => {
    const lines = makeOverlay({ tui: mockTui(14, 40), stats: () => makeStats() }).render(40);
    const [beforeViewport = 0, afterViewport = 0] = dividerIndices(lines);
    expect(afterViewport - beforeViewport - 1).toBeGreaterThanOrEqual(3);
    // Narrow panes keep only the rows that change during a run, one line each.
    const header = lines.slice(1, beforeViewport).map((line) => line.slice(2, -1).trimEnd());
    expect(header).toEqual([
      "Unicode task 設計 🚀",
      "thinking high",
      "context 22.6%",
      "run turn 4/∞ · 12 tool uses",
    ]);
  });

  it("falls back to identity-only chrome when the stats reader throws", () => {
    const text = makeOverlay({
      stats: () => {
        throw new Error("record disposed");
      },
    }).render(80);
    expect(text[0]).toContain("● Agent running");
    const [beforeViewport = 0] = dividerIndices(text);
    expect(text.slice(1, beforeViewport).map((line) => line.slice(2, -1).trimEnd())).toEqual([
      "Unicode task 設計 🚀",
      "ID child-1",
    ]);
    expect(footerRows(text)[0]).toMatch(/^\d+ lines · 100%/);
  });
});

describe("TranscriptOverlay thinking and status", () => {
  it("gauges the level over the model's levels and shows the model and agent ranges", () => {
    const lines = makeOverlay({
      stats: () =>
        makeStats({
          thinkingLevels: ["low", "medium", "high", "xhigh"],
          allowedThinking: ["low", "high"],
        }),
    }).render(140);
    expect(headerRow(lines, "Thinking")).toBe(
      "▰▰▰▱ high · model range low–xhigh · allowed low, high",
    );

    const single = makeOverlay({
      stats: () => makeStats({ thinkingLevels: ["high"] }),
    }).render(140);
    expect(headerRow(single, "Thinking")).toBe("▰ high · model supports high");

    const narrow = makeOverlay({
      tui: mockTui(40, 50),
      stats: () => makeStats({ thinkingLevels: ["low", "high"], allowedThinking: ["low", "high"] }),
    }).render(50);
    const text = narrow.join("\n");
    expect(text).toContain("thinking high · allowed low, high");
    expect(text).not.toContain("▰");
    expect(text).not.toContain("model range");
  });

  it("paints the border with the child's thinking color when the theme provides one", () => {
    const fg = vi.fn((_color: string, text: string) => text);
    const getThinkingBorderColor = vi.fn(
      (level: ThinkingLevel) => (text: string) => `\u001b[3${level.length}m${text}\u001b[39m`,
    );
    const theme = { fg, bold: (text: string) => text, getThinkingBorderColor };
    const lines = makeOverlay({ theme, stats: () => makeStats({ thinking: "high" }) }).render(80);
    expect(getThinkingBorderColor).toHaveBeenCalledWith("high");
    expect(getThinkingBorderColor.mock.calls.every(([level]) => level === "high")).toBe(true);
    expect(lines[0]?.startsWith("\u001b[34m╭─\u001b[39m")).toBe(true);
    expect(lines.at(-1)).toBe(`\u001b[34m╰${"─".repeat(78)}╯\u001b[39m`);
    expect(fg).not.toHaveBeenCalledWith("border", expect.anything());
    expect(lines.every((line) => visibleWidth(line) <= 80)).toBe(true);

    // Without stats there is no level to borrow, so the plain border color applies.
    getThinkingBorderColor.mockClear();
    makeOverlay({ theme }).render(80);
    expect(getThinkingBorderColor).not.toHaveBeenCalled();
    expect(fg).toHaveBeenCalledWith("border", "╭─");
  });

  it("falls back to the theme's border color when it has no thinking colors", () => {
    const fg = vi.fn((_color: string, text: string) => text);
    makeOverlay({ theme: { fg, bold: (text: string) => text }, stats: () => makeStats() }).render(
      80,
    );
    expect(fg).toHaveBeenCalledWith("border", "╭─");
    expect(fg).toHaveBeenCalledWith("border", `╰${"─".repeat(78)}╯`);
  });

  it("puts the full status strip beside the scroll position when it fits", () => {
    const footer = footerRows(makeOverlay({ stats: () => makeStats() }).render(140));
    expect(footer).toHaveLength(1);
    expect(footer[0]).toMatch(
      /^● running · high thinking · ctx 22\.6% · turn 4\/∞ +\d+ lines · 100% {3}↑↓\/jk/,
    );
  });

  it("falls back to the compact strip on its own row when narrow", () => {
    const footer = footerRows(
      makeOverlay({ tui: mockTui(40, 40), stats: () => makeStats() }).render(40),
    );
    expect(footer[0]).toBe("● running · high · 22.6%");
    expect(footer.slice(1).join(" ")).toMatch(/\d+ lines · 100%.*q close/);
  });

  it.each([24, 30, 40, 50, 64, 90, 120, 160, 200])(
    "keeps the status footer within %i columns",
    (width) => {
      const lines = makeOverlay({
        tui: mockTui(40, width),
        stats: () => makeStats({ maxTurns: 30, thinking: "xhigh" }),
      }).render(width);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      expect(footerRows(lines)[0]).toContain("● running");
    },
  );
});

describe("SessionNavigatorHandler", () => {
  function makeUI(pickerResult?: string) {
    return {
      notify: vi.fn(),
      select: vi.fn(async (_title: string, options: string[]) =>
        pickerResult === undefined ? undefined : options.find((option) => option.startsWith("1.")),
      ),
      custom: vi.fn().mockResolvedValueOnce(pickerResult).mockResolvedValue(undefined),
    };
  }

  function renderCapturedPicker(ui: ReturnType<typeof makeUI>, width = 120): string[] {
    const call = ui.custom.mock.calls[0];
    if (!call) throw new Error("picker call missing");
    const factory = call[0] as (
      tui: TUI,
      theme: ReturnType<typeof ansiTheme>,
      kb: unknown,
      done: (r: string | undefined) => void,
    ) => Component;
    return factory(mockTui(), ansiTheme(), undefined, vi.fn()).render(width);
  }

  // Invoke the overlay factory captured by the handler's second ui.custom call.
  function renderCapturedOverlay(ui: ReturnType<typeof makeUI>, width = 80): string[] {
    const call = ui.custom.mock.calls[1];
    if (!call) throw new Error("overlay call missing");
    const factory = call[0] as (
      tui: TUI,
      theme: ReturnType<typeof ansiTheme>,
      kb: unknown,
      done: (r: undefined) => void,
    ) => Component;
    const overlay = factory(mockTui(), ansiTheme(), undefined, vi.fn());
    return overlay.render(width);
  }

  const noReadFile = (): string => {
    throw new Error("readFile not expected in this test");
  };

  it("notifies and skips the overlay when no sessions are navigable", async () => {
    const ui = makeUI();
    const notReady = makeNavigable({ isSessionReady: () => false, outputFile: undefined });
    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [notReady],
      registry,
      cwd: "/test/cwd",
      readFile: noReadFile,
    });
    expect(ui.notify).toHaveBeenCalledWith("No subagent sessions to view.", "info");
    expect(ui.custom).not.toHaveBeenCalled();
  });

  it("does not open the overlay when the operator cancels the picker", async () => {
    const ui = makeUI(undefined);
    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [makeNavigable()],
      registry,
      cwd: "/test/cwd",
      readFile: noReadFile,
    });
    expect(ui.custom).toHaveBeenCalledOnce();
  });

  it("opens a read-only overlay sourced from the picked record", async () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "picked agent reply" }] },
    ] as unknown as SessionMessage[];
    const record = makeNavigable({
      agentMessages: messages,
      compactionCount: 2,
      getContextUsage: () => ({ tokens: 1_000, contextWindow: 10_000, percent: 10 }),
    });
    const ui = makeUI("live:agent-1");

    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [record],
      registry,
      cwd: "/test/cwd",
      readFile: noReadFile,
    });

    expect(ui.custom).toHaveBeenCalledTimes(2);
    const overlayCall = ui.custom.mock.calls[1];
    if (!overlayCall) throw new Error("overlay call missing");
    expect(overlayCall[1]).toMatchObject({
      overlayOptions: { width: "90%", minWidth: 120, maxHeight: "85%" },
    });
    const picker = renderCapturedPicker(ui).join("\n");
    expect(picker).toContain("Agent · completed");
    expect(picker).toContain("Test task");
    expect(picker).toContain("ID agent-1 · 3.0s · 2 tool uses · live session");
    // Invariant #423: the handler is a reactive consumer — it sources the
    // transcript and never reads tool definitions off the record itself; only
    // the overlay does, lazily, through the TranscriptSource at render time.
    expect(record.getToolDefinition).not.toHaveBeenCalled();
    // Invoke the captured component factory and render to confirm it is sourced from the picked record.
    expect(renderCapturedOverlay(ui).some((l) => l.includes("picked agent reply"))).toBe(true);
    const overlay = renderCapturedOverlay(ui, 120);
    expect(headerRow(overlay, "Context")).toMatch(
      / 10% · 1\.0k \/ 10\.0k tokens · .* 2 compactions$/,
    );
  });

  function thinkingRegistry(allowedThinking: readonly ThinkingLevel[]) {
    const base = TEST_AGENTS.get("general-purpose");
    if (!base) throw new Error("general-purpose fixture missing");
    const config: AgentConfig = { ...base, allowedThinking };
    return new AgentTypeRegistry(() => new Map([["general-purpose", config]]));
  }

  const thinkingRecord = () =>
    makeNavigable({
      invocation: { modelName: "anthropic/claude-opus", thinking: "medium" },
      getContextUsage: () => ({ tokens: 1_000, contextWindow: 10_000, percent: 10 }),
    });

  it("passes the model's thinking levels and the agent's allowed range to the overlay", async () => {
    const thinkingLevels = vi.fn((): readonly ThinkingLevel[] => ["low", "medium", "high"]);
    const ui = makeUI("live:agent-1");
    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [thinkingRecord()],
      registry: thinkingRegistry(["low", "medium"]),
      cwd: "/test/cwd",
      readFile: noReadFile,
      thinkingLevels,
    });

    expect(thinkingLevels).toHaveBeenCalledWith("anthropic/claude-opus");
    const overlay = renderCapturedOverlay(ui, 120);
    expect(headerRow(overlay, "Thinking")).toBe(
      "▰▰▱ medium · model range low–high · allowed low, medium",
    );
    // Read once at open, not on every frame.
    renderCapturedOverlay(ui, 120);
    expect(thinkingLevels).toHaveBeenCalledOnce();
  });

  it("opens the overlay without model levels when the lookup throws", async () => {
    const ui = makeUI("live:agent-1");
    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [thinkingRecord()],
      registry: thinkingRegistry(["medium"]),
      cwd: "/test/cwd",
      readFile: noReadFile,
      thinkingLevels: () => {
        throw new Error("model registry unavailable");
      },
    });

    expect(ui.custom).toHaveBeenCalledTimes(2);
    expect(headerRow(renderCapturedOverlay(ui, 120), "Thinking")).toBe("medium · allowed medium");
  });

  it("selects duplicate display labels by stable child key", async () => {
    const first = makeNavigable({
      id: "first",
      agentMessages: [{ role: "user", content: "first transcript" }] as unknown as SessionMessage[],
    });
    const second = makeNavigable({
      id: "second",
      agentMessages: [
        { role: "user", content: "second transcript" },
      ] as unknown as SessionMessage[],
    });
    const ui = makeUI("live:second");

    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [first, second],
      registry,
      cwd: "/test/cwd",
      readFile: noReadFile,
    });

    const rendered = renderCapturedOverlay(ui).join("\n");
    expect(rendered).toContain("second transcript");
    expect(rendered).not.toContain("first transcript");
  });

  it("opens an overlay sourced from the persisted file when a released agent is picked", async () => {
    const jsonl = [
      { type: "session", version: 3, id: "s1", timestamp: "2026-06-23T00:00:00Z", cwd: "/proj" },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-06-23T00:00:01Z",
        message: { role: "assistant", content: [{ type: "text", text: "released reply" }] },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    const readFile = vi.fn(() => jsonl);
    const released = makeNavigable({
      id: "e1",
      description: "Old task",
      status: "completed",
      startedAt: 1000,
      completedAt: 4000,
      toolUses: 5,
      isSessionReady: () => false,
      outputFile: "/tasks/e1.jsonl",
    });
    const ui = makeUI("snapshot:e1");

    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [released],
      registry,
      cwd: "/test/cwd",
      readFile,
    });

    expect(readFile).toHaveBeenCalledWith("/tasks/e1.jsonl");
    expect(ui.custom).toHaveBeenCalledTimes(2);
    const rendered = renderCapturedOverlay(ui).join("\n");
    expect(rendered).toContain("released reply");
    expect(rendered).toContain("ID e1");
    expect(rendered).toContain("released snapshot");
  });

  it("summarizes an RPC selection without opening a custom component", async () => {
    const ui = makeUI("live:agent-1");
    await new SessionNavigatorHandler().handle({
      ui,
      mode: "rpc",
      hasUI: true,
      agents: [makeNavigable({ outputFile: "/tasks/agent-1.jsonl" })],
      registry,
      cwd: "/test/cwd",
      readFile: noReadFile,
    });

    expect(ui.select).toHaveBeenCalledOnce();
    expect(ui.custom).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith(
      "Agent · completed · 3.0s · 2 tool uses · live session · ID agent-1 · output /tasks/agent-1.jsonl",
      "info",
    );
  });

  it("skips picker backends when UI is unavailable", async () => {
    const ui = makeUI();
    await new SessionNavigatorHandler().handle({
      ui,
      mode: "print",
      hasUI: false,
      agents: [makeNavigable()],
      registry,
      cwd: "/test/cwd",
      readFile: noReadFile,
    });

    expect(ui.select).not.toHaveBeenCalled();
    expect(ui.custom).not.toHaveBeenCalled();
  });

  it("notifies and skips the overlay when the session file cannot be read", async () => {
    const readFile = vi.fn(() => {
      throw new Error("ENOENT");
    });
    const released = makeNavigable({
      id: "e1",
      description: "Old task",
      status: "completed",
      startedAt: 1000,
      completedAt: 4000,
      toolUses: 5,
      isSessionReady: () => false,
      outputFile: "/tasks/e1.jsonl",
    });
    const ui = makeUI("snapshot:e1");

    await new SessionNavigatorHandler().handle({
      ui,
      mode: "tui",
      hasUI: true,
      agents: [released],
      registry,
      cwd: "/test/cwd",
      readFile,
    });

    expect(ui.notify).toHaveBeenCalledWith("Could not read the session transcript file.", "error");
    expect(ui.custom).toHaveBeenCalledOnce();
  });
});
