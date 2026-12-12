import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentSession, type TurnMessage } from "../../src/lifecycle/subagent-session.ts";
import { createChildLifecycleMock } from "../helpers/subagent-session-io.ts";

// ── Session mock factory ───────────────────────────────────────────────────────

/**
 * Subscribable session stub whose `prompt()` appends a final assistant message.
 * `listeners` lets tests drive turn_end events for turn-limit assertions.
 */
function createSession(finalText: string) {
  const listeners: Array<(event: unknown) => void> = [];
  /** Teardown call order — the shutdown emit must precede session disposal. */
  const calls: string[] = [];
  const session = {
    messages: [] as unknown[],
    subscribe: vi.fn((listener: (event: unknown) => void) => {
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    }),
    prompt: vi.fn(async () => {
      session.messages.push({
        role: "assistant",
        content: [{ type: "text", text: finalText }],
      });
    }),
    abort: vi.fn(),
    steer: vi.fn().mockResolvedValue(undefined),
    sendCustomMessage: vi.fn(
      async (_message: unknown, _options?: { triggerTurn?: boolean }): Promise<void> => {},
    ),
    dispose: vi.fn(() => {
      calls.push("dispose");
    }),
    hasExtensionHandlers: vi.fn((_eventType: string): boolean => true),
    extensionRunner: {
      emit: vi.fn((_event: unknown): Promise<unknown> => {
        calls.push("emit");
        return Promise.resolve(undefined);
      }),
    },
    getSessionStats: vi.fn(() => ({
      tokens: { input: 100, output: 50, cacheWrite: 10 },
      contextUsage: { percent: 42 },
    })),
    getToolDefinition: vi.fn((_name: string): unknown => undefined),
  };
  return { session, listeners, calls };
}

function emitTurnEnd(
  listeners: Array<(e: unknown) => void>,
  stopReason: "stop" | "toolUse" = "toolUse",
) {
  for (const l of listeners) {
    l({
      type: "turn_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: stopReason === "stop" ? "done" : "working" }],
        stopReason,
        timestamp: Date.now(),
      },
      toolResults: [],
    });
  }
}

/**
 * Program session.prompt to emit `turns` turn_end events, then settle the run
 * with a final assistant message. The turn count is the meaningful input that
 * drives the steer/abort boundary each turn-limit test asserts on.
 */
function programTurns(
  session: ReturnType<typeof createSession>["session"],
  listeners: ReturnType<typeof createSession>["listeners"],
  turns: number,
  finalText = "done",
  stopReasons: Array<"stop" | "toolUse"> = [],
) {
  session.prompt = vi.fn(async () => {
    for (let i = 0; i < turns; i++) emitTurnEnd(listeners, stopReasons[i] ?? "toolUse");
    session.messages.push({ role: "assistant", content: [{ type: "text", text: finalText }] });
  });
}

/** Build a SubagentSession around a session stub with default meta. */
function makeSubagentSession(
  session: ReturnType<typeof createSession>["session"],
  metaOverrides?: Partial<{
    outputFile: string | undefined;
    sessionId: string;
    sessionDir: string;
    agentName: string;
    agentMaxTurns: number | undefined;
    agentGraceTurns: number | undefined;
    lifecycle: ReturnType<typeof createChildLifecycleMock>;
  }>,
) {
  const lifecycle = metaOverrides?.lifecycle ?? createChildLifecycleMock();
  const hasOutputFile = metaOverrides != null && "outputFile" in metaOverrides;
  const sub = new SubagentSession(session as unknown as AgentSession, {
    outputFile: hasOutputFile ? metaOverrides.outputFile : "/sessions/child.jsonl",
    sessionId: metaOverrides?.sessionId ?? "child-session-default",
    sessionDir: metaOverrides?.sessionDir ?? "/sessions/dir",
    agentName: metaOverrides?.agentName ?? "Explore",
    agentMaxTurns: metaOverrides?.agentMaxTurns,
    agentGraceTurns: metaOverrides?.agentGraceTurns,
    lifecycle,
  });
  return { sub, lifecycle };
}

let lifecycle: ReturnType<typeof createChildLifecycleMock>;

beforeEach(() => {
  lifecycle = createChildLifecycleMock();
});

describe("SubagentSession — accessors", () => {
  it("exposes the wrapped session and outputFile", () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session, { outputFile: "/out.jsonl" });
    expect(sub.session).toBe(session);
    expect(sub.outputFile).toBe("/out.jsonl");
  });

  it("returns undefined outputFile when none was persisted", () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session, { outputFile: undefined });
    expect(sub.outputFile).toBeUndefined();
  });
});

describe("SubagentSession — runTurnLoop response capture", () => {
  it("returns the final assistant text even when no text_delta events streamed", async () => {
    const { session } = createSession("LOCKED");
    const { sub } = makeSubagentSession(session);
    const result = await sub.runTurnLoop("Say LOCKED", {});
    expect(result.responseText).toBe("LOCKED");
  });

  it("captures streamed text_delta events as the response", async () => {
    const { session, listeners } = createSession("FALLBACK");
    session.prompt = vi.fn(async () => {
      for (const l of listeners) {
        l({ type: "message_start" });
        l({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "hello " },
        });
        l({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "world" },
        });
      }
    });
    const { sub } = makeSubagentSession(session);
    const result = await sub.runTurnLoop("go", {});
    expect(result.responseText).toBe("hello world");
  });
});

describe("SubagentSession — runTurnLoop turn limits", () => {
  it("does not steer or duplicate a final HANDOFF that ends naturally at maxTurns", async () => {
    const handoff = "## HANDOFF\n\n**status:** complete";
    const { session, listeners } = createSession(handoff);
    programTurns(session, listeners, 1, handoff, ["stop"]);
    const { sub } = makeSubagentSession(session);

    const result = await sub.runTurnLoop("go", { maxTurns: 1, graceTurns: 0 });

    expect(session.steer).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
    expect(result).toEqual({ responseText: handoff, aborted: false, steered: false });
  });

  it("steers at the soft limit and aborts after the grace window", async () => {
    const { session, listeners } = createSession("done");
    programTurns(session, listeners, 3);
    const { sub } = makeSubagentSession(session);
    const result = await sub.runTurnLoop("go", { maxTurns: 2, graceTurns: 1 });
    expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("turn limit"));
    expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("required output format"));
    expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("once"));
    expect(session.abort).toHaveBeenCalled();
    expect(result.aborted).toBe(true);
    expect(result.steered).toBe(true);
  });

  it("graceTurns extends the window so a finishing agent is not aborted", async () => {
    const { session, listeners } = createSession("done");
    programTurns(session, listeners, 3);
    const { sub } = makeSubagentSession(session);
    const result = await sub.runTurnLoop("go", { maxTurns: 1, graceTurns: 3 });
    expect(result.steered).toBe(true);
    expect(result.aborted).toBe(false);
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("does not abort a final response on the grace boundary", async () => {
    const { session, listeners } = createSession("done");
    programTurns(session, listeners, 2, "done", ["toolUse", "stop"]);
    const { sub } = makeSubagentSession(session);

    const result = await sub.runTurnLoop("go", { maxTurns: 1, graceTurns: 1 });

    expect(result).toMatchObject({ aborted: false, steered: true });
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("per-call maxTurns takes precedence over agentMaxTurns and defaultMaxTurns", async () => {
    const { session, listeners } = createSession("done");
    programTurns(session, listeners, 2);
    const { sub } = makeSubagentSession(session, { agentMaxTurns: 1 });
    await sub.runTurnLoop("go", { maxTurns: 3, defaultMaxTurns: 1, graceTurns: 1 });
    expect(session.steer).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("falls back to agentMaxTurns when no per-call maxTurns is set", async () => {
    const { session, listeners } = createSession("done");
    programTurns(session, listeners, 1);
    const { sub } = makeSubagentSession(session, { agentMaxTurns: 1 });
    const result = await sub.runTurnLoop("go", { defaultMaxTurns: 9 });
    expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("turn limit"));
    expect(result.steered).toBe(true);
  });

  it("falls back to defaultMaxTurns when neither per-call nor agentMaxTurns is set", async () => {
    const { session, listeners } = createSession("done");
    programTurns(session, listeners, 1);
    const { sub } = makeSubagentSession(session);
    const result = await sub.runTurnLoop("go", { defaultMaxTurns: 1, graceTurns: 5 });
    expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("turn limit"));
    expect(result.steered).toBe(true);
  });
});

describe("SubagentSession — runTurnLoop parent abort signal", () => {
  it("aborts the session when the parent signal fires mid-prompt", async () => {
    const controller = new AbortController();
    const { session } = createSession("X");
    // prompt stays in flight until the parent signal aborts.
    session.prompt = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          controller.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    );
    const { sub } = makeSubagentSession(session);
    const promise = sub.runTurnLoop("go", { signal: controller.signal });
    controller.abort();
    await promise;
    expect(session.abort).toHaveBeenCalled();
  });

  it("does not abort the session when the parent signal never fires", async () => {
    const controller = new AbortController();
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session);
    await sub.runTurnLoop("go", { signal: controller.signal });
    expect(session.abort).not.toHaveBeenCalled();
  });
});

describe("SubagentSession — runTurnLoop lifecycle events", () => {
  it("emits completed with the run outcome on the success path", async () => {
    const { session } = createSession("OK");
    const { sub } = makeSubagentSession(session, {
      sessionDir: "/d",
      agentName: "Explore",
      lifecycle,
    });
    await sub.runTurnLoop("go", {});
    expect(lifecycle.completed).toHaveBeenCalledOnce();
    expect(lifecycle.completed).toHaveBeenCalledWith({
      sessionDir: "/d",
      agentName: "Explore",
      aborted: false,
      steered: false,
    });
  });

  it("does not emit disposed from runTurnLoop (disposal is separate)", async () => {
    const { session } = createSession("OK");
    const { sub } = makeSubagentSession(session, { lifecycle });
    await sub.runTurnLoop("go", {});
    expect(lifecycle.disposed).not.toHaveBeenCalled();
  });

  it("skips completed when prompt throws and does not emit disposed", async () => {
    const { session } = createSession("OK");
    session.prompt = vi.fn().mockRejectedValue(new Error("prompt failed"));
    const { sub } = makeSubagentSession(session, { lifecycle });
    await expect(sub.runTurnLoop("go", {})).rejects.toThrow("prompt failed");
    expect(lifecycle.completed).not.toHaveBeenCalled();
    expect(lifecycle.disposed).not.toHaveBeenCalled();
  });
});

describe("SubagentSession — runTurnLoop afterPrompt segments", () => {
  function completion(content: string): TurnMessage {
    return { customType: "subagent-notification", content, display: true };
  }

  /** Program sendCustomMessage so a triggering delivery runs `turns` turns and replies. */
  function programDelivery(
    session: ReturnType<typeof createSession>["session"],
    listeners: ReturnType<typeof createSession>["listeners"],
    turns: number,
    finalText: string,
  ) {
    session.sendCustomMessage = vi.fn(async (_message, options) => {
      if (!options?.triggerTurn) return;
      for (let i = 0; i < turns; i++) emitTurnEnd(listeners);
      session.messages.push({ role: "assistant", content: [{ type: "text", text: finalText }] });
    });
  }

  it("counts turns across segments, so the soft limit can fire in a delivery", async () => {
    const { session, listeners } = createSession("first");
    programTurns(session, listeners, 2, "first");
    programDelivery(session, listeners, 1, "after children");
    const { sub } = makeSubagentSession(session, { lifecycle });

    const result = await sub.runTurnLoop("go", {
      maxTurns: 3,
      graceTurns: 5,
      afterPrompt: async (run) => {
        expect(session.steer).not.toHaveBeenCalled();
        expect(lifecycle.completed).not.toHaveBeenCalled();
        await run.deliver([completion("child done")]);
      },
    });

    expect(session.steer).toHaveBeenCalledWith(expect.stringContaining("turn limit"));
    expect(result).toEqual({ responseText: "after children", aborted: false, steered: true });
    expect(lifecycle.completed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ aborted: false, steered: true }),
    );
  });

  it("reports the run exhausted once a later segment hits the hard limit", async () => {
    const { session, listeners } = createSession("first");
    programTurns(session, listeners, 1, "first");
    programDelivery(session, listeners, 1, "cut off");
    const { sub } = makeSubagentSession(session);
    let exhaustedAfterPrompt: boolean | undefined;
    let exhaustedAfterDelivery: boolean | undefined;

    const result = await sub.runTurnLoop("go", {
      maxTurns: 2,
      graceTurns: 0,
      afterPrompt: async (run) => {
        exhaustedAfterPrompt = run.exhausted;
        await run.deliver([completion("child done")]);
        exhaustedAfterDelivery = run.exhausted;
      },
    });

    expect(exhaustedAfterPrompt).toBe(false);
    expect(exhaustedAfterDelivery).toBe(true);
    expect(session.abort).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ aborted: true, steered: true });
  });

  it("delivers queued messages together, triggering a turn only on the last", async () => {
    const { session } = createSession("first");
    const { sub } = makeSubagentSession(session);
    const messages = [completion("a"), completion("b"), completion("c")];

    await sub.runTurnLoop("go", { afterPrompt: (run) => run.deliver(messages) });

    expect(session.sendCustomMessage.mock.calls).toEqual([
      [messages[0], { triggerTurn: false }],
      [messages[1], { triggerTurn: false }],
      [messages[2], { triggerTurn: true }],
    ]);
  });

  it("runs a prompt segment from afterPrompt and returns its response", async () => {
    const { session } = createSession("first");
    const { sub } = makeSubagentSession(session, { lifecycle });
    session.prompt.mockImplementationOnce(async () => {
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "first" }] });
    });

    const result = await sub.runTurnLoop("go", {
      afterPrompt: async (run) => {
        session.prompt.mockImplementationOnce(async () => {
          session.messages.push({
            role: "assistant",
            content: [{ type: "text", text: "steered" }],
          });
        });
        await run.prompt("change course");
      },
    });

    expect(session.prompt.mock.calls).toEqual([["go"], ["change course"]]);
    expect(result.responseText).toBe("steered");
    expect(lifecycle.completed).toHaveBeenCalledOnce();
  });
});

describe("SubagentSession — resumeTurnLoop", () => {
  it("re-prompts the session and returns the final assistant text", async () => {
    const { session } = createSession("RESUMED");
    const { sub } = makeSubagentSession(session);
    const text = await sub.resumeTurnLoop("Continue", {});
    expect(session.prompt).toHaveBeenCalledWith("Continue");
    expect(text).toBe("RESUMED");
  });

  it("emits completion but not disposal", async () => {
    const { session } = createSession("RESUMED");
    const { sub } = makeSubagentSession(session, { lifecycle });
    await sub.resumeTurnLoop("Continue", {});
    expect(lifecycle.completed).toHaveBeenCalledOnce();
    expect(lifecycle.disposed).not.toHaveBeenCalled();
  });
});

describe("SubagentSession — steer", () => {
  it("delegates the message to the live session", async () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session);
    await sub.steer("hurry up");
    expect(session.steer).toHaveBeenCalledWith("hurry up");
  });
});

describe("SubagentSession — delegate methods", () => {
  it("getConversation returns formatted text from session messages", () => {
    const { session } = createSession("X");
    session.messages.push({ role: "user", content: "Hello" });
    session.messages.push({
      role: "assistant",
      content: [{ type: "text", text: "World" }],
    });
    const { sub } = makeSubagentSession(session);
    const conv = sub.getConversation();
    expect(conv).toContain("[User]: Hello");
    expect(conv).toContain("[Assistant");
    expect(conv).toContain("World");
  });

  it("getContextPercent returns the session context percent", () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session);
    expect(sub.getContextPercent()).toBe(42);
  });

  it("getContextPercent returns null when getSessionStats is unavailable", () => {
    const { session } = createSession("X");
    session.getSessionStats = vi.fn(() => {
      throw new Error("no stats");
    });
    const { sub } = makeSubagentSession(session);
    expect(sub.getContextPercent()).toBeNull();
  });

  it("subscribe delegates to the underlying session", () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session);
    const fn = vi.fn();
    const unsub = sub.subscribe(fn);
    expect(session.subscribe).toHaveBeenCalledWith(fn);
    expect(typeof unsub).toBe("function");
  });

  it("getSessionStats delegates to the underlying session", () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session);
    const stats = sub.getSessionStats();
    expect(session.getSessionStats).toHaveBeenCalled();
    expect(stats.tokens.input).toBe(100);
  });

  it("messages returns the underlying session messages", () => {
    const { session } = createSession("X");
    session.messages.push({ role: "user", content: "hi" });
    const { sub } = makeSubagentSession(session);
    expect(sub.messages).toBe(session.messages);
  });

  it("agentMessages returns the underlying session messages typed", () => {
    const { session } = createSession("X");
    session.messages.push({ role: "user", content: "hi" });
    const { sub } = makeSubagentSession(session);
    expect(sub.agentMessages).toBe(session.messages);
  });

  it("getToolDefinition delegates to the underlying session", () => {
    const { session } = createSession("X");
    const def = { name: "read" };
    session.getToolDefinition = vi.fn(() => def);
    const { sub } = makeSubagentSession(session);
    expect(sub.getToolDefinition("read")).toBe(def);
    expect(session.getToolDefinition).toHaveBeenCalledWith("read");
  });
});

describe("SubagentSession — dispose", () => {
  it("disposes the session and emits disposed with the child session id", async () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session, { sessionId: "child-session-abc", lifecycle });
    await sub.dispose();
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(lifecycle.disposed).toHaveBeenCalledOnce();
    expect(lifecycle.disposed).toHaveBeenCalledWith({ sessionId: "child-session-abc" });
  });

  it("emits session_shutdown to the child's extensions before disposing the session", async () => {
    const { session, calls } = createSession("X");
    const { sub } = makeSubagentSession(session);
    await sub.dispose();
    expect(session.extensionRunner.emit).toHaveBeenCalledWith({
      type: "session_shutdown",
      reason: "quit",
    });
    expect(calls).toEqual(["emit", "dispose"]);
  });

  it("unregisters the child only after its shutdown handlers have run", async () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session, { lifecycle });
    session.extensionRunner.emit = vi.fn((_event: unknown): Promise<unknown> => {
      expect(lifecycle.disposed).not.toHaveBeenCalled();
      return Promise.resolve(undefined);
    });
    await sub.dispose();
    expect(lifecycle.disposed).toHaveBeenCalledOnce();
  });

  it("disposes a child whose extensions registered no shutdown handler", async () => {
    const { session, calls } = createSession("X");
    session.hasExtensionHandlers = vi.fn((_eventType: string): boolean => false);
    const { sub } = makeSubagentSession(session, { lifecycle });
    await sub.dispose();
    expect(session.extensionRunner.emit).not.toHaveBeenCalled();
    expect(calls).toEqual(["dispose"]);
    expect(lifecycle.disposed).toHaveBeenCalledOnce();
  });

  it("is idempotent: a second dispose neither re-emits nor re-disposes", async () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session, { lifecycle });
    await sub.dispose();
    await sub.dispose();
    expect(session.extensionRunner.emit).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(lifecycle.disposed).toHaveBeenCalledOnce();
  });

  it("guards re-entry before its first await, so concurrent disposes emit once", async () => {
    const { session } = createSession("X");
    const { sub } = makeSubagentSession(session, { lifecycle });
    await Promise.all([sub.dispose(), sub.dispose()]);
    expect(session.extensionRunner.emit).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });
});
