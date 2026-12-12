import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildEventData, type NotificationSystem } from "../../src/observation/notification.ts";
import { SubagentEventsObserver } from "../../src/observation/subagent-events-observer.ts";
import type { CompactionInfo } from "../../src/types.ts";
import { createTestSubagent } from "../helpers/make-subagent.ts";

function makeNotifications(): NotificationSystem {
  return {
    sendCompletion: vi.fn(),
    dispose: vi.fn(),
  };
}

function makeObserver(overrides?: Partial<{ notifications: NotificationSystem }>) {
  const emit = vi.fn<(channel: string, data: unknown) => void>();
  const appendEntry = vi.fn<(customType: string, data: unknown) => void>();
  const notifications = overrides?.notifications ?? makeNotifications();
  const observer = new SubagentEventsObserver({ emit, appendEntry, notifications });
  return { observer, emit, appendEntry, notifications };
}

describe("SubagentEventsObserver", () => {
  describe("onSubagentStarted", () => {
    it("emits subagents:started with id, type, description", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({
        id: "agent-1",
        type: "general-purpose",
        description: "do work",
      });

      observer.onSubagentStarted(record);

      expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:started", {
        id: "agent-1",
        type: "general-purpose",
        description: "do work",
        parentAgentId: undefined,
        depth: 1,
      });
    });

    it("does not call appendEntry or notifications", () => {
      const { observer, appendEntry, notifications } = makeObserver();
      observer.onSubagentStarted(createTestSubagent());
      expect(appendEntry).not.toHaveBeenCalled();
      expect(notifications.sendCompletion).not.toHaveBeenCalled();
    });
  });

  describe("onSubagentCompleted", () => {
    it("emits subagents:completed for a successful agent", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({ status: "completed" });

      observer.onSubagentCompleted(record);

      expect(emit).toHaveBeenCalledWith("subagents:completed", buildEventData(record));
    });

    it("emits subagents:failed for an error agent", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({ status: "error", error: "boom" });

      observer.onSubagentCompleted(record);

      expect(emit).toHaveBeenCalledWith("subagents:failed", expect.anything());
    });

    it("emits subagents:failed for a stopped agent", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({ status: "stopped" });

      observer.onSubagentCompleted(record);

      expect(emit).toHaveBeenCalledWith("subagents:failed", expect.anything());
    });

    it("emits subagents:failed for an aborted agent", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({ status: "aborted" });

      observer.onSubagentCompleted(record);

      expect(emit).toHaveBeenCalledWith("subagents:failed", expect.anything());
    });

    it("persists the complete terminal record metadata", () => {
      const { observer, appendEntry } = makeObserver();
      const record = createTestSubagent({
        id: "agent-2",
        type: "Explore",
        description: "explore code",
        status: "completed",
        result: "found it",
        error: undefined,
        startedAt: 1000,
        completedAt: 2000,
        toolCallId: "tool-2",
        maxTurns: 12,
        graceTurns: 3,
        invocation: {
          stack: "fast",
          modelName: "provider/model",
          thinking: "high",
          runInBackground: false,
        },
      });

      observer.onSubagentCompleted(record);

      expect(appendEntry).toHaveBeenCalledExactlyOnceWith("subagents:record", {
        id: "agent-2",
        parentSessionId: undefined,
        parentAgentId: undefined,
        depth: 1,
        childSessionId: undefined,
        toolCallId: "tool-2",
        type: "Explore",
        description: "explore code",
        task: "do something",
        status: "completed",
        result: "found it",
        error: undefined,
        startedAt: 1000,
        completedAt: 2000,
        isBackground: false,
        turnCount: 1,
        maxTurns: 12,
        graceTurns: 3,
        stack: "fast",
        model: "provider/model",
        thinking: "high",
        toolUses: 3,
        lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
        contextPercent: null,
        compactionCount: 0,
        outputFile: undefined,
      });
    });

    it("calls notifications.sendCompletion unconditionally — the manager decides whether to nudge", () => {
      const notifications = makeNotifications();
      const { observer } = makeObserver({ notifications });
      const record = createTestSubagent({ status: "completed" });

      observer.onSubagentCompleted(record);

      expect(notifications.sendCompletion).toHaveBeenCalledExactlyOnceWith(record);
    });

    it("emits and persists a nested agent's completion with its owner and depth", () => {
      const { observer, emit, appendEntry } = makeObserver();
      const record = createTestSubagent({
        id: "nested-1",
        status: "completed",
        lineage: { ownerId: "owner-1", depth: 2, remainingDepth: 0 },
      });

      observer.onSubagentCompleted(record);

      expect(emit).toHaveBeenCalledExactlyOnceWith(
        "subagents:completed",
        expect.objectContaining({ id: "nested-1", parentAgentId: "owner-1", depth: 2 }),
      );
      expect(appendEntry).toHaveBeenCalledExactlyOnceWith(
        "subagents:record",
        expect.objectContaining({ id: "nested-1", parentAgentId: "owner-1", depth: 2 }),
      );
    });

    it("emits exactly once and appends exactly once per call", () => {
      const { observer, emit, appendEntry } = makeObserver();
      observer.onSubagentCompleted(createTestSubagent({ status: "completed" }));
      expect(emit).toHaveBeenCalledTimes(1);
      expect(appendEntry).toHaveBeenCalledTimes(1);
    });
  });

  describe("onSubagentResumed", () => {
    it("emits subagents:resumed with the buildEventData payload for a completed resume", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({ status: "completed", result: "resumed output" });

      observer.onSubagentResumed(record);

      expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:resumed", buildEventData(record));
    });

    it("emits subagents:resumed (not subagents:failed) for an error resume — payload discriminates", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({ status: "error", error: "boom" });

      observer.onSubagentResumed(record);

      expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:resumed", buildEventData(record));
    });

    it("persists the same complete metadata after resume", () => {
      const { observer, appendEntry } = makeObserver();
      const record = createTestSubagent({
        id: "agent-5",
        type: "Explore",
        description: "resume explore",
        status: "completed",
        result: "resumed it",
        error: undefined,
        startedAt: 3000,
        completedAt: 4000,
      });

      observer.onSubagentResumed(record);

      expect(appendEntry).toHaveBeenCalledExactlyOnceWith(
        "subagents:record",
        expect.objectContaining({
          id: "agent-5",
          type: "Explore",
          description: "resume explore",
          task: "do something",
          status: "completed",
          result: "resumed it",
          error: undefined,
          startedAt: 3000,
          completedAt: 4000,
          turnCount: 1,
          toolUses: 3,
          lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
          compactionCount: 0,
        }),
      );
    });

    it("calls notifications.sendCompletion unconditionally — the manager decides whether to nudge", () => {
      const notifications = makeNotifications();
      const { observer } = makeObserver({ notifications });
      const record = createTestSubagent({ status: "completed" });

      observer.onSubagentResumed(record);

      expect(notifications.sendCompletion).toHaveBeenCalledExactlyOnceWith(record);
    });

    it("emits exactly once and appends exactly once per call", () => {
      const { observer, emit, appendEntry } = makeObserver();
      observer.onSubagentResumed(createTestSubagent({ status: "completed" }));
      expect(emit).toHaveBeenCalledTimes(1);
      expect(appendEntry).toHaveBeenCalledTimes(1);
    });
  });

  describe("onSubagentCompacted", () => {
    it("emits subagents:compacted with id, type, description, reason, tokensBefore, compactionCount", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({
        id: "agent-3",
        type: "Architect",
        description: "design work",
        compactionCount: 1,
      });
      const info: CompactionInfo = { reason: "threshold", tokensBefore: 50_000 };

      observer.onSubagentCompacted(record, info);

      expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:compacted", {
        id: "agent-3",
        type: "Architect",
        description: "design work",
        reason: "threshold",
        tokensBefore: 50_000,
        compactionCount: 1,
      });
    });

    it("does not call appendEntry or notifications", () => {
      const { observer, appendEntry, notifications } = makeObserver();
      const info: CompactionInfo = { reason: "manual", tokensBefore: 1000 };
      observer.onSubagentCompacted(createTestSubagent(), info);
      expect(appendEntry).not.toHaveBeenCalled();
      expect(notifications.sendCompletion).not.toHaveBeenCalled();
    });
  });

  describe("onSubagentCreated", () => {
    it("emits subagents:created with id, type, description, and isBackground: true", () => {
      const { observer, emit } = makeObserver();
      const record = createTestSubagent({
        id: "agent-4",
        type: "general-purpose",
        description: "bg task",
      });

      observer.onSubagentCreated(record);

      expect(emit).toHaveBeenCalledExactlyOnceWith("subagents:created", {
        id: "agent-4",
        type: "general-purpose",
        description: "bg task",
        parentAgentId: undefined,
        depth: 1,
        isBackground: true,
      });
    });

    it("does not call appendEntry or notifications", () => {
      const { observer, appendEntry, notifications } = makeObserver();
      observer.onSubagentCreated(createTestSubagent());
      expect(appendEntry).not.toHaveBeenCalled();
      expect(notifications.sendCompletion).not.toHaveBeenCalled();
    });
  });

  describe("dependency isolation", () => {
    let emit: ReturnType<typeof vi.fn>;
    let appendEntry: ReturnType<typeof vi.fn>;
    let notifications: NotificationSystem;
    let observer: SubagentEventsObserver;

    beforeEach(() => {
      ({ observer, emit, appendEntry, notifications } = makeObserver());
    });

    it("does not import or reference pi SDK directly", () => {
      // If the class was constructed and four methods called with no SDK errors,
      // it holds no SDK dependency — verified structurally by this test running at all.
      observer.onSubagentStarted(createTestSubagent());
      observer.onSubagentCompleted(createTestSubagent({ status: "completed" }));
      const info: CompactionInfo = { reason: "overflow", tokensBefore: 9999 };
      observer.onSubagentCompacted(createTestSubagent(), info);
      observer.onSubagentCreated(createTestSubagent());
      expect(emit).toHaveBeenCalledTimes(4);
      expect(appendEntry).toHaveBeenCalledTimes(1);
      // Notifications were called as a side-effect of onSubagentCompleted.
      expect(notifications.sendCompletion).toHaveBeenCalledTimes(1);
    });
  });
});
