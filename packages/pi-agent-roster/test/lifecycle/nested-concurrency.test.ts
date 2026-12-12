import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTypeRegistry } from "../../src/config/agent-types.ts";
import { createChildDelegationTools } from "../../src/delegation/child-tools.ts";
import { ConcurrencyLimiter } from "../../src/lifecycle/concurrency-limiter.ts";
import { SubagentManager } from "../../src/lifecycle/subagent-manager.ts";
import { SubagentSession, type TurnMessage } from "../../src/lifecycle/subagent-session.ts";
import { AgentStackOverrides } from "../../src/stacks/stack-resolver.ts";
import type { AgentConfig, Subagent } from "../../src/types.ts";
import { createMockSession, toAgentSession } from "../helpers/mock-session.ts";
import { STUB_SNAPSHOT } from "../helpers/stub-ctx.ts";
import { createChildLifecycleMock } from "../helpers/subagent-session-io.ts";

/**
 * A real SubagentSession over a mock AgentSession: every prompt answers
 * `reply`, a triggering delivery answers `${reply} after delivery`, and the
 * delegation tools the manager injects are kept for the prompt to call.
 */
function scripted(reply: string) {
  const session = {
    ...createMockSession(),
    prompt: vi.fn(async (_text: string, _options?: { expandPromptTemplates?: boolean }) => {
      answer(reply);
    }),
    sendCustomMessage: vi.fn(async (_message: TurnMessage, options?: { triggerTurn?: boolean }) => {
      if (options?.triggerTurn) answer(`${reply} after delivery`);
    }),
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
  return { session, subagentSession, answer, tools: undefined as ToolDefinition[] | undefined };
}

type Scripted = ReturnType<typeof scripted>;

/** Hold every prompt open until released; with `honourAbort`, an abort releases it too. */
function hold(target: Scripted, reply: string, { honourAbort = true } = {}): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  target.session.prompt.mockImplementation(async () => {
    await promise;
    target.answer(reply);
  });
  if (honourAbort) target.session.abort.mockImplementation(async () => resolve());
  return resolve;
}

function agent(name: string): AgentConfig {
  return {
    name,
    description: `${name} agent`,
    systemPrompt: `${name} prompt`,
    promptMode: "replace",
    mode: "subagent",
  };
}

let manager: SubagentManager;

/** A manager wired like production: delegating children get the real delegation tools. */
function createManager(sessions: Record<string, Scripted>, maxConcurrent: number): void {
  const registry = new AgentTypeRegistry(
    () => new Map(Object.keys(sessions).map((name) => [name, agent(name)])),
  );
  manager = new SubagentManager({
    limiter: new ConcurrencyLimiter(() => maxConcurrent),
    baseCwd: "/repo",
    createSubagentSession: async (params) => {
      const target = sessions[params.type];
      if (!target) throw new Error(`no session for ${params.type}`);
      target.tools = params.delegationTools;
      return target.subagentSession;
    },
    createDelegationTools: (record) =>
      createChildDelegationTools(record, {
        manager,
        registry,
        settings: { defaultMaxTurns: undefined, graceTurns: undefined, maxConcurrent, maxDepth: 2 },
        stackOverrides: new AgentStackOverrides(),
        events: { emit: vi.fn() },
        agentDir: "/agents",
        getModelRegistry: () => ({ find: () => undefined, getAll: () => [] }),
      }),
  });
}

function record(id: string): Subagent {
  const found = manager.getRecord(id);
  if (!found) throw new Error(`no record ${id}`);
  return found;
}

function spawnOwner(): string {
  return manager.spawn(STUB_SNAPSHOT, "owner", "owner task", {
    description: "owner",
    isBackground: true,
    lineage: { depth: 1, remainingDepth: 1 },
  });
}

function spawnChild(ownerId: string, type: string): string {
  return manager.spawn(STUB_SNAPSHOT, type, `${type} task`, {
    description: type,
    isBackground: true,
    lineage: { ownerId, depth: 2, remainingDepth: 0 },
  });
}

function spawnTopLevel(type: string): string {
  return manager.spawn(STUB_SNAPSHOT, type, `${type} task`, {
    description: type,
    isBackground: true,
  });
}

/** Call the owner's real get_subagent_result tool with `wait: true`. */
async function waitForResult(owner: Scripted, agentId: string): Promise<void> {
  const tool = owner.tools?.find((item) => item.name === "get_subagent_result");
  if (!tool) throw new Error("get_subagent_result missing");
  await tool.execute(
    "tc-wait",
    { agent_id: agentId, wait: true } as never,
    new AbortController().signal,
    undefined,
    {} as ExtensionContext,
  );
}

describe("nested subagents sharing one concurrency limit", () => {
  afterEach(async () => {
    manager.abortAll();
    await manager.dispose();
  });

  it("returns the slot only after every concurrent wait of one agent has ended", async () => {
    const sessions = {
      owner: scripted("owner"),
      first: scripted("first"),
      other: scripted("other"),
      second: scripted("second"),
    };
    const releaseFirst = hold(sessions.first, "first");
    const releaseOther = hold(sessions.other, "other");
    createManager(sessions, 1);
    const ids: string[] = [];
    let ownerId = "";
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      const firstId = spawnChild(ownerId, "first");
      const otherId = spawnTopLevel("other");
      const secondId = spawnChild(ownerId, "second");
      ids.push(firstId, otherId, secondId);
      // Two get_subagent_result waits issued as parallel tool calls.
      await Promise.all([
        waitForResult(sessions.owner, firstId),
        waitForResult(sessions.owner, secondId),
      ]);
      sessions.owner.answer("owner");
    });
    ownerId = spawnOwner();

    await vi.waitFor(() => expect(sessions.first.session.prompt).toHaveBeenCalled());
    releaseFirst();
    await vi.waitFor(() => expect(sessions.other.session.prompt).toHaveBeenCalled());
    releaseOther();

    // The owner, still blocked on `second`, must not take the slot `second` needs.
    await vi.waitFor(() => expect(record(ownerId).status).toBe("completed"));
    expect(ids.map((id) => record(id).status)).toEqual(["completed", "completed", "completed"]);
  });

  it("gives the slot a finished child frees to its waiting owner, not to queued work", async () => {
    const sessions = { owner: scripted("owner"), child: scripted("child"), queued: scripted("q") };
    const releaseChild = hold(sessions.child, "child");
    const releaseQueued = hold(sessions.queued, "q");
    createManager(sessions, 1);
    let ownerId = "";
    let queuedId = "";
    let queuedStatusAfterWait: string | undefined;
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      const childId = spawnChild(ownerId, "child");
      queuedId = spawnTopLevel("queued");
      await waitForResult(sessions.owner, childId);
      queuedStatusAfterWait = record(queuedId).status;
      sessions.owner.answer("owner");
    });
    ownerId = spawnOwner();

    await vi.waitFor(() => expect(sessions.child.session.prompt).toHaveBeenCalled());
    releaseChild();
    await vi.waitFor(() => expect(record(ownerId).status).toBe("completed"));
    expect(queuedStatusAfterWait).toBe("queued");

    await vi.waitFor(() => expect(record(queuedId).status).toBe("running"));
    releaseQueued();
    await record(queuedId).promise;
  });

  it("does not replay a queued child stopped with its owner when the owner resumes", async () => {
    const sessions = { owner: scripted("owner"), child: scripted("child") };
    createManager(sessions, 1);
    const ownerGate = Promise.withResolvers<void>();
    sessions.owner.session.abort.mockImplementation(async () => ownerGate.resolve());
    let ownerId = "";
    let childId = "";
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      childId = spawnChild(ownerId, "child");
      await ownerGate.promise;
    });
    ownerId = spawnOwner();
    await vi.waitFor(() => expect(childId).not.toBe(""));
    expect(record(childId).status).toBe("queued");

    manager.abort(ownerId);
    await record(ownerId).promise;
    expect(record(childId).status).toBe("stopped");

    await manager.resume(ownerId, "continue");
    expect(record(ownerId).status).toBe("completed");
    expect(sessions.owner.session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("does not deliver a stopped child reporting after its owner's next run started", async () => {
    const sessions = { owner: scripted("owner"), child: scripted("child") };
    const releaseChild = hold(sessions.child, "child", { honourAbort: false });
    createManager(sessions, 4);
    const ownerGate = Promise.withResolvers<void>();
    sessions.owner.session.abort.mockImplementation(async () => ownerGate.resolve());
    let ownerId = "";
    let childId = "";
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      childId = spawnChild(ownerId, "child");
      await ownerGate.promise;
    });
    ownerId = spawnOwner();
    await vi.waitFor(() => expect(sessions.child.session.prompt).toHaveBeenCalled());

    manager.abort(ownerId);
    await record(ownerId).promise;
    // The child is stopped but still unwinding when the owner resumes.
    const resumedGate = Promise.withResolvers<void>();
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      await resumedGate.promise;
      sessions.owner.answer("owner resumed");
    });
    const resumed = manager.resume(ownerId, "continue");
    await vi.waitFor(() => expect(sessions.owner.session.prompt).toHaveBeenCalledTimes(2));

    releaseChild();
    await record(childId).promise;
    resumedGate.resolve();
    await resumed;

    expect(record(ownerId).result).toBe("owner resumed");
    expect(sessions.owner.session.sendCustomMessage).not.toHaveBeenCalled();
  });

  it("ends a resumed owner's wait for its children when the resume caller aborts", async () => {
    const sessions = { owner: scripted("owner"), child: scripted("child") };
    hold(sessions.child, "child");
    createManager(sessions, 4);
    const ownerId = spawnOwner();
    await record(ownerId).promise;
    let childId = "";
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      childId = spawnChild(ownerId, "child");
      sessions.owner.answer("owner resumed");
    });

    const caller = new AbortController();
    const resumed = manager.resume(ownerId, "continue", caller.signal);
    await vi.waitFor(() => expect(record(ownerId).waitingOn).toBe(1));
    caller.abort();
    await resumed;

    expect(record(ownerId).status).not.toBe("running");
    expect(record(childId).status).toBe("stopped");
  });

  it("starts the segment for a steer sent while waiting from the literal text", async () => {
    const sessions = { owner: scripted("owner"), child: scripted("child") };
    const releaseChild = hold(sessions.child, "child");
    createManager(sessions, 4);
    let ownerId = "";
    sessions.owner.session.prompt.mockImplementationOnce(async () => {
      spawnChild(ownerId, "child");
      sessions.owner.answer("owner");
    });
    ownerId = spawnOwner();
    await vi.waitFor(() => expect(record(ownerId).waitingOn).toBe(1));

    await record(ownerId).steer("/compact the findings");
    await vi.waitFor(() => expect(sessions.owner.session.prompt).toHaveBeenCalledTimes(2));
    expect(sessions.owner.session.prompt).toHaveBeenLastCalledWith("/compact the findings", {
      expandPromptTemplates: false,
    });

    releaseChild();
    await record(ownerId).promise;
  });
});
