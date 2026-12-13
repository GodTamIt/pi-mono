import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { markChildEventBus } from "../src/delegation/child-marker.ts";
import extension from "../src/index.ts";
import { PRIMARY_AGENT_FLAG, PRIMARY_STACK_FLAG } from "../src/public.ts";
import { makeModel } from "./helpers/make-model.ts";
import {
  getSubagentsService,
  publishSubagentsService,
  type SubagentsService,
} from "../src/service/service.ts";

function loadExtension() {
  const pi = {
    registerFlag: vi.fn(),
  } as unknown as ExtensionAPI;

  extension(pi);
  return pi;
}

function loadInteractiveExtension(events: unknown = { emit: vi.fn(), on: vi.fn(() => vi.fn()) }) {
  const pi = {
    registerFlag: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    getFlag: vi.fn(),
    getThinkingLevel: vi.fn(() => "off"),
    setThinkingLevel: vi.fn(),
    getActiveTools: vi.fn(() => []),
    getAllTools: vi.fn(() => []),
    setActiveTools: vi.fn(),
    setModel: vi.fn(async () => true),
    on: vi.fn(),
    events,
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
  } as unknown as ExtensionAPI;

  extension(pi);
  return pi;
}

describe("pi-agent-roster extension", () => {
  it("registers only the primary agent and stack flags", () => {
    const pi = loadExtension();

    expect(pi.registerFlag).toHaveBeenCalledTimes(2);
    expect(pi.registerFlag).toHaveBeenNthCalledWith(1, PRIMARY_AGENT_FLAG, {
      description: expect.any(String),
      type: "string",
    });
    expect(pi.registerFlag).toHaveBeenNthCalledWith(2, PRIMARY_STACK_FLAG, {
      description: expect.any(String),
      type: "string",
    });
  });

  it("routes registry diagnostics through session UI once across reloads", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-roster-extension-"));
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "agents", "broken.md"), "---\ntools: [read]\n---\nBroken.");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const pi = loadInteractiveExtension();
      type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
      type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      type TestCommand = { handler: CommandHandler };
      const handlers = new Map<string, EventHandler>(
        vi.mocked(pi.on).mock.calls as unknown as Array<[string, EventHandler]>,
      );
      const commands = new Map<string, TestCommand>(
        vi.mocked(pi.registerCommand).mock.calls as unknown as Array<[string, TestCommand]>,
      );
      const notify = vi.fn();
      const ctx = {
        cwd,
        model: undefined,
        ui: { notify, setStatus: vi.fn() },
        getSystemPrompt: () => "system prompt",
        waitForIdle: async () => undefined,
      } as unknown as ExtensionCommandContext;

      await handlers.get("session_start")?.({}, ctx);
      await commands.get("agents:reload")?.handler("", ctx);
      await commands.get("agents:reload")?.handler("", ctx);

      const diagnostics = notify.mock.calls.filter(([message]) =>
        String(message).includes("tools is unsupported"),
      );
      expect(diagnostics).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("registers the subagent tool again when the primary's stack changes its text", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-roster-extension-"));
    const agents = join(cwd, ".pi", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(
      join(agents, "lead.md"),
      "---\nmode: primary\nstacks:\n  default:\n    model: anthropic/base\n" +
        "  deep:\n    model: anthropic/base\n---\nLead.",
    );
    writeFileSync(
      join(agents, "worker.md"),
      "---\ndescription: Works\nstacks:\n  default:\n    model: anthropic/base\n" +
        "    thinking_guidance: Default advice.\n  deep:\n    model: anthropic/base\n" +
        "    thinking_guidance: Deep advice.\n---\nWork.",
    );
    try {
      const pi = loadInteractiveExtension();
      type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
      type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      const handlers = new Map<string, EventHandler>(
        vi.mocked(pi.on).mock.calls as unknown as Array<[string, EventHandler]>,
      );
      const commands = new Map<string, { handler: CommandHandler }>(
        vi.mocked(pi.registerCommand).mock.calls as unknown as Array<
          [string, { handler: CommandHandler }]
        >,
      );
      const model = makeModel({ id: "base" });
      const ctx = {
        cwd,
        model,
        modelRegistry: { find: () => model, getAll: () => [model], getAvailable: () => [model] },
        ui: { notify: vi.fn(), setStatus: vi.fn() },
        getSystemPrompt: () => "system prompt",
        waitForIdle: async () => undefined,
      } as unknown as ExtensionCommandContext;
      const workerGuidance = () =>
        vi
          .mocked(pi.registerTool)
          .mock.calls.filter(([tool]) => tool.name === "subagent")
          .map(
            ([tool]) => /- worker: Works\n {2}Thinking guidance: (.*)/.exec(tool.description)?.[1],
          );

      await handlers.get("session_start")?.({}, ctx);
      await commands.get("agent")?.handler("lead", ctx);
      await commands.get("stack")?.handler("deep", ctx);
      await commands.get("stack")?.handler("deep", ctx);
      await commands.get("agent")?.handler("default", ctx);

      expect(workerGuidance()).toEqual([
        undefined,
        "Default advice.",
        "Deep advice.",
        "Default advice.",
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("registers idle-gated shortcuts that dispatch the agent and stack commands", () => {
    const pi = loadInteractiveExtension();

    expect(pi.registerShortcut).toHaveBeenCalledTimes(2);
    expect(pi.registerShortcut).toHaveBeenNthCalledWith(1, Key.ctrlAlt("a"), {
      description: "Open the primary agent selector",
      handler: expect.any(Function),
    });
    expect(pi.registerShortcut).toHaveBeenNthCalledWith(2, Key.ctrlAlt("s"), {
      description: "Open the stack selector for the active primary",
      handler: expect.any(Function),
    });

    const agentShortcut = vi.mocked(pi.registerShortcut).mock.calls[0];
    const stackShortcut = vi.mocked(pi.registerShortcut).mock.calls[1];
    if (!agentShortcut || !stackShortcut) throw new Error("shortcuts were not registered");
    const agentHandler = agentShortcut[1].handler;
    const stackHandler = stackShortcut[1].handler;
    const notify = vi.fn();
    const idleCtx = {
      isIdle: () => true,
      ui: { notify },
    } as unknown as ExtensionContext;

    agentHandler(idleCtx);
    stackHandler(idleCtx);

    expect(pi.sendUserMessage).toHaveBeenNthCalledWith(1, "/agent", {
      expandPromptTemplates: true,
    });
    expect(pi.sendUserMessage).toHaveBeenNthCalledWith(2, "/stack", {
      expandPromptTemplates: true,
    });

    const busyCtx = {
      isIdle: () => false,
      ui: { notify },
    } as unknown as ExtensionContext;
    agentHandler(busyCtx);
    stackHandler(busyCtx);

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("stays inert when loaded into a child session the roster created", () => {
    const parentService = { marker: "parent" } as unknown as SubagentsService;
    const unpublish = publishSubagentsService(parentService);
    try {
      const pi = loadInteractiveExtension(markChildEventBus(createEventBus()));

      expect(pi.registerFlag).not.toHaveBeenCalled();
      expect(pi.registerTool).not.toHaveBeenCalled();
      expect(pi.registerCommand).not.toHaveBeenCalled();
      expect(pi.registerShortcut).not.toHaveBeenCalled();
      expect(pi.on).not.toHaveBeenCalled();
      expect(getSubagentsService()).toBe(parentService);
    } finally {
      unpublish();
    }
  });

  it("registers its tools on an unmarked event bus", () => {
    const pi = loadInteractiveExtension(createEventBus());

    expect(vi.mocked(pi.registerTool).mock.calls.map(([tool]) => tool.name)).toEqual(
      expect.arrayContaining(["subagent", "get_subagent_result", "steer_subagent"]),
    );
    expect(pi.registerFlag).toHaveBeenCalledTimes(2);
  });
});
