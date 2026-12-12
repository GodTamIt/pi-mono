import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ForegroundParams, runForeground } from "../../src/tools/foreground-runner.ts";
import type { UserMessageContext } from "../../src/tools/yield-to-user.ts";
import { PENDING_MESSAGE_POLL_MS } from "../../src/tools/yield-to-user.ts";
import type { Subagent } from "../../src/types.ts";
import { createToolDeps } from "../helpers/make-deps.ts";
import { createResolvedSpawnConfig } from "../helpers/make-spawn-config.ts";
import { createTestSubagent } from "../helpers/make-subagent.ts";
import { STUB_SNAPSHOT } from "../helpers/stub-ctx.ts";

/** A foreground manager double whose spawnForeground hands back `record`. */
function managerReturning(record: Subagent) {
  return { ...createToolDeps().manager, spawnForeground: vi.fn(() => record) };
}

/** A running record whose run settles only when the returned `settle` is called. */
function pendingRecord(overrides: Parameters<typeof createTestSubagent>[0] = {}) {
  const record = createTestSubagent({
    status: "running",
    completedAt: undefined,
    result: undefined,
    ...overrides,
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  record.setQueuedPromise(promise);
  return { record, settle: resolve };
}

function makeParams(overrides: Partial<ForegroundParams> = {}): ForegroundParams {
  return {
    config: createResolvedSpawnConfig({ description: "fg task" }),
    baseline: STUB_SNAPSHOT,
    parentSession: { parentSessionFile: "/sessions/parent.jsonl", parentSessionId: "session-1" },
    ...overrides,
  };
}

describe("runForeground", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns completion message with tool use count on success", async () => {
    const { manager } = createToolDeps();
    const result = await runForeground(manager, makeParams(), undefined, undefined);
    expect(result.content[0]?.text).toContain("Agent completed");
    expect(result.content[0]?.text).toContain("3 tool uses");
    expect(result.content[0]?.text).toContain("All done.");
  });

  it("marks the returned record consumed (foreground-return delivery edge)", async () => {
    const record = createTestSubagent();
    await runForeground(managerReturning(record), makeParams(), undefined, undefined);
    expect(record.consumed).toBe(true);
  });

  it("marks consumed even when the agent errored (result delivered in the tool result)", async () => {
    const record = createTestSubagent({ status: "error", error: "boom" });
    await runForeground(managerReturning(record), makeParams(), undefined, undefined);
    expect(record.consumed).toBe(true);
  });

  it("returns error message when agent record status is error", async () => {
    const manager = managerReturning(
      createTestSubagent({ status: "error", error: "Context window exceeded" }),
    );
    const result = await runForeground(manager, makeParams(), undefined, undefined);
    expect(result.content[0]?.text).toContain("Agent failed");
    expect(result.content[0]?.text).toContain("Context window exceeded");
  });

  it("returns error text when spawnForeground throws", async () => {
    const deps = createToolDeps({
      manager: {
        ...createToolDeps().manager,
        spawnForeground: vi.fn(() => {
          throw new Error("runner crashed");
        }),
      },
    });
    const result = await runForeground(deps.manager, makeParams(), undefined, undefined);
    expect(result.content[0]?.text).toContain("runner crashed");
  });

  it("includes fallback note when fellBack is true", async () => {
    const { manager } = createToolDeps();
    const result = await runForeground(
      manager,
      makeParams({
        config: createResolvedSpawnConfig({
          rawType: "unknown-type",
          fellBack: true,
          description: "fg task",
        }),
      }),
      undefined,
      undefined,
    );
    expect(result.content[0]?.text).toContain('Unknown agent type "unknown-type"');
  });

  it("calls onUpdate with streaming details while running", async () => {
    const { record, settle } = pendingRecord();
    const onUpdate = vi.fn();
    const runPromise = runForeground(managerReturning(record), makeParams(), undefined, onUpdate);

    // Advance timer to trigger a spinner tick
    await vi.advanceTimersByTimeAsync(100);
    expect(onUpdate).toHaveBeenCalled();

    record.markCompleted("done");
    settle();
    await runPromise;
  });

  it("does not stream running metadata after the live record settles", async () => {
    const { record, settle } = pendingRecord({ startedAt: 1000, turnCount: 7 });
    vi.spyOn(record, "getContextPercent").mockReturnValue(35);
    const spawnForeground = vi.fn((_baseline, _type, _task, options) => {
      options.observer?.onSessionCreated?.(record);
      return record;
    });
    const deps = createToolDeps({
      manager: { ...createToolDeps().manager, spawnForeground },
    });
    const onUpdate = vi.fn();
    const runPromise = runForeground(deps.manager, makeParams(), undefined, onUpdate);

    record.markCompleted("done", 2000);
    await vi.advanceTimersByTimeAsync(100);

    const streamed = onUpdate.mock.calls.at(-1)?.[0].details;
    expect(streamed.status).toBe("completed");
    expect(streamed.durationMs).toBe(1000);
    expect(streamed.contextPercent).toBe(35);

    // One settled update is streamed, then the interval stops ticking
    const settledCalls = onUpdate.mock.calls.length;
    await vi.advanceTimersByTimeAsync(400);
    expect(onUpdate.mock.calls.length).toBe(settledCalls);

    settle();
    await runPromise;
  });

  it("clears spinner interval on error and does not leave it running", async () => {
    const deps = createToolDeps({
      manager: {
        ...createToolDeps().manager,
        spawnForeground: vi.fn(() => {
          throw new Error("fail");
        }),
      },
    });
    const onUpdate = vi.fn();
    await runForeground(deps.manager, makeParams(), undefined, onUpdate);

    onUpdate.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    // Interval must have been cleared — no further onUpdate calls
    expect(onUpdate).not.toHaveBeenCalled();
  });

  describe("background handoff", () => {
    it("moves a running child to the background when the user queues a message", async () => {
      const { record } = pendingRecord();
      let pending = false;
      const ctx: UserMessageContext = { hasPendingMessages: () => pending };
      let settled = false;
      const runPromise = runForeground(
        managerReturning(record),
        makeParams(),
        undefined,
        vi.fn(),
        ctx,
      ).finally(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(PENDING_MESSAGE_POLL_MS * 4);
      expect(settled).toBe(false);

      pending = true;
      await vi.advanceTimersByTimeAsync(PENDING_MESSAGE_POLL_MS);
      const result = await runPromise;

      const text = result.content[0]?.text ?? "";
      expect(text).toContain("Agent moved to background because the user sent a message.");
      expect(text).toContain(`Agent ID: ${record.id}`);
      expect(text).toContain("you will be notified");
      expect(result.details).toMatchObject({
        isBackground: true,
        status: "running",
        agentId: record.id,
      });
      expect(record.execution.isBackground).toBe(true);
      expect(record.invocation?.runInBackground).toBe(true);
      expect(record.isActive()).toBe(true);
      // The completion is still owed to the parent through the notification path.
      expect(record.consumed).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("tells a delegating child its spawner's steer moved the grandchild", async () => {
      const { record } = pendingRecord();
      const runPromise = runForeground(
        managerReturning(record),
        makeParams({ lineage: { ownerId: "lead-1", depth: 2, remainingDepth: 0 } }),
        undefined,
        vi.fn(),
        { hasPendingMessages: () => true },
      );
      await vi.advanceTimersByTimeAsync(PENDING_MESSAGE_POLL_MS);
      const text = (await runPromise).content[0]?.text ?? "";

      expect(text).toContain("because you were sent a steering message.");
      expect(text).toContain("delivered to you before your run ends");
      expect(text).not.toContain("the user");
    });

    it("returns at once when a user message is already queued", async () => {
      const { record } = pendingRecord();
      const result = await runForeground(
        managerReturning(record),
        makeParams(),
        undefined,
        vi.fn(),
        { hasPendingMessages: () => true },
      );
      expect(result.content[0]?.text).toContain("Agent moved to background");
      expect(record.execution.isBackground).toBe(true);
    });

    it("returns the final result when the child settles before any message", async () => {
      const { record, settle } = pendingRecord();
      const runPromise = runForeground(managerReturning(record), makeParams(), undefined, vi.fn(), {
        hasPendingMessages: () => false,
      });
      record.markCompleted("finished in the foreground");
      settle();
      const result = await runPromise;
      expect(result.content[0]?.text).toContain("Agent completed");
      expect(result.content[0]?.text).toContain("finished in the foreground");
      expect(record.execution.isBackground).toBe(false);
      expect(record.consumed).toBe(true);
    });

    it("returns the final result when the child finished as the message arrived", async () => {
      const record = createTestSubagent({ result: "already done" });
      const result = await runForeground(
        managerReturning(record),
        makeParams(),
        undefined,
        vi.fn(),
        { hasPendingMessages: () => true },
      );
      expect(result.content[0]?.text).toContain("already done");
      expect(record.execution.isBackground).toBe(false);
      expect(record.consumed).toBe(true);
    });

    it("keeps blocking when the context cannot report pending messages", async () => {
      const { record, settle } = pendingRecord();
      let settled = false;
      const runPromise = runForeground(managerReturning(record), makeParams(), undefined, vi.fn(), {
        hasPendingMessages: () => {
          throw new Error("stale extension context");
        },
      }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(PENDING_MESSAGE_POLL_MS * 4);
      expect(settled).toBe(false);
      record.markCompleted("done");
      settle();
      expect((await runPromise).content[0]?.text).toContain("Agent completed");
    });
  });
});
