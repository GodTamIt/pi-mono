import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTypeRegistry } from "../src/config/agent-types.ts";
import type { Theme } from "../src/ui/display.ts";
import type { WidgetAgent } from "../src/ui/widget-renderer.ts";
import { renderWidgetLines } from "../src/ui/widget-renderer.ts";

const registry = new AgentTypeRegistry(() => new Map());
const plainTheme: Theme = { fg: (_color, text) => text, bold: (text) => text };
const ansiTheme: Theme = {
  fg: (_color, text) => `\x1b[31m${text}\x1b[0m`,
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
};
const NOW = Date.parse("2026-06-23T12:00:00.000Z");

afterEach(() => vi.restoreAllMocks());

function makeAgent(overrides: Partial<WidgetAgent> = {}): WidgetAgent {
  return {
    id: "agent-1",
    type: "general-purpose",
    status: "running",
    description: "inspect Unicode café 🚀 and report progress",
    toolUses: 0,
    startedAt: NOW - 5000,
    completedAt: undefined,
    lifetimeUsage: undefined,
    compactionCount: 0,
    turnCount: 3,
    maxTurns: 10,
    graceTurns: 2,
    stack: "deep",
    model: "anthropic/claude-opus",
    thinking: "high",
    activeTools: new Map(),
    responseText: "",
    contextPercent: null,
    ...overrides,
  };
}

function render(agents: WidgetAgent[], width = 120, theme = plainTheme): string[] {
  return renderWidgetLines({
    agents,
    registry,
    spinnerFrame: 0,
    terminalWidth: width,
    theme,
    shouldShowFinished: () => true,
  });
}

describe("background widget statuses", () => {
  it("pins every lifecycle state in monochrome", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const statuses: WidgetAgent["status"][] = [
      "queued",
      "running",
      "completed",
      "error",
      "aborted",
      "stopped",
      "steered",
    ];
    const baseline = Object.fromEntries(
      statuses.map((status) => [
        status,
        render(
          [
            makeAgent({
              status,
              completedAt: status === "queued" || status === "running" ? undefined : NOW,
              error: status === "error" ? "provider unavailable" : undefined,
            }),
          ],
          96,
        ).join("\n"),
      ]),
    );

    expect(baseline.running?.split("\n")).toHaveLength(3);
    expect(baseline.queued?.split("\n")).toHaveLength(3);
    expect(baseline.completed?.split("\n")).toHaveLength(2);
    expect(baseline.error).toContain("provider unavailable");
    expect(baseline.running).toContain("inspect Unicode café 🚀 and report progress");
    expect(Object.values(baseline).every((value) => !value.includes("\u001b"))).toBe(true);
  });

  it("uses textual state labels independent of color and glyphs", () => {
    const statuses: Array<[WidgetAgent["status"], string]> = [
      ["queued", "queued"],
      ["running", "running"],
      ["completed", "completed"],
      ["error", "failed"],
      ["aborted", "aborted"],
      ["stopped", "stopped"],
      ["steered", "steered"],
    ];
    for (const [status, label] of statuses) {
      const terminal = status !== "queued" && status !== "running";
      const text = render([
        makeAgent({ status, completedAt: terminal ? Date.now() : undefined }),
      ]).join("\n");
      expect(text).toContain("Background");
      expect(text).toContain(label);
    }
  });

  it("reports active counts and renders queued agents individually", () => {
    const text = render([
      makeAgent({ id: "q1", status: "queued", description: "first queued identity" }),
      makeAgent({ id: "q2", status: "queued", description: "second queued identity" }),
    ]).join("\n");
    expect(text).toContain("2 queued");
    expect(text).toContain("first queued identity");
    expect(text).toContain("second queued identity");
  });
});

describe("active-agent details", () => {
  it("shows ordered operational facts and the concise child summary in two lines", () => {
    const text = render(
      [
        makeAgent({
          toolUses: 4,
          lifetimeUsage: { input: 5000, output: 2000, cacheWrite: 1000 },
          compactionCount: 2,
          contextPercent: 45.678,
          activeTools: new Map([["read-1", "read"]]),
        }),
      ],
      160,
    ).join("\n");
    const lines = text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/running.*elapsed:.*turns:.*tools:.*context:.*stack:.*model:/);
    expect(lines[2]).toContain("inspect Unicode café 🚀 and report progress");
    expect(text).not.toContain("activity:");
  });

  it("shows the thinking level next to the model when the wide row fits", () => {
    const text = render([makeAgent()], 160).join("\n");
    expect(text).toContain("model: anthropic/claude-opus (high)");
  });

  it("drops the thinking level before compacting other facts", () => {
    const full = render([makeAgent()], 200)[1] ?? "";
    const withoutThinking = full.replace(" (high)", "");
    // Wide enough for every fact but not for the thinking suffix (+4 for the tree prefix).
    const text = render([makeAgent()], visibleWidth(withoutThinking) + 4).join("\n");
    expect(text).toContain("model: anthropic/claude-opus");
    expect(text).not.toContain("(high)");
    expect(text).toContain("elapsed:");
  });

  it("keeps the thinking level in the compact form when it fits", () => {
    const text = render([makeAgent()], 96).join("\n");
    expect(text).not.toContain("elapsed:");
    expect(text).toContain("deep/opus (high)");
  });

  it("omits the thinking suffix when no thinking level is known", () => {
    const text = render([makeAgent({ thinking: undefined })], 160).join("\n");
    expect(text).toContain("model: anthropic/claude-opus");
    expect(text).not.toContain("(undefined)");
  });

  it("labels unlimited turn budgets and unavailable context while retaining zero usage", () => {
    const text = render(
      [makeAgent({ maxTurns: undefined, graceTurns: undefined, contextPercent: null })],
      160,
    ).join("\n");
    expect(text).toContain("turns: 3/∞");
    expect(text).toContain("tools: 0");
    expect(text).toContain("context: ?");
  });

  it("keeps queued agents compact with the same two-line shape", () => {
    const text = render([makeAgent({ status: "queued" })], 160).join("\n");
    expect(text).toContain("Background · queued");
    expect(text.split("\n")).toHaveLength(3);
    expect(text).toContain("stack: deep");
    expect(text).toContain("inspect Unicode café 🚀 and report progress");
  });

  it("sanitizes every untrusted detail without flattening the hierarchy", () => {
    const lines = render([
      makeAgent({
        description: "inspect\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007\nforged row",
        stack: "\u001b[31mdeep\u001b[0m",
        model: "provider/model\nforged model",
        thinking: "high\tpriority",
        responseText: "working\u0007\nforged activity",
      }),
    ]);

    expect(lines.some((line) => line.includes("inspectlink forged row"))).toBe(true);
    expect(
      lines.every((line) =>
        [...line].every((character) => {
          const code = character.charCodeAt(0);
          return code >= 32 && code !== 127 && (code < 128 || code > 159);
        }),
      ),
    ).toBe(true);
  });

  it("assigns semantic colors while keeping lifecycle states textual", () => {
    const fg = vi.fn((_color: string, text: string) => text);
    const theme: Theme = { fg, bold: (text) => text };

    render([makeAgent({ status: "queued" })], 120, theme);

    expect(fg).toHaveBeenCalledWith("warning", "queued");
    expect(fg).toHaveBeenCalledWith("warning", "1 queued");
    expect(fg).toHaveBeenCalledWith("dim", "Background · ");
  });
});

describe("width and row budgets", () => {
  it.each([40, 60, 80, 120])("stays within %i columns and retains required identity", (width) => {
    const lines = render([makeAgent()], width, ansiTheme);
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    const text = lines.join("\n");
    expect(lines).toHaveLength(3);
    expect(text).toContain("running");
    expect(text).toContain("inspect Unicode");
    if (width >= 60) expect(text).toContain("↻3/10");
  });

  it("handles ANSI and wide Unicode without horizontal overflow", () => {
    const lines = render(
      [makeAgent({ description: "界".repeat(80), responseText: "🚀".repeat(80) })],
      40,
      ansiTheme,
    );
    expect(lines.every((line) => visibleWidth(line) <= 40)).toBe(true);
    expect(lines.join("\n")).toContain("Background");
  });

  it("never exceeds 12 rows and prioritizes running, queued, errors, then completions", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const agents: WidgetAgent[] = [
      makeAgent({ id: "run", description: "RUN-FIRST" }),
      makeAgent({ id: "queue", status: "queued", description: "QUEUE-SECOND" }),
      makeAgent({ id: "fail", status: "error", completedAt: NOW, error: "FAIL-THIRD" }),
      makeAgent({
        id: "done",
        status: "completed",
        completedAt: NOW,
        description: "DONE-LAST",
      }),
    ];
    const lines = render(agents, 60);
    const text = lines.join("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(text).toContain("RUN-FIRST");
    expect(text).toContain("QUEUE-SECOND");
    expect(text).toContain("FAIL-THIRD");
    expect(text).toContain("DONE-LAST");
    expect(text).not.toContain("hidden:");
    expect(lines.length).toBeLessThanOrEqual(7);
  });

  it("trims completions from the bottom before failures, queued, or running rows", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const done = Array.from({ length: 12 }, (_, i) =>
      makeAgent({
        id: `done-${i}`,
        status: "completed",
        completedAt: NOW,
        description: `DONE-${i}`,
      }),
    );
    const lines = render(
      [
        ...done,
        makeAgent({ id: "fail", status: "error", completedAt: NOW, error: "FAIL" }),
        makeAgent({ id: "queue", status: "queued", description: "QUEUE" }),
        makeAgent({ id: "run", description: "RUN" }),
      ],
      100,
    );
    expect(lines).toHaveLength(12);
    const index = (text: string) => lines.findIndex((line) => line.includes(text));
    const order = ["RUN", "QUEUE", "FAIL", "DONE-0", "DONE-4"].map(index);
    expect(order.every((position) => position > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(index("DONE-5")).toBe(-1);
    expect(lines.at(-1)).toBe("└─ hidden: 7 completed");
  });

  it("remains width-safe down to a one-column render surface", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    for (const width of [1, 2, 4, 8, 16, 24]) {
      const lines = render([makeAgent()], width, ansiTheme);
      expect(lines.length).toBeLessThanOrEqual(12);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    }
    const minimumBaseline = render([makeAgent()], 16).join("\n");
    expect(minimumBaseline).not.toContain("\u001b");
    expect(minimumBaseline.split("\n")).toHaveLength(3);
  });

  it("filters expired terminal agents", () => {
    const agent = makeAgent({ status: "completed", completedAt: Date.now() });
    const lines = renderWidgetLines({
      agents: [agent],
      registry,
      spinnerFrame: 0,
      terminalWidth: 80,
      theme: plainTheme,
      shouldShowFinished: () => false,
    });
    expect(lines).toEqual([]);
  });
});

describe("nested agents", () => {
  const tree = () => [
    makeAgent({ id: "root", description: "plan the migration", waitingOn: 1 }),
    makeAgent({ id: "other", description: "unrelated sibling", status: "queued" }),
    makeAgent({ id: "child", ownerId: "root", description: "scan the schema" }),
    makeAgent({ id: "grandchild", ownerId: "child", description: "read one table" }),
  ];

  it("indents each agent under the agent that spawned it, within its branch", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const lines = render(tree(), 120);
    expect(lines[0]).toContain("3 running · 1 queued");
    const index = (text: string) => lines.findIndex((line) => line.includes(text));
    expect(lines[index("waiting for 1 agent · plan the migration")]).toMatch(/^│ {2}waiting/);
    expect(lines[index("scan the schema") - 1]).toMatch(/^│ {2}↳ /);
    expect(lines[index("scan the schema")]).toMatch(/^│ {4}scan/);
    expect(lines[index("read one table") - 1]).toMatch(/^│ {4}↳ /);
    expect(lines[index("read one table")]).toMatch(/^│ {6}read/);
    // The queued sibling is the last top-level branch, after the root's whole subtree.
    expect(index("unrelated sibling")).toBeGreaterThan(index("read one table"));
    expect(lines[index("unrelated sibling") - 1]).toMatch(/^└─ /);
  });

  it("labels only top-level rows as background agents", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const lines = render(
      [
        ...tree(),
        makeAgent({ id: "done", ownerId: "root", status: "completed", completedAt: NOW }),
      ],
      120,
    );
    const headerOf = (text: string) => lines[lines.findIndex((line) => line.includes(text)) - 1];
    expect(headerOf("plan the migration")).toContain("Background · running");
    expect(headerOf("scan the schema")).toMatch(/↳ ⠋ Agent {2}running/);
    expect(headerOf("scan the schema")).not.toContain("Background");
    const finishedNested = lines.find((line) => line.includes("completed ·"));
    expect(finishedNested).toMatch(/↳ ✓ Agent {2}completed · /);
  });

  it("keeps an older running agent visible when a newer orchestrator's finished children overflow", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const children = Array.from({ length: 9 }, (_, i) =>
      makeAgent({
        id: `step-${i}`,
        ownerId: "orchestrator",
        status: "completed",
        completedAt: NOW,
        description: `STEP-${i}`,
      }),
    );
    // Newest first, as the widget lists them: the older root renders below the subtree.
    const lines = render(
      [
        makeAgent({ id: "orchestrator", description: "ORCHESTRATE" }),
        ...children,
        makeAgent({ id: "older", startedAt: NOW - 60_000, description: "OLDER-ROOT" }),
      ],
      120,
    );
    expect(lines.length).toBeLessThanOrEqual(12);
    const index = (text: string) => lines.findIndex((line) => line.includes(text));
    expect(index("OLDER-ROOT")).toBeGreaterThan(index("STEP-5"));
    expect(index("STEP-5")).toBeGreaterThan(index("ORCHESTRATE"));
    // The bottom-most finished nested rows go first; the rest keep tree order.
    expect([6, 7, 8].map((i) => index(`STEP-${i}`))).toEqual([-1, -1, -1]);
    expect(lines.at(-1)).toBe("└─ hidden: 3 completed");
  });

  it("treats an agent whose owner is not shown as a top-level row", () => {
    const lines = render([makeAgent({ id: "orphan", ownerId: "gone", description: "lone" })]);
    expect(lines[1]).toMatch(/^└─ /);
  });

  it("stays within narrow and wide widths", () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    for (const width of [12, 24, 40, 80, 160]) {
      for (const line of render(tree(), width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
