import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTypeRegistry } from "../../src/config/agent-types.ts";
import { childScope, topLevelScope } from "../../src/delegation/scope.ts";
import {
  GetResultTool,
  type GetResultToolContext,
  type GetResultToolManager,
  NESTED_WAIT_YIELDED_NOTE,
  WAIT_YIELDED_NOTE,
} from "../../src/tools/get-result-tool.ts";
import { PENDING_MESSAGE_POLL_MS } from "../../src/tools/yield-to-user.ts";
import type { Subagent } from "../../src/types.ts";
import { createTestSubagent, makeStubRuntime } from "../helpers/make-subagent.ts";
import {
  createMockSession,
  createSubagentSessionStub,
  toSubagentSession,
} from "../helpers/mock-session.ts";
import { STUB_CTX } from "../helpers/stub-ctx.ts";

const testRegistry = new AgentTypeRegistry(() => new Map());

function makeManager(records: Map<string, Subagent> = new Map()): GetResultToolManager {
  return { getRecord: (id: string) => records.get(id) };
}

async function execute(
  manager: GetResultToolManager,
  params: { agent_id: string; wait?: boolean; verbose?: boolean },
  signal: AbortSignal = new AbortController().signal,
  ctx: GetResultToolContext = STUB_CTX,
) {
  const tool = new GetResultTool(manager, testRegistry);
  return tool.execute("tc-1", params, signal, undefined, ctx);
}

/** A running record whose child never settles, so only an interrupt or yield ends a wait. */
function neverSettlingRecord(): Subagent {
  const sessionStub = createSubagentSessionStub();
  sessionStub.runTurnLoop.mockReturnValue(new Promise<never>(() => {}));
  const record = createTestSubagent({
    status: "running",
    completedAt: undefined,
    runtime: makeStubRuntime({
      createSubagentSession: async () => toSubagentSession(sessionStub),
    }),
  });
  record.start();
  return record;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("GetResultTool", () => {
  it("returns a strict result-query schema", () => {
    const parameters = new GetResultTool(makeManager(), testRegistry).toToolDefinition().parameters;
    expect(parameters.additionalProperties).toBe(false);
    expect(Object.keys(parameters.properties).sort()).toEqual(["agent_id", "verbose", "wait"]);
  });

  it("includes promptSnippet", () => {
    const tool = new GetResultTool(makeManager(), testRegistry);
    expect(tool.toToolDefinition().promptSnippet).toBe(
      "Check status and retrieve results from a background agent.",
    );
  });

  it("returns not-found message for unknown agent ID", async () => {
    const result = await execute(makeManager(), { agent_id: "unknown" });
    expect(result.content[0]?.text).toContain("Agent not found");
  });

  it("returns status and result for completed agent", async () => {
    const records = new Map([["agent-1", createTestSubagent()]]);
    const result = await execute(makeManager(records), { agent_id: "agent-1" });
    const text = result.content[0]?.text;
    expect(text).toContain("Agent: agent-1");
    expect(text).toContain("completed");
    expect(text).toContain("All done.");
  });

  it("shows running message for in-progress agent", async () => {
    const records = new Map([
      ["agent-1", createTestSubagent({ status: "running", completedAt: undefined })],
    ]);
    const result = await execute(makeManager(records), { agent_id: "agent-1" });
    expect(result.content[0]?.text).toContain("still running");
  });

  it("shows error for failed agent", async () => {
    const records = new Map([
      ["agent-1", createTestSubagent({ status: "error", error: "timeout" })],
    ]);
    const result = await execute(makeManager(records), { agent_id: "agent-1" });
    expect(result.content[0]?.text).toContain("Error: timeout");
  });

  it("marks the record consumed for a completed agent (pull-delivery edge)", async () => {
    const record = createTestSubagent({ toolCallId: "tc-1" });
    const records = new Map([["agent-1", record]]);
    await execute(makeManager(records), { agent_id: "agent-1" });
    expect(record.consumed).toBe(true);
  });

  it("marks consumed even for a completed agent without a toolCallId", async () => {
    const record = createTestSubagent();
    const records = new Map([["agent-1", record]]);
    await execute(makeManager(records), { agent_id: "agent-1" });
    expect(record.consumed).toBe(true);
  });

  it("does not mark a running agent consumed", async () => {
    const record = createTestSubagent({ status: "running", completedAt: undefined });
    const records = new Map([["agent-1", record]]);
    await execute(makeManager(records), { agent_id: "agent-1" });
    expect(record.consumed).toBe(false);
  });

  it("waits for promise when wait=true and agent is running", async () => {
    const sessionStub = createSubagentSessionStub();
    sessionStub.runTurnLoop.mockResolvedValue({
      responseText: "Finished after wait.",
      aborted: false,
      steered: false,
    });
    const record = createTestSubagent({
      status: "running",
      completedAt: undefined,
      runtime: makeStubRuntime({
        createSubagentSession: async () => toSubagentSession(sessionStub),
      }),
    });
    record.start();
    const records = new Map([["agent-1", record]]);
    const result = await execute(makeManager(records), { agent_id: "agent-1", wait: true });
    // After waiting, the record is completed and result is shown
    expect(result.content[0]?.text).toContain("Finished after wait.");
    expect(record.consumed).toBe(true);
  });

  it("waits for a queued agent when wait=true", async () => {
    const sessionStub = createSubagentSessionStub();
    sessionStub.runTurnLoop.mockResolvedValue({
      responseText: "Finished after the queue.",
      aborted: false,
      steered: false,
    });
    const record = createTestSubagent({
      status: "queued",
      completedAt: undefined,
      runtime: makeStubRuntime({
        createSubagentSession: async () => toSubagentSession(sessionStub),
      }),
    });
    // The limiter admits the agent only after the parent has begun waiting.
    const { promise: slot, resolve: openSlot } = Promise.withResolvers<undefined>();
    const queuedRun = (async () => {
      await slot;
      await record.run();
    })();
    record.setQueuedPromise(queuedRun);
    const records = new Map([["agent-1", record]]);

    const resultPromise = execute(makeManager(records), { agent_id: "agent-1", wait: true });
    openSlot(undefined);

    const result = await resultPromise;
    expect(result.content[0]?.text).toContain("Finished after the queue.");
    expect(record.consumed).toBe(true);
  });

  it("reports the current state when the parent turn is interrupted mid-wait", async () => {
    const sessionStub = createSubagentSessionStub();
    // A run that never settles — only the interrupt can end this wait.
    sessionStub.runTurnLoop.mockReturnValue(new Promise<never>(() => {}));
    const record = createTestSubagent({
      status: "running",
      completedAt: undefined,
      runtime: makeStubRuntime({
        createSubagentSession: async () => toSubagentSession(sessionStub),
      }),
    });
    record.start();
    const controller = new AbortController();
    const records = new Map([["agent-1", record]]);

    const resultPromise = execute(
      makeManager(records),
      { agent_id: "agent-1", wait: true },
      controller.signal,
    );
    controller.abort();

    const result = await resultPromise;
    expect(result.content[0]?.text).toContain("Status: running");
    // The parent never collected an outcome, so the completion nudge still owes it one.
    expect(record.consumed).toBe(false);
  });

  it("includes conversation when verbose=true", async () => {
    const record = createTestSubagent();
    const stub = createSubagentSessionStub();
    stub.getConversation.mockReturnValue("[User]: hello");
    record.subagentSession = toSubagentSession(stub);
    const records = new Map([["agent-1", record]]);
    const result = await execute(makeManager(records), { agent_id: "agent-1", verbose: true });
    expect(result.content[0]?.text).toContain("--- Agent Conversation ---");
    expect(result.content[0]?.text).toContain("[User]: hello");
  });

  it("points to the transcript when verbose is requested but the session was released", async () => {
    const record = createTestSubagent();
    record.subagentSession = toSubagentSession(
      createSubagentSessionStub(createMockSession(), "/tasks/agent.jsonl"),
    );
    await record.releaseSession();
    const records = new Map([["agent-1", record]]);
    const result = await execute(makeManager(records), { agent_id: "agent-1", verbose: true });
    expect(result.content[0]?.text).toContain("Full transcript available at: /tasks/agent.jsonl");
    expect(result.content[0]?.text).not.toContain("--- Agent Conversation ---");
  });

  it("stops waiting when the user queues a message, leaving the agent running", async () => {
    vi.useFakeTimers();
    const record = neverSettlingRecord();
    const records = new Map([["agent-1", record]]);
    let pending = false;
    const ctx: GetResultToolContext = { hasPendingMessages: () => pending };

    let settled = false;
    const resultPromise = execute(
      makeManager(records),
      { agent_id: "agent-1", wait: true },
      new AbortController().signal,
      ctx,
    ).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(PENDING_MESSAGE_POLL_MS * 4);
    expect(settled).toBe(false);

    pending = true;
    await vi.advanceTimersByTimeAsync(PENDING_MESSAGE_POLL_MS);
    const result = await resultPromise;

    const text = result.content[0]?.text ?? "";
    expect(text.startsWith(WAIT_YIELDED_NOTE)).toBe(true);
    expect(text).toContain("Status: running");
    expect(record.isActive()).toBe(true);
    expect(record.consumed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns immediately when a user message is already queued", async () => {
    const record = neverSettlingRecord();
    const records = new Map([["agent-1", record]]);
    const result = await execute(
      makeManager(records),
      { agent_id: "agent-1", wait: true },
      new AbortController().signal,
      { hasPendingMessages: () => true },
    );
    expect(result.content[0]?.text).toContain(WAIT_YIELDED_NOTE);
    expect(record.consumed).toBe(false);
  });

  it("tells a delegating child its own steer interrupted the wait, not a user", async () => {
    const record = neverSettlingRecord();
    const owned = Object.assign(record, {
      lineage: { ownerId: "lead-1", depth: 2, remainingDepth: 0 },
    });
    const tool = new GetResultTool(
      makeManager(new Map([["agent-1", owned]])),
      testRegistry,
      childScope({ ownerId: "lead-1", lineageFor: () => "unused", whileBlocked: (wait) => wait() }),
    );
    const result = await tool.execute(
      "tc-1",
      { agent_id: "agent-1", wait: true },
      new AbortController().signal,
      undefined,
      { hasPendingMessages: () => true },
    );
    const text = result.content[0]?.text ?? "";
    expect(text.startsWith(NESTED_WAIT_YIELDED_NOTE)).toBe(true);
    expect(text).not.toContain("the user");
  });

  it("treats a stale context as having no pending messages", async () => {
    const record = neverSettlingRecord();
    const controller = new AbortController();
    const records = new Map([["agent-1", record]]);
    const resultPromise = execute(
      makeManager(records),
      { agent_id: "agent-1", wait: true },
      controller.signal,
      {
        hasPendingMessages: () => {
          throw new Error("stale extension context");
        },
      },
    );
    controller.abort();
    const result = await resultPromise;
    expect(result.content[0]?.text).not.toContain(WAIT_YIELDED_NOTE);
    expect(result.content[0]?.text).toContain("Status: running");
  });

  it("does not add the yield note when the parent interrupt ends the wait", async () => {
    const record = neverSettlingRecord();
    const controller = new AbortController();
    const records = new Map([["agent-1", record]]);
    const resultPromise = execute(
      makeManager(records),
      { agent_id: "agent-1", wait: true },
      controller.signal,
      { hasPendingMessages: () => false },
    );
    controller.abort();
    const result = await resultPromise;
    expect(result.content[0]?.text).not.toContain(WAIT_YIELDED_NOTE);
  });
});

describe("GetResultTool — delegation scope", () => {
  function nestedRecord(): Subagent {
    return createTestSubagent({
      id: "grandchild",
      lineage: { ownerId: "lead-1", depth: 2, remainingDepth: 0 },
      result: "nested findings",
    });
  }

  it("lets the top-level session inspect a nested result without collecting it", async () => {
    const record = nestedRecord();
    const tool = new GetResultTool(
      makeManager(new Map([["grandchild", record]])),
      testRegistry,
      topLevelScope({}),
    );

    const result = await tool.execute(
      "tc-1",
      { agent_id: "grandchild" },
      new AbortController().signal,
      undefined,
      STUB_CTX,
    );

    expect(result.content[0]?.text).toContain("nested findings");
    expect(record.consumed).toBe(false);
  });

  it("collects the result for the agent that spawned it", async () => {
    const record = nestedRecord();
    const tool = new GetResultTool(
      makeManager(new Map([["grandchild", record]])),
      testRegistry,
      childScope({ ownerId: "lead-1", lineageFor: () => "unused", whileBlocked: (wait) => wait() }),
    );

    await tool.execute(
      "tc-1",
      { agent_id: "grandchild" },
      new AbortController().signal,
      undefined,
      STUB_CTX,
    );

    expect(record.consumed).toBe(true);
  });

  it("waits with the owner's concurrency slot released", async () => {
    const record = nestedRecord();
    let blocked = 0;
    const whileBlocked = <T>(wait: () => Promise<T>) => {
      blocked++;
      return wait();
    };
    const tool = new GetResultTool(
      makeManager(new Map([["grandchild", record]])),
      testRegistry,
      childScope({ ownerId: "lead-1", lineageFor: () => "unused", whileBlocked }),
    );

    await tool.execute(
      "tc-1",
      { agent_id: "grandchild", wait: true },
      new AbortController().signal,
      undefined,
      STUB_CTX,
    );

    expect(blocked).toBe(1);
  });
});
