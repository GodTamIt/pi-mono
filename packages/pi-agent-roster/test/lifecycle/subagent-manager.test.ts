import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConcurrencyLimiter } from "../../src/lifecycle/concurrency-limiter.ts";
import type { CreateSubagentSessionParams } from "../../src/lifecycle/create-subagent-session.ts";
import {
  SubagentManager,
  type SubagentManagerObserver,
} from "../../src/lifecycle/subagent-manager.ts";
import { SubagentSession, type TurnMessage } from "../../src/lifecycle/subagent-session.ts";
import type { WorkspaceProvider } from "../../src/lifecycle/workspace.ts";
import { NotificationManager } from "../../src/observation/notification.ts";
import { SubagentEventsObserver } from "../../src/observation/subagent-events-observer.ts";
import type { RunConfig } from "../../src/runtime.ts";
import type { Subagent } from "../../src/types.ts";
import { createBlockingFactory, createSessionFactory } from "../helpers/manager-stubs.ts";
import {
  createMockSession,
  createSubagentSessionStub,
  emitResumeUsageAndCompaction,
  toAgentSession,
  toSubagentSession,
} from "../helpers/mock-session.ts";
import { STUB_SNAPSHOT } from "../helpers/stub-ctx.ts";
import { createChildLifecycleMock } from "../helpers/subagent-session-io.ts";

/** Default max concurrent background agents (matches production default). */
const DEFAULT_MAX_CONCURRENT = 4;

type SessionFactory = (params: CreateSubagentSessionParams) => Promise<SubagentSession>;

function expectDefined<T>(value: T | undefined, label: string): T {
  expect(value, `${label} should be defined`).toBeDefined();
  if (value === undefined) throw new Error(`${label} should be defined`);
  return value;
}

function getRecord(manager: SubagentManager, id: string): Subagent {
  return expectDefined(manager.getRecord(id), `record ${id}`);
}

function firstCall<TArgs extends unknown[]>(calls: TArgs[]): TArgs {
  return expectDefined(calls[0], "first mock call");
}

/** Default factory: resolves to a fresh SubagentSession stub on every spawn. */
function defaultFactory(): SessionFactory {
  return vi.fn(async (_params: CreateSubagentSessionParams) =>
    toSubagentSession(createSubagentSessionStub()),
  );
}

/** Test helper: construct an SubagentManager with injected stubs. */
function createManager(overrides?: {
  createSubagentSession?: SessionFactory;
  observer?: Partial<SubagentManagerObserver>;
  getMaxConcurrent?: () => number;
  getRunConfig?: () => RunConfig;
  getRetentionPolicy?: () => {
    consumedSessionRetentionMinutes: number;
    unconsumedSessionRetentionMinutes: number;
  };
  baseCwd?: string;
}) {
  const createSubagentSession: SessionFactory =
    overrides?.createSubagentSession ?? defaultFactory();
  const observer: SubagentManagerObserver | undefined = overrides?.observer
    ? {
        onSubagentStarted: overrides.observer.onSubagentStarted ?? (() => {}),
        onSubagentCompleted: overrides.observer.onSubagentCompleted ?? (() => {}),
        onSubagentResumed: overrides.observer.onSubagentResumed ?? (() => {}),
        onSubagentCompacted: overrides.observer.onSubagentCompacted ?? (() => {}),
        onSubagentCreated: overrides.observer.onSubagentCreated ?? (() => {}),
        ...(overrides.observer.onSubagentSessionCreated
          ? { onSubagentSessionCreated: overrides.observer.onSubagentSessionCreated }
          : {}),
        ...(overrides.observer.onSubagentChanged
          ? { onSubagentChanged: overrides.observer.onSubagentChanged }
          : {}),
      }
    : undefined;
  const limiter = new ConcurrencyLimiter(
    overrides?.getMaxConcurrent ?? (() => DEFAULT_MAX_CONCURRENT),
  );
  const mgr = new SubagentManager({
    createSubagentSession,
    observer,
    limiter,
    baseCwd: overrides?.baseCwd ?? "/repo",
    getRunConfig: overrides?.getRunConfig,
    getRetentionPolicy: overrides?.getRetentionPolicy,
  });
  return { manager: mgr, createSubagentSession, limiter };
}

/** Spawn a background agent using STUB_SNAPSHOT. */
function spawnBg(mgr: SubagentManager, prompt = "test", desc = prompt) {
  return mgr.spawn(STUB_SNAPSHOT, "general-purpose", prompt, {
    description: desc,
    isBackground: true,
  });
}

/** Spawn a foreground agent using STUB_SNAPSHOT. */
function spawnFg(mgr: SubagentManager, prompt = "test", desc = prompt) {
  return mgr.spawnAndWait(STUB_SNAPSHOT, "general-purpose", prompt, {
    description: desc,
  });
}

/** Spawn a background agent carrying a parentSession.toolCallId (notification path). */
function spawnBgWithToolCall(
  mgr: SubagentManager,
  toolCallId: string,
  prompt = "test",
  desc = prompt,
) {
  return mgr.spawn(STUB_SNAPSHOT, "general-purpose", prompt, {
    description: desc,
    isBackground: true,
    parentSession: { toolCallId },
  });
}

/** Arrange a manager at limit 1 with two bg agents over a blocking factory: first runs, second queues. */
function arrangeQueuedPair(observer?: Partial<SubagentManagerObserver>) {
  const factory = createBlockingFactory();
  const { manager: mgr } = createManager({
    createSubagentSession: factory,
    getMaxConcurrent: () => 1,
    ...(observer ? { observer } : {}),
  });
  const running = spawnBg(mgr, "a");
  const queued = spawnBg(mgr, "b");
  return { manager: mgr, factory, running, queued };
}

/**
 * Arrange a manager whose onSubagentCompleted observer forwards to a real
 * NotificationManager (mirroring SubagentEventsObserver's unconditional
 * sendCompletion delegation), with one background agent spawned via a tool
 * call. The act (when the record is marked consumed relative to awaiting)
 * stays in each test.
 */
function seedNotificationScenario() {
  const sendMessage = vi.fn();
  const notifications = new NotificationManager(sendMessage);
  const { manager } = createManager({
    observer: { onSubagentCompleted: (r) => notifications.sendCompletion(r) },
  });
  // The spawning tool call runs inside a parent agent run, so nudges are
  // withheld until it settles.
  notifications.onParentAgentStart();
  const id = spawnBgWithToolCall(manager, "tc-1");
  const record = getRecord(manager, id);
  return { manager, record, notifications, sendMessage };
}

describe("SubagentManager — Bug 1 race condition (consumed state vs onComplete)", () => {
  let manager: SubagentManager;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await manager.dispose();
    vi.useRealTimers();
  });

  it("marking consumed after awaiting still suppresses the nudge (flush-time re-check)", async () => {
    const seeded = seedNotificationScenario();
    manager = seeded.manager;
    const { record, sendMessage } = seeded;

    // onSubagentCompleted already withheld the nudge by the time this await
    // resumes (it fires synchronously inside record.promise's resolution
    // chain). The parent pulls the result (markConsumed) later in the same
    // run; the notification manager re-reads record.consumed when the run
    // settles and drops the nudge — no separate cancel call needed.
    await record.promise;
    record.markConsumed();

    seeded.notifications.onParentAgentSettled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("marking consumed before await suppresses the nudge (schedule-time guard)", async () => {
    const seeded = seedNotificationScenario();
    manager = seeded.manager;
    const { record, sendMessage } = seeded;

    // The parent already holds the result: sendCompletion sees record.consumed
    // at enqueue time and never withholds a nudge to flush.
    record.markConsumed();
    await record.promise;

    seeded.notifications.onParentAgentSettled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("onComplete is not called for foreground agents", async () => {
    let onCompleteCalled = false;
    ({ manager } = createManager({
      observer: {
        onSubagentCompleted: () => {
          onCompleteCalled = true;
        },
      },
    }));

    await spawnFg(manager);

    expect(onCompleteCalled).toBe(false);
  });
});

describe("SubagentManager — completion callbacks", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("does not let onComplete errors turn a completed agent into a failed run", async () => {
    ({ manager } = createManager({
      observer: {
        onSubagentCompleted: () => {
          throw new Error("stale extension context");
        },
      },
    }));

    const id = spawnBg(manager);
    await expect(manager.getRecord(id)?.promise).resolves.toBeUndefined();

    expect(manager.getRecord(id)?.status).toBe("completed");
  });
});

describe("SubagentManager — cleanup timer", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
    vi.restoreAllMocks();
  });

  it("does not keep the process alive on its own", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    ({ manager } = createManager());
    const result = expectDefined(setIntervalSpy.mock.results[0], "setInterval result");
    if (result.type !== "return") throw new Error("setInterval should return normally");

    expect(result.value.hasRef()).toBe(false);
  });
});

describe("SubagentManager — Bug 3 clearCompleted", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("clearCompleted removes completed records", async () => {
    ({ manager } = createManager());

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    expect(manager.listAgents()).toHaveLength(1);
    await manager.clearCompleted();
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("clearCompleted does not remove running or queued agents", async () => {
    // Use maxConcurrent=1 to keep second agent queued; factory never resolves
    ({ manager } = createManager({
      getMaxConcurrent: () => 1,
      createSubagentSession: createBlockingFactory(),
    }));

    const id1 = spawnBg(manager, "test1", "running agent");
    // Second agent should be queued (limit=1)
    const id2 = spawnBg(manager, "test2", "queued agent");

    expect(manager.getRecord(id1)?.status).toBe("running");
    expect(manager.getRecord(id2)?.status).toBe("queued");

    await manager.clearCompleted();

    // Both should still be present
    expect(manager.getRecord(id1)).toBeDefined();
    expect(manager.getRecord(id2)).toBeDefined();

    // Abort to allow cleanup
    manager.abort(id1);
    manager.abort(id2);
  });

  it("clearCompleted calls dispose on sessions of removed records", async () => {
    const disposeSpy = vi.fn();
    const sess = createMockSession({ dispose: disposeSpy });
    const { factory } = createSessionFactory(sess);
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    await manager.clearCompleted();

    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it("clearCompleted removes error and stopped records", async () => {
    const { factory, stub } = createSessionFactory();
    stub.runTurnLoop.mockRejectedValue(new Error("boom"));
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;
    expect(manager.getRecord(id)?.status).toBe("error");

    await manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();
  });
});

describe("SubagentManager — teardown awaits each child's shutdown", () => {
  let manager: SubagentManager;

  /** A manager holding one completed agent whose teardown the test controls. */
  async function seedGatedTeardown() {
    const { factory, stub } = createSessionFactory();
    const teardown = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args
    stub.dispose = vi.fn((): Promise<void> => teardown.promise);
    ({ manager } = createManager({ createSubagentSession: factory }));
    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;
    return { id, teardown, stub };
  }

  it("clearCompleted resolves only after the removed record's teardown settles", async () => {
    const { teardown } = await seedGatedTeardown();

    let settled = false;
    const pending = manager.clearCompleted().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    teardown.resolve();
    await pending;
    expect(settled).toBe(true);
  });

  it("clearCompleted drops the record before awaiting its teardown", async () => {
    const { id, teardown } = await seedGatedTeardown();

    const pending = manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();

    teardown.resolve();
    await pending;
  });

  it("dispose resolves only after every record's teardown settles", async () => {
    const { teardown } = await seedGatedTeardown();

    let settled = false;
    const pending = manager.dispose().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    teardown.resolve();
    await pending;
    expect(settled).toBe(true);
  });

  it("dispose tears down every record even when one teardown rejects", async () => {
    const failing = createSessionFactory();
    failing.stub.dispose = vi.fn((): Promise<void> => Promise.reject(new Error("teardown failed")));
    const healthy = createSessionFactory();
    const factories = [failing.factory, healthy.factory];
    ({ manager } = createManager({
      createSubagentSession: vi.fn(async (params: CreateSubagentSessionParams) =>
        (factories.shift() ?? healthy.factory)(params),
      ),
    }));

    const first = spawnBg(manager, "test1", "first");
    const second = spawnBg(manager, "test2", "second");
    await manager.getRecord(first)?.promise;
    await manager.getRecord(second)?.promise;

    await expect(manager.dispose()).resolves.toBeUndefined();
    expect(failing.stub.dispose).toHaveBeenCalledOnce();
    expect(healthy.stub.dispose).toHaveBeenCalledOnce();
    expect(manager.listAgents()).toHaveLength(0);
  });
});

describe("SubagentManager — consumption-aware session release sweep", () => {
  let manager: SubagentManager;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.dispose();
    vi.useRealTimers();
  });

  /** Spawn a background agent over a session factory and await its completion. */
  async function spawnCompleted(
    outputFile: string | undefined = "/tasks/agent.jsonl",
    getRetentionPolicy?: () => {
      consumedSessionRetentionMinutes: number;
      unconsumedSessionRetentionMinutes: number;
    },
  ): Promise<string> {
    const { factory } = createSessionFactory(createMockSession(), outputFile);
    ({ manager } = createManager({
      createSubagentSession: factory,
      ...(getRetentionPolicy ? { getRetentionPolicy } : {}),
    }));
    const id = spawnBg(manager, "test", "investigate the bug");
    await manager.getRecord(id)?.promise;
    return id;
  }

  it("releases a consumed agent's session 10 min after consumption but keeps the record", async () => {
    const id = await spawnCompleted("/tasks/agent.jsonl");
    const record = getRecord(manager, id);
    const completedAt = expectDefined(record.completedAt, "completion time");
    record.markConsumed(completedAt + 5 * 60_000); // consumed 5 min after completion
    const nowSpy = vi.spyOn(Date, "now");

    // 10 min after completion is only 5 min after consumption → still retained.
    nowSpy.mockReturnValue(completedAt + 10 * 60_000);
    vi.advanceTimersByTime(60_000);
    expect(manager.getRecord(id)?.isSessionReady()).toBe(true);

    // 10 min after consumption → session released, record survives.
    nowSpy.mockReturnValue(completedAt + 15 * 60_000);
    vi.advanceTimersByTime(60_000);
    const swept = getRecord(manager, id);
    expect(swept).toBeDefined();
    expect(swept.isSessionReady()).toBe(false);
    expect(swept.outputFile).toBe("/tasks/agent.jsonl");
  });

  it("holds an unconsumed agent's session past 10 min and releases it at the cap", async () => {
    const id = await spawnCompleted("/tasks/agent.jsonl");
    const completedAt = expectDefined(getRecord(manager, id).completedAt, "completion time");
    const nowSpy = vi.spyOn(Date, "now");

    nowSpy.mockReturnValue(completedAt + 11 * 60_000); // past the consumed window
    vi.advanceTimersByTime(60_000);
    expect(manager.getRecord(id)?.isSessionReady()).toBe(true); // unconsumed → held

    nowSpy.mockReturnValue(completedAt + 721 * 60_000); // past the 12h cap
    vi.advanceTimersByTime(60_000);
    expect(manager.getRecord(id)?.isSessionReady()).toBe(false);
  });

  it("never releases a running or queued agent's session", async () => {
    ({ manager } = createManager({
      getMaxConcurrent: () => 1,
      createSubagentSession: createBlockingFactory(),
    }));
    const runningId = spawnBg(manager, "t1");
    const queuedId = spawnBg(manager, "t2");
    expect(manager.getRecord(runningId)?.status).toBe("running");
    expect(manager.getRecord(queuedId)?.status).toBe("queued");
    const runRelease = vi.spyOn(getRecord(manager, runningId), "releaseSession");
    const queueRelease = vi.spyOn(getRecord(manager, queuedId), "releaseSession");

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000 * 60_000);
    vi.advanceTimersByTime(60_000);

    expect(runRelease).not.toHaveBeenCalled();
    expect(queueRelease).not.toHaveBeenCalled();
    manager.abort(runningId);
    manager.abort(queuedId);
  });

  it("honors a custom retention policy from getRetentionPolicy", async () => {
    const id = await spawnCompleted("/t.jsonl", () => ({
      consumedSessionRetentionMinutes: 1,
      unconsumedSessionRetentionMinutes: 2,
    }));
    const record = getRecord(manager, id);
    const completedAt = expectDefined(record.completedAt, "completion time");
    record.markConsumed(completedAt);
    vi.spyOn(Date, "now").mockReturnValue(completedAt + 2 * 60_000); // 2 min > 1 min window
    vi.advanceTimersByTime(60_000);
    expect(manager.getRecord(id)?.isSessionReady()).toBe(false);
  });

  it("leaves records in place after release (getRecord still resolves them)", async () => {
    const id = await spawnCompleted("/tasks/agent.jsonl");
    const completedAt = expectDefined(getRecord(manager, id).completedAt, "completion time");
    vi.spyOn(Date, "now").mockReturnValue(completedAt + 721 * 60_000);
    vi.advanceTimersByTime(60_000);
    expect(manager.listAgents()).toHaveLength(1);
    expect(manager.getRecord(id)).toBeDefined();
  });
});

// Eager init removes the optional/required asymmetry that previously required
// `??=` defaults at the callback sites and `?? 0` / `?? 1` at the read sites.
describe("SubagentManager — lifetime usage + compaction count are eagerly initialized", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("spawn initializes lifetimeUsage to zeros and compactionCount to 0", () => {
    // Factory never resolves — we just want to inspect the record at spawn time.
    ({ manager } = createManager({ createSubagentSession: createBlockingFactory() }));

    const id = spawnBg(manager);
    const record = getRecord(manager, id);

    expect(record.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(record.compactionCount).toBe(0);

    manager.abort(id);
  });

  it("record observer accumulates assistant usage into record.lifetimeUsage", async () => {
    // The record observer subscribes to session events via the wired subagentSession.
    // Emitting message_end events from runTurnLoop drives stats.
    const session = createMockSession();
    const { factory, stub } = createSessionFactory(session);
    stub.runTurnLoop.mockImplementation(async () => {
      session.emit({
        type: "message_end",
        message: { role: "assistant", usage: { input: 100, output: 50, cacheWrite: 10 } },
      });
      session.emit({
        type: "message_end",
        message: { role: "assistant", usage: { input: 200, output: 80, cacheWrite: 20 } },
      });
      return { responseText: "done", aborted: false, steered: false };
    });
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    expect(manager.getRecord(id)?.lifetimeUsage).toEqual({
      input: 300,
      output: 130,
      cacheWrite: 30,
    });
  });

  it("record observer increments compactionCount on compaction_end events", async () => {
    const compactSeen: Array<{ count: number; reason: string }> = [];

    const session = createMockSession();
    const { factory, stub } = createSessionFactory(session);
    stub.runTurnLoop.mockImplementation(async () => {
      // Compaction fires while the agent is still running — the record passed to
      // onCompact should reflect the just-incremented count.
      session.emit({
        type: "compaction_end",
        aborted: false,
        result: { tokensBefore: 12345 },
        reason: "threshold",
      });
      session.emit({
        type: "compaction_end",
        aborted: false,
        result: { tokensBefore: 22222 },
        reason: "manual",
      });
      return { responseText: "done", aborted: false, steered: false };
    });

    ({ manager } = createManager({
      createSubagentSession: factory,
      observer: {
        onSubagentCompacted: (record, info) => {
          compactSeen.push({ count: record.compactionCount, reason: info.reason });
        },
      },
    }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    expect(compactSeen).toEqual([
      { count: 1, reason: "threshold" },
      { count: 2, reason: "manual" },
    ]);
    expect(manager.getRecord(id)?.compactionCount).toBe(2);
  });

  it("resume() also accumulates usage and increments compactions on the same record", async () => {
    // Spawn with a subscribable session that resume can latch onto.
    const session = createMockSession();
    const { factory, stub } = createSessionFactory(session);
    stub.resumeTurnLoop.mockImplementation(async () => {
      // Emit events through the session — the record observer subscribed by
      // SubagentManager.resume() will pick them up.
      emitResumeUsageAndCompaction(session);
      return "second";
    });
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    // Pre-resume: lifetimeUsage from spawn was zero (run did not emit usage events)
    expect(manager.getRecord(id)?.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(manager.getRecord(id)?.compactionCount).toBe(0);

    await manager.resume(id, "more");

    expect(manager.getRecord(id)?.lifetimeUsage).toEqual({ input: 70, output: 30, cacheWrite: 5 });
    expect(manager.getRecord(id)?.compactionCount).toBe(1);
  });
});

describe("SubagentManager — getRunConfig threads defaultMaxTurns and graceTurns into the turn loop", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("passes defaultMaxTurns and graceTurns from getRunConfig to runTurnLoop", async () => {
    const getRunConfig = vi.fn(() => ({ defaultMaxTurns: 10, graceTurns: 3 }));
    const { factory, stub } = createSessionFactory();
    ({ manager } = createManager({ getRunConfig, createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    const turnOpts = firstCall(stub.runTurnLoop.mock.calls)[1];
    expect(turnOpts.defaultMaxTurns).toBe(10);
    expect(turnOpts.graceTurns).toBe(3);
  });

  it("omits defaultMaxTurns and graceTurns from runTurnLoop when no getRunConfig is provided", async () => {
    const { factory, stub } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    const turnOpts = firstCall(stub.runTurnLoop.mock.calls)[1];
    expect(turnOpts.defaultMaxTurns).toBeUndefined();
    expect(turnOpts.graceTurns).toBeUndefined();
  });
});

describe("SubagentManager — parent session threading", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("threads parentSession from AgentSpawnConfig to the factory params", async () => {
    const { factory } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "test",
      isBackground: true,
      parentSession: {
        parentSessionFile: "/sessions/parent.jsonl",
        parentSessionId: "parent-session-123",
      },
    });

    await vi.waitFor(() => expect(factory).toHaveBeenCalled());

    const params = firstCall(vi.mocked(factory).mock.calls)[0];
    expect(params.parentSession?.parentSessionFile).toBe("/sessions/parent.jsonl");
    expect(params.parentSession?.parentSessionId).toBe("parent-session-123");
  });
});

describe("SubagentManager — dependency injection via options bag", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("calls the injected factory when spawning an agent", async () => {
    const { factory } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    expect(factory).toHaveBeenCalledOnce();
    expect(manager.getRecord(id)?.result).toBe("done");
  });

  it("calls resumeTurnLoop on the SubagentSession when resuming an agent", async () => {
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue("second");
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    await manager.resume(id, "continue");

    expect(stub.resumeTurnLoop).toHaveBeenCalledOnce();
    expect(manager.getRecord(id)?.result).toBe("second");
  });

  it("fires onSubagentResumed when a background agent is resumed", async () => {
    const onSubagentResumed = vi.fn();
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue("second");
    ({ manager } = createManager({
      createSubagentSession: factory,
      observer: { onSubagentResumed },
    }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;
    await manager.resume(id, "continue");

    expect(onSubagentResumed).toHaveBeenCalledExactlyOnceWith(manager.getRecord(id));
  });

  it("does not fire onSubagentResumed when a foreground agent is resumed", async () => {
    const onSubagentResumed = vi.fn();
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue("second");
    ({ manager } = createManager({
      createSubagentSession: factory,
      observer: { onSubagentResumed },
    }));

    const record = await spawnFg(manager);
    await manager.resume(record.id, "continue");

    expect(onSubagentResumed).not.toHaveBeenCalled();
  });

  it("fires onSubagentChanged when a nested foreground run finishes or resumes", async () => {
    const onSubagentChanged = vi.fn();
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue("second");
    ({ manager } = createManager({
      createSubagentSession: factory,
      observer: { onSubagentChanged },
    }));

    const record = await manager.spawnAndWait(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "nested foreground",
      lineage: { ownerId: "owner-1", depth: 2, remainingDepth: 0 },
    });
    expect(onSubagentChanged).toHaveBeenCalledExactlyOnceWith(record);
    expect(record.status).toBe("completed");

    await manager.resume(record.id, "continue");
    expect(onSubagentChanged).toHaveBeenCalledTimes(2);
    expect(onSubagentChanged).toHaveBeenLastCalledWith(record);
  });

  it("does not fire onSubagentChanged for a top-level foreground run", async () => {
    const onSubagentChanged = vi.fn();
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue("second");
    ({ manager } = createManager({
      createSubagentSession: factory,
      observer: { onSubagentChanged },
    }));

    const record = await spawnFg(manager);
    await manager.resume(record.id, "continue");

    expect(onSubagentChanged).not.toHaveBeenCalled();
  });

  it("uses the current resume mode for lifecycle notifications", async () => {
    const onSubagentStarted = vi.fn();
    const onSubagentSessionCreated = vi.fn();
    const onSubagentResumed = vi.fn();
    const { factory, stub } = createSessionFactory(createMockSession(), "/sessions/child.jsonl");
    stub.resumeTurnLoop.mockResolvedValue("second");
    const created = createManager({
      createSubagentSession: factory,
      observer: { onSubagentStarted, onSubagentSessionCreated, onSubagentResumed },
    });
    manager = created.manager;
    const schedule = vi.spyOn(created.limiter, "schedule");

    const record = await spawnFg(manager);
    await manager.resume(record.id, "continue", undefined, undefined, {
      model: undefined,
      snapshot: { stack: "default", runInBackground: true },
    });

    expect(record.execution.isBackground).toBe(true);
    expect(onSubagentStarted).toHaveBeenCalledTimes(2);
    expect(onSubagentSessionCreated).toHaveBeenCalledTimes(2);
    expect(onSubagentResumed).toHaveBeenCalledExactlyOnceWith(record);
    expect(schedule).not.toHaveBeenCalled();
  });
});

describe("SubagentManager — queueing and concurrency with injected stubs", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("queues excess background agents and drains them in order", async () => {
    const startOrder: string[] = [];
    const { promise: gate1, resolve: resolve1 } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args
    const { promise: gate2, resolve: resolve2 } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args

    let callCount = 0;
    const factory: SessionFactory = vi.fn(async () => {
      callCount++;
      const n = callCount;
      startOrder.push(`start-${n}`);
      const stub = createSubagentSessionStub();
      stub.runTurnLoop.mockImplementation(async () => {
        if (n === 1) await gate1;
        if (n === 2) await gate2;
        return { responseText: `result-${n}`, aborted: false, steered: false };
      });
      return toSubagentSession(stub);
    });
    ({ manager } = createManager({ createSubagentSession: factory, getMaxConcurrent: () => 1 }));

    // Spawn two background agents — first runs, second queues
    const id1 = spawnBg(manager, "test1", "first");
    const id2 = spawnBg(manager, "test2", "second");

    expect(manager.getRecord(id1)?.status).toBe("running");
    expect(manager.getRecord(id2)?.status).toBe("queued");

    // Complete first agent — second should start
    resolve1();
    await manager.getRecord(id1)?.promise;

    // Wait for the second to start
    await vi.waitFor(() => expect(manager.getRecord(id2)?.status).toBe("running"));

    resolve2();
    await manager.getRecord(id2)?.promise;

    expect(startOrder).toEqual(["start-1", "start-2"]);
    expect(manager.getRecord(id1)?.result).toBe("result-1");
    expect(manager.getRecord(id2)?.result).toBe("result-2");
  });

  it("gives a queued agent an awaitable promise at spawn (before its slot opens)", () => {
    const { manager: mgr, running, queued } = arrangeQueuedPair();
    manager = mgr;

    // A still-queued agent must already expose a settle-on-completion promise,
    // so waitForAll can await it without relying on a re-poll. (Regression
    // guard: #374 made the promise lazy; the limiter handle is captured eagerly.)
    expect(manager.getRecord(queued)?.status).toBe("queued");
    expect(manager.getRecord(queued)?.promise).toBeInstanceOf(Promise);

    manager.abort(running);
    manager.abort(queued);
  });

  it("abort removes a queued agent without ever running it", () => {
    const { manager: mgr, factory, running, queued } = arrangeQueuedPair();
    manager = mgr;

    expect(manager.getRecord(queued)?.status).toBe("queued");

    // Abort the queued agent
    expect(manager.abort(queued)).toBe(true);
    expect(manager.getRecord(queued)?.status).toBe("stopped");

    // factory was called once (for the first agent), never for the aborted one
    expect(factory).toHaveBeenCalledOnce();

    manager.abort(running);
  });

  it("onStart fires when agent transitions from queued to running", async () => {
    const startedIds: string[] = [];
    const { promise: gate, resolve } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args

    let callCount = 0;
    const factory: SessionFactory = vi.fn(async () => {
      callCount++;
      const n = callCount;
      const stub = createSubagentSessionStub();
      stub.runTurnLoop.mockImplementation(async () => {
        if (n === 1) await gate;
        return { responseText: "ok", aborted: false, steered: false };
      });
      return toSubagentSession(stub);
    });
    ({ manager } = createManager({
      createSubagentSession: factory,
      getMaxConcurrent: () => 1,
      observer: {
        onSubagentStarted: (record) => {
          startedIds.push(record.id);
        },
      },
    }));

    const id1 = spawnBg(manager, "a");
    const id2 = spawnBg(manager, "b");

    // First agent started immediately
    expect(startedIds).toEqual([id1]);

    // Complete first — second should start and fire onStart
    resolve();
    await manager.getRecord(id1)?.promise;
    await vi.waitFor(() => expect(startedIds).toHaveLength(2));

    expect(startedIds).toEqual([id1, id2]);

    await manager.getRecord(id2)?.promise;
  });
});

// Diagnosis, boundary, and these three cases contributed by @daoguademeng in #665.
describe("SubagentManager — stopping a queued agent", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("abort() on a queued agent notifies onSubagentCompleted", () => {
    const completed: Subagent[] = [];
    const {
      manager: mgr,
      running,
      queued,
    } = arrangeQueuedPair({
      onSubagentCompleted: (record) => completed.push(record),
    });
    manager = mgr;

    expect(manager.abort(queued)).toBe(true);

    expect(completed).toHaveLength(1);
    expect(completed[0]).toBe(manager.getRecord(queued));
    expect(manager.getRecord(queued)?.status).toBe("stopped");
    expect(manager.getRecord(queued)?.stoppedWhileQueued).toBe(true);

    manager.abort(running);
  });

  it("abortAll() notifies onSubagentCompleted for queued agents", () => {
    const completed: Subagent[] = [];
    const { manager: mgr, queued } = arrangeQueuedPair({
      onSubagentCompleted: (record) => completed.push(record),
    });
    manager = mgr;

    expect(manager.abortAll()).toBe(2);

    // Only the queued agent notifies here: the running one's session creation
    // never resolves, so its run never reaches completeRun/failRun.
    expect(completed).toHaveLength(1);
    expect(completed[0]).toBe(manager.getRecord(queued));
    expect(manager.getRecord(queued)?.stoppedWhileQueued).toBe(true);
  });

  it("notifies exactly once, even after the stopped agent's slot frees", async () => {
    const completed: Subagent[] = [];
    const { promise: gate, resolve } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args

    let callCount = 0;
    const factory: SessionFactory = vi.fn(async () => {
      callCount++;
      const n = callCount;
      const stub = createSubagentSessionStub();
      stub.runTurnLoop.mockImplementation(async () => {
        if (n === 1) await gate;
        return { responseText: `result-${n}`, aborted: false, steered: false };
      });
      return toSubagentSession(stub);
    });
    ({ manager } = createManager({
      createSubagentSession: factory,
      getMaxConcurrent: () => 1,
      observer: { onSubagentCompleted: (record) => completed.push(record) },
    }));

    const running = spawnBg(manager, "a");
    const queued = spawnBg(manager, "b");
    expect(manager.getRecord(queued)?.status).toBe("queued");

    manager.abort(queued);
    const notificationsFor = (id: string) => completed.filter((record) => record.id === id);
    expect(notificationsFor(queued)).toHaveLength(1);

    // Free the slot. The limiter runs the stopped agent's thunk, which must
    // no-op on guardedRun()'s active guard rather than run and notify again.
    resolve();
    await manager.getRecord(running)?.promise;
    await manager.getRecord(queued)?.promise;

    expect(notificationsFor(queued)).toHaveLength(1);
    expect(factory).toHaveBeenCalledOnce();
  });
});

describe("SubagentManager — subagent session state", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("sets record.subagentSession with session and outputFile after session creation", async () => {
    const session = createMockSession();
    const { factory } = createSessionFactory(session, "/tmp/session.jsonl");
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)?.promise;

    const record = getRecord(manager, id);
    expect(record.subagentSession).toBeDefined();
    expect(record.subagentSession?.session).toBe(session);
    expect(record.subagentSession?.outputFile).toBe("/tmp/session.jsonl");
  });

  it("record.subagentSession is undefined before the session is created", () => {
    ({ manager } = createManager({ createSubagentSession: createBlockingFactory() }));

    const id = spawnBg(manager);
    const record = getRecord(manager, id);
    expect(record.subagentSession).toBeUndefined();
    manager.abort(id);
  });
});

describe("SubagentManager — onSubagentCreated observer", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("fires onSubagentCreated when a background agent is spawned", () => {
    const onCreated = vi.fn();
    ({ manager } = createManager({ observer: { onSubagentCreated: onCreated } }));

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "test agent",
      isBackground: true,
    });

    expect(onCreated).toHaveBeenCalledOnce();
    expect(onCreated).toHaveBeenCalledWith(manager.getRecord(id));

    manager.abort(id);
  });

  it("does not fire onSubagentCreated for foreground agents", async () => {
    const onCreated = vi.fn();
    ({ manager } = createManager({ observer: { onSubagentCreated: onCreated } }));

    await manager.spawnAndWait(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "foreground agent",
    });

    expect(onCreated).not.toHaveBeenCalled();
  });

  it("fires onSubagentCreated before onSubagentStarted for background agents", async () => {
    const callOrder: string[] = [];
    ({ manager } = createManager({
      observer: {
        onSubagentCreated: () => {
          callOrder.push("created");
        },
        onSubagentStarted: () => {
          callOrder.push("started");
        },
      },
    }));

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "bg agent",
      isBackground: true,
    });
    await manager.getRecord(id)?.promise;

    expect(callOrder).toEqual(["created", "started"]);
  });
});

describe("SubagentManager — lifecycle observer forwarding", () => {
  let manager: SubagentManager;

  beforeEach(() => {
    const { factory } = createSessionFactory(createMockSession());
    ({ manager } = createManager({ createSubagentSession: factory }));
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it("forwards onSessionCreated from spawn options observer to Agent", async () => {
    const received: { agent: Subagent | undefined } = { agent: undefined };

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "test",
      isBackground: true,
      bypassQueue: true,
      observer: {
        onSessionCreated: (agent) => {
          received.agent = agent;
        },
      },
    });
    await manager.getRecord(id)?.promise;

    expect(received.agent).toBe(manager.getRecord(id));
    expect(received.agent?.id).toBe(id);
  });

  it("forwards onSessionCreated for foreground agents", async () => {
    const received: { agent: Subagent | undefined } = { agent: undefined };

    await manager.spawnAndWait(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "fg",
      observer: {
        onSessionCreated: (agent) => {
          received.agent = agent;
        },
      },
    });

    expect(received.agent).toBeDefined();
    expect(received.agent?.type).toBe("general-purpose");
  });
});

describe("SubagentManager — toolCallId notification wiring", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("wires toolCallId on spawn when provided", () => {
    ({ manager } = createManager());

    const id = spawnBgWithToolCall(manager, "tc-42", "test", "bg");
    const record = getRecord(manager, id);

    expect(record.toolCallId).toBe("tc-42");
    manager.abort(id);
  });

  it("toolCallId is undefined when absent", () => {
    ({ manager } = createManager());

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "bg",
      isBackground: true,
    });
    const record = getRecord(manager, id);

    expect(record.toolCallId).toBeUndefined();
    manager.abort(id);
  });
});

describe("SubagentManager — registerWorkspaceProvider", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  function makeProvider(): WorkspaceProvider {
    return { prepare: vi.fn(async () => undefined) };
  }

  it("returns a disposer and exposes the registered provider via getter", () => {
    ({ manager } = createManager());
    const provider = makeProvider();

    const dispose = manager.registerWorkspaceProvider(provider);

    expect(typeof dispose).toBe("function");
    expect(manager.workspaceProvider).toBe(provider);
  });

  it("throws when a provider is already registered", () => {
    ({ manager } = createManager());
    manager.registerWorkspaceProvider(makeProvider());

    expect(() => manager.registerWorkspaceProvider(makeProvider())).toThrow(/already registered/i);
  });

  it("disposer clears the slot, allowing re-registration", () => {
    ({ manager } = createManager());
    const first = makeProvider();
    const dispose = manager.registerWorkspaceProvider(first);

    dispose();

    expect(manager.workspaceProvider).toBeUndefined();
    const second = makeProvider();
    manager.registerWorkspaceProvider(second);
    expect(manager.workspaceProvider).toBe(second);
  });

  it("stale disposer does not evict a later provider", () => {
    ({ manager } = createManager());
    const first = makeProvider();
    const disposeFirst = manager.registerWorkspaceProvider(first);
    disposeFirst();
    const second = makeProvider();
    manager.registerWorkspaceProvider(second);

    // Calling the first disposer again must not clear the second provider.
    disposeFirst();

    expect(manager.workspaceProvider).toBe(second);
  });
});

describe("SubagentManager — foreground background handoff", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  /** A foreground child whose turn loop stays open until `finish` is called. */
  function arrangeGatedForeground(observer?: Partial<SubagentManagerObserver>) {
    const { factory, stub } = createSessionFactory();
    const { promise: gate, resolve: finish } = Promise.withResolvers<void>();
    // Like the real turn loop, an abort of the child's own signal ends the run.
    stub.runTurnLoop.mockImplementation(async (_task, opts) => {
      const aborted = new Promise<void>((resolve) =>
        opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      await Promise.race([gate, aborted]);
      return {
        responseText: opts.signal?.aborted ? "" : "handoff done",
        aborted: false,
        steered: false,
      };
    });
    ({ manager } = createManager({
      createSubagentSession: factory,
      ...(observer ? { observer } : {}),
    }));
    const parent = new AbortController();
    const record = manager.spawnForeground(STUB_SNAPSHOT, "general-purpose", "handoff", {
      description: "handoff",
      signal: parent.signal,
    });
    return { record, parent, finish, stub };
  }

  it("spawnForeground starts the child immediately and returns its live record", () => {
    const { record, finish } = arrangeGatedForeground();
    expect(record.status).toBe("running");
    expect(record.execution.isBackground).toBe(false);
    expect(record.promise).toBeDefined();
    finish();
  });

  it("follows the parent signal until it is moved to the background", async () => {
    const { record, parent } = arrangeGatedForeground();
    parent.abort();
    await record.promise;
    expect(record.status).toBe("stopped");
  });

  it("stops following the parent signal after the handoff", async () => {
    const { record, parent, finish } = arrangeGatedForeground();
    await vi.waitFor(() => expect(record.isSessionReady()).toBe(true));

    expect(record.moveToBackground()).toBe(true);
    parent.abort();
    expect(record.status).toBe("running");

    finish();
    await record.promise;
    expect(record.status).toBe("completed");
    expect(record.result).toBe("handoff done");
  });

  it("announces the handed-off child's completion like a background child", async () => {
    const completed: Subagent[] = [];
    const { record, finish } = arrangeGatedForeground({
      onSubagentCompleted: (agent) => completed.push(agent),
    });
    expect(record.moveToBackground()).toBe(true);
    finish();
    await record.promise;
    expect(completed).toEqual([record]);
  });

  it("joins the background tree and rejects a second or late handoff", async () => {
    const { record, finish } = arrangeGatedForeground();
    expect(record.moveToBackground()).toBe(true);
    expect(record.invocation?.runInBackground).toBe(true);
    expect(record.moveToBackground()).toBe(false);
    finish();
    await record.promise;
    expect(record.moveToBackground()).toBe(false);
  });

  it("stays abortable through abortAll after the handoff", async () => {
    const { record } = arrangeGatedForeground();
    await vi.waitFor(() => expect(record.isSessionReady()).toBe(true));
    record.moveToBackground();
    expect(manager.abortAll()).toBe(1);
    await record.promise;
    expect(record.status).toBe("stopped");
  });
});

describe("SubagentManager — nested background children", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  /**
   * A real SubagentSession over a mock AgentSession, so the child's run goes
   * through the production TurnRun segments. Every prompt answers `reply`; a
   * triggering delivery answers `${reply} after delivery`.
   */
  function createScriptedSession(reply: string) {
    const session = {
      ...createMockSession(),
      prompt: vi.fn(async (_text: string): Promise<void> => {
        answer(reply);
      }),
      sendCustomMessage: vi.fn(
        async (_message: TurnMessage, options?: { triggerTurn?: boolean }): Promise<void> => {
          if (options?.triggerTurn) answer(`${reply} after delivery`);
        },
      ),
      abort: vi.fn(async (): Promise<void> => {}),
    };
    function answer(text: string): void {
      session.messages.push({ role: "assistant", content: [{ type: "text", text }] });
    }
    const subagentSession = new SubagentSession(toAgentSession(session), {
      outputFile: undefined,
      sessionId: `${reply}-session`,
      sessionDir: "/sessions",
      agentName: reply,
      agentMaxTurns: undefined,
      agentGraceTurns: undefined,
      lifecycle: createChildLifecycleMock(),
    });
    return { session, subagentSession, answer };
  }

  type ScriptedSession = ReturnType<typeof createScriptedSession>;

  /** Hold a session's prompt open until released; an abort releases it like the real loop. */
  function holdPrompt(scripted: ScriptedSession, reply: string, { honourAbort = true } = {}) {
    const { promise, resolve } = Promise.withResolvers<void>();
    scripted.session.prompt.mockImplementation(async () => {
      await promise;
      scripted.answer(reply);
    });
    if (honourAbort) scripted.session.abort.mockImplementation(async () => resolve());
    return resolve;
  }

  /** A manager whose sessions are looked up by the spawned agent type. */
  function createNestedManager(
    sessions: Record<string, ScriptedSession>,
    options: { maxConcurrent?: number; observer?: Partial<SubagentManagerObserver> } = {},
  ) {
    const factory: SessionFactory = vi.fn(
      async (params: CreateSubagentSessionParams) =>
        expectDefined(sessions[params.type], `session for ${params.type}`).subagentSession,
    );
    ({ manager } = createManager({
      createSubagentSession: factory,
      getMaxConcurrent: () => options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      ...(options.observer ? { observer: options.observer } : {}),
    }));
  }

  function spawnNested(ownerId: string, type: string): string {
    return manager.spawn(STUB_SNAPSHOT, type, `${type} task`, {
      description: type,
      isBackground: true,
      lineage: { ownerId, depth: 2, remainingDepth: 0 },
    });
  }

  /**
   * Spawn a background "child" whose first prompt spawns the given background
   * grandchildren. Returns the child record and, once the prompt ran, their IDs.
   */
  function spawnChildWithGrandchildren(child: ScriptedSession, grandchildTypes: string[]) {
    const grandchildIds: string[] = [];
    let childId = "";
    child.session.prompt.mockImplementationOnce(async () => {
      for (const type of grandchildTypes) grandchildIds.push(spawnNested(childId, type));
      child.answer("child");
    });
    // spawnBg uses the general-purpose type, which keys the child's session.
    childId = spawnBg(manager, "child task", "child");
    return { record: getRecord(manager, childId), grandchildIds };
  }

  it("keeps the child running until its grandchild settles, then delivers the result", async () => {
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild findings");
    const releaseGrandchild = holdPrompt(grandchild, "grandchild findings");
    createNestedManager({ "general-purpose": child, grandchild });

    const { record, grandchildIds } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));
    expect(record.status).toBe("running");
    expect(child.session.sendCustomMessage).not.toHaveBeenCalled();

    releaseGrandchild();
    await record.promise;

    const grandchildId = expectDefined(grandchildIds[0], "grandchild id");
    expect(getRecord(manager, grandchildId).status).toBe("completed");
    expect(child.session.sendCustomMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customType: "subagent-notification",
        content: expect.stringContaining(`<task-id>${grandchildId}</task-id>`),
      }),
      { triggerTurn: true },
    );
    expect(firstCall(child.session.sendCustomMessage.mock.calls)[0].content).toContain(
      "grandchild findings",
    );
    expect(record.status).toBe("completed");
    expect(record.result).toBe("child after delivery");
    expect(record.waitingOn).toBe(0);
  });

  it("reports when a child starts and stops waiting on its grandchild", async () => {
    const changes: Array<[string, number]> = [];
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild");
    const releaseGrandchild = holdPrompt(grandchild, "grandchild");
    createNestedManager(
      { "general-purpose": child, grandchild },
      { observer: { onSubagentChanged: (r) => changes.push([r.id, r.waitingOn]) } },
    );

    const { record } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));
    expect(changes).toEqual([[record.id, 1]]);

    releaseGrandchild();
    await record.promise;
    // The grandchild is a background run, so its own completion is not a change event.
    expect(changes).toEqual([
      [record.id, 1],
      [record.id, 0],
    ]);
  });

  it("releases a waiting child's slot at maxConcurrent 1 and gives it back ahead of queued work", async () => {
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild");
    const other = createScriptedSession("other");
    const releaseGrandchild = holdPrompt(grandchild, "grandchild");
    const { promise: deliveryGate, resolve: releaseDelivery } = Promise.withResolvers<void>();
    child.session.sendCustomMessage.mockImplementation(async (_message, options) => {
      if (!options?.triggerTurn) return;
      await deliveryGate;
      child.answer("child after delivery");
    });
    createNestedManager({ "general-purpose": child, grandchild, other }, { maxConcurrent: 1 });

    const { record, grandchildIds } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));
    const grandchildRecord = getRecord(manager, expectDefined(grandchildIds[0], "grandchild id"));
    // The child no longer holds the only slot, so its grandchild runs.
    await vi.waitFor(() => expect(grandchild.session.prompt).toHaveBeenCalled());
    expect(grandchildRecord.status).toBe("running");

    const otherId = manager.spawn(STUB_SNAPSHOT, "other", "other task", {
      description: "other",
      isBackground: true,
    });
    expect(getRecord(manager, otherId).status).toBe("queued");

    releaseGrandchild();
    await grandchildRecord.promise;
    // The freed slot goes back to the child, not to the queued sibling.
    await vi.waitFor(() => expect(child.session.sendCustomMessage).toHaveBeenCalled());
    expect(getRecord(manager, otherId).status).toBe("queued");

    releaseDelivery();
    await record.promise;
    expect(record.result).toBe("child after delivery");
    await getRecord(manager, otherId).promise;
    expect(getRecord(manager, otherId).status).toBe("completed");
  });

  it("stopping a waiting child stops its grandchild and ends the child as stopped", async () => {
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild");
    holdPrompt(grandchild, "grandchild");
    createNestedManager({ "general-purpose": child, grandchild });

    const { record, grandchildIds } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));
    const grandchildRecord = getRecord(manager, expectDefined(grandchildIds[0], "grandchild id"));
    await vi.waitFor(() => expect(grandchild.session.prompt).toHaveBeenCalled());

    expect(manager.abort(record.id)).toBe(true);
    expect(grandchildRecord.status).toBe("stopped");
    await Promise.all([record.promise, grandchildRecord.promise]);

    expect(record.status).toBe("stopped");
    expect(grandchildRecord.status).toBe("stopped");
    expect(child.session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("a stopped child unwinds without waiting for a slot its grandchild still holds", async () => {
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild");
    const releaseGrandchild = holdPrompt(grandchild, "grandchild", { honourAbort: false });
    const after = createScriptedSession("after");
    holdPrompt(after, "after");
    createNestedManager(
      {
        "general-purpose": child,
        grandchild,
        next: createScriptedSession("next"),
        after,
        last: createScriptedSession("last"),
      },
      { maxConcurrent: 1 },
    );

    const { record, grandchildIds } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));
    const grandchildRecord = getRecord(manager, expectDefined(grandchildIds[0], "grandchild id"));
    await vi.waitFor(() => expect(grandchild.session.prompt).toHaveBeenCalled());

    let childSettled = false;
    void record.promise?.then(() => {
      childSettled = true;
    });
    manager.abort(record.id);
    await vi.waitFor(() => expect(childSettled).toBe(true));
    expect(record.status).toBe("stopped");

    // The grandchild's run still holds the only slot.
    const nextId = manager.spawn(STUB_SNAPSHOT, "next", "next task", {
      description: "next",
      isBackground: true,
    });
    expect(getRecord(manager, nextId).status).toBe("queued");

    releaseGrandchild();
    await grandchildRecord.promise;
    await vi.waitFor(() => expect(getRecord(manager, nextId).status).toBe("completed"));
    // The suspended child's settlement freed no extra slot: one runs, the next queues.
    const spawnTopLevel = (type: string) =>
      getRecord(
        manager,
        manager.spawn(STUB_SNAPSHOT, type, `${type} task`, {
          description: type,
          isBackground: true,
        }),
      );
    expect(spawnTopLevel("after").status).toBe("running");
    expect(spawnTopLevel("last").status).toBe("queued");
  });

  it("a child whose run fails stops the grandchild it left running", async () => {
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild");
    holdPrompt(grandchild, "grandchild");
    createNestedManager({ "general-purpose": child, grandchild });

    let childId = "";
    let grandchildId = "";
    child.session.prompt.mockImplementationOnce(async () => {
      grandchildId = spawnNested(childId, "grandchild");
      throw new Error("provider down");
    });
    childId = spawnBg(manager, "child task", "child");
    const record = getRecord(manager, childId);
    await record.promise;

    expect(record.status).toBe("error");
    const grandchildRecord = getRecord(manager, grandchildId);
    expect(grandchildRecord.status).toBe("stopped");
    await grandchildRecord.promise;
    expect(grandchildRecord.status).toBe("stopped");

    // The grandchild stopped because the run ended; a later resume must not
    // replay its completion as a notification.
    await manager.resume(childId, "try again");
    expect(record.status).toBe("completed");
    expect(child.session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("abortAll stops agents at every depth, including a queued grandchild", async () => {
    const child = createScriptedSession("child");
    const first = createScriptedSession("first");
    const second = createScriptedSession("second");
    holdPrompt(first, "first");
    createNestedManager({ "general-purpose": child, first, second }, { maxConcurrent: 1 });

    const { record, grandchildIds } = spawnChildWithGrandchildren(child, ["first", "second"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(2));
    const [firstRecord, secondRecord] = grandchildIds.map((id) => getRecord(manager, id));
    if (!firstRecord || !secondRecord) throw new Error("grandchildren should be spawned");
    await vi.waitFor(() => expect(first.session.prompt).toHaveBeenCalled());
    expect(secondRecord.status).toBe("queued");

    expect(manager.abortAll()).toBe(3);
    await Promise.all([record.promise, firstRecord.promise, secondRecord.promise]);

    expect([record.status, firstRecord.status, secondRecord.status]).toEqual([
      "stopped",
      "stopped",
      "stopped",
    ]);
    expect(second.session.prompt).not.toHaveBeenCalled();
    expect(manager.hasRunning()).toBe(false);
  });

  it("delivers only unconsumed grandchild results, together in one segment", async () => {
    const child = createScriptedSession("child");
    const sessions = {
      "general-purpose": child,
      consumed: createScriptedSession("consumed"),
      second: createScriptedSession("second"),
      third: createScriptedSession("third"),
    };
    createNestedManager(sessions);

    let childId = "";
    const grandchildIds: string[] = [];
    // The child collects one result itself before its turn ends, as
    // get_subagent_result would; the other two complete meanwhile.
    child.session.prompt.mockImplementationOnce(async () => {
      for (const type of ["consumed", "second", "third"]) {
        grandchildIds.push(spawnNested(childId, type));
      }
      const records = grandchildIds.map((id) => getRecord(manager, id));
      await Promise.all(records.map((r) => r.promise));
      records[0]?.markConsumed();
      child.answer("child");
    });
    childId = spawnBg(manager, "child task", "child");
    const record = getRecord(manager, childId);
    await record.promise;

    const [, secondId, thirdId] = grandchildIds;
    const calls = child.session.sendCustomMessage.mock.calls;
    expect(calls.map(([message, options]) => [message.content, options])).toEqual([
      [expect.stringContaining(`<task-id>${secondId}</task-id>`), { triggerTurn: false }],
      [expect.stringContaining(`<task-id>${thirdId}</task-id>`), { triggerTurn: true }],
    ]);
    expect(record.result).toBe("child after delivery");
  });

  it("does not deliver a grandchild result the child already collected", async () => {
    const child = createScriptedSession("child");
    createNestedManager({ "general-purpose": child, grandchild: createScriptedSession("g") });

    let childId = "";
    child.session.prompt.mockImplementationOnce(async () => {
      const grandchild = getRecord(manager, spawnNested(childId, "grandchild"));
      await grandchild.promise;
      grandchild.markConsumed();
      child.answer("child collected");
    });
    childId = spawnBg(manager, "child task", "child");
    const record = getRecord(manager, childId);
    await record.promise;

    expect(child.session.sendCustomMessage).not.toHaveBeenCalled();
    expect(record.result).toBe("child collected");
  });

  it("turns a steer sent while the child waits into a new prompt segment", async () => {
    const child = createScriptedSession("child");
    const grandchild = createScriptedSession("grandchild");
    const releaseGrandchild = holdPrompt(grandchild, "grandchild");
    createNestedManager({ "general-purpose": child, grandchild });

    const { record } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));

    await expect(record.steer("also check the tests")).resolves.toEqual({ kind: "delivered" });
    await vi.waitFor(() => expect(child.session.prompt).toHaveBeenCalledTimes(2));
    expect(child.session.prompt).toHaveBeenLastCalledWith("also check the tests", {
      expandPromptTemplates: false,
    });
    expect(child.session.steer).not.toHaveBeenCalled();
    // Still waiting on the grandchild after the steered segment.
    await vi.waitFor(() => expect(record.waitingOn).toBe(1));
    expect(record.status).toBe("running");

    releaseGrandchild();
    await record.promise;
    expect(child.session.sendCustomMessage).toHaveBeenCalledOnce();
    expect(record.result).toBe("child after delivery");
  });

  it("reports a grandchild's completion to its owner, not to the top-level session", async () => {
    const sendMessage = vi.fn();
    const emit = vi.fn<(channel: string, data: unknown) => void>();
    const appendEntry = vi.fn<(customType: string, data: unknown) => void>();
    const events = new SubagentEventsObserver({
      emit,
      appendEntry,
      notifications: new NotificationManager(sendMessage),
    });
    const child = createScriptedSession("child");
    createNestedManager(
      { "general-purpose": child, grandchild: createScriptedSession("grandchild") },
      {
        observer: {
          onSubagentCreated: (r) => events.onSubagentCreated(r),
          onSubagentCompleted: (r) => events.onSubagentCompleted(r),
        },
      },
    );

    const { record, grandchildIds } = spawnChildWithGrandchildren(child, ["grandchild"]);
    await record.promise;
    const grandchildId = expectDefined(grandchildIds[0], "grandchild id");

    expect(emit).toHaveBeenCalledWith(
      "subagents:completed",
      expect.objectContaining({ id: grandchildId, parentAgentId: record.id, depth: 2 }),
    );
    expect(appendEntry).toHaveBeenCalledWith(
      "subagents:record",
      expect.objectContaining({ id: grandchildId, parentAgentId: record.id, depth: 2 }),
    );
    expect(child.session.sendCustomMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(firstCall(sendMessage.mock.calls)[0]).toMatchObject({
      content: expect.stringContaining(`<task-id>${record.id}</task-id>`),
    });
  });
});
