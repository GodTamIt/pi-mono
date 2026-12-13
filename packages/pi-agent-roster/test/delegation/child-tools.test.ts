import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { AgentTypeRegistry } from "../../src/config/agent-types.ts";
import {
  type ChildDelegationDeps,
  createChildDelegationTools,
} from "../../src/delegation/child-tools.ts";
import type { SubagentLineage } from "../../src/delegation/scope.ts";
import { AgentStackOverrides } from "../../src/stacks/stack-resolver.ts";
import type { AgentConfig, Subagent } from "../../src/types.ts";
import { makeModel } from "../helpers/make-model.ts";
import { createTestSubagent, makeStubExecution } from "../helpers/make-subagent.ts";
import {
  createMockSession,
  createSubagentSessionStub,
  toSubagentSession,
} from "../helpers/mock-session.ts";

const model = makeModel({ provider: "anthropic", id: "lead-model", reasoning: true });

function agent(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name,
    description: `${name} agent`,
    systemPrompt: `${name} prompt`,
    promptMode: "replace",
    mode: "subagent",
    ...overrides,
  };
}

const registry = new AgentTypeRegistry(
  () =>
    new Map([
      ["lead", agent("lead", { maxDepth: 2, allowedAgents: ["worker", "deep"] })],
      ["worker", agent("worker")],
      ["deep", agent("deep", { maxDepth: 3 })],
      ["outsider", agent("outsider")],
    ]),
);

function leadRecord(lineage: SubagentLineage = { depth: 1, remainingDepth: 1 }): Subagent {
  const record = createTestSubagent({
    id: "lead-1",
    type: "lead",
    lineage,
    invocation: { stack: "default", modelName: "anthropic/lead-model", thinking: "high" },
    execution: makeStubExecution({
      baseline: { cwd: "/work", model: { provider: "anthropic", id: "lead-model" } },
    }),
  });
  record.subagentSession = toSubagentSession(
    createSubagentSessionStub(createMockSession(), "/tasks/lead.jsonl", "lead-session"),
  );
  return record;
}

function harness(record = leadRecord(), maxDepth = 2) {
  const records = new Map<string, Subagent>([[record.id, record]]);
  const blockedIds: string[] = [];
  const manager = {
    spawn: vi.fn(() => "grandchild-1"),
    spawnForeground: vi.fn(() => createTestSubagent({ id: "grandchild-1" })),
    resume: vi.fn().mockResolvedValue(createTestSubagent({ id: "grandchild-1" })),
    getRecord: vi.fn((id: string) => records.get(id)),
    whileBlocked: <T>(id: string, wait: () => Promise<T>) => {
      blockedIds.push(id);
      return wait();
    },
  };
  const settings = {
    defaultMaxTurns: undefined,
    graceTurns: undefined,
    maxConcurrent: 4,
    maxDepth,
  };
  const deps: ChildDelegationDeps = {
    manager,
    registry,
    settings,
    stackOverrides: new AgentStackOverrides(),
    events: { emit: vi.fn() },
    agentDir: "/home/user/.pi",
    getModelRegistry: () => ({
      find: (provider: string, id: string) =>
        provider === model.provider && id === model.id ? model : undefined,
      getAll: () => [model],
      getAvailable: () => [model],
    }),
  };
  const tools = createChildDelegationTools(record, deps);
  return { tools, manager, records, settings, blockedIds };
}

function tool(tools: ToolDefinition[] | undefined, name: string) {
  const found = tools?.find((item) => item.name === name);
  if (!found) throw new Error(`${name} missing`);
  return found;
}

async function call(
  tools: ToolDefinition[] | undefined,
  name: string,
  params: Record<string, unknown>,
): Promise<string> {
  const ctx = { ui: { notify: vi.fn() } } as unknown as ExtensionContext;
  const result = await tool(tools, name).execute(
    "tc-child",
    params as never,
    new AbortController().signal,
    undefined,
    ctx,
  );
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

describe("createChildDelegationTools", () => {
  it("returns no tools for a child whose lineage leaves no depth", () => {
    expect(harness(leadRecord({ depth: 1, remainingDepth: 0 })).tools).toBeUndefined();
  });

  it("returns the three delegation tools for a child that may delegate", () => {
    expect(harness().tools?.map((item) => item.name)).toEqual([
      "subagent",
      "get_subagent_result",
      "steer_subagent",
    ]);
  });

  it("describes delivery before the run ends instead of talking to a user", () => {
    const { tools } = harness();
    const agentDescription = tool(tools, "subagent").description;
    expect(agentDescription).toContain("each result is delivered to you before your run ends");
    expect(agentDescription).not.toContain("the user");
    // The lead's grandchildren get no depth of their own, so none is marked.
    expect(agentDescription).toContain("- deep: deep agent\n");
    expect(agentDescription).not.toContain("can delegate");

    const getResult = tool(tools, "get_subagent_result");
    expect(getResult.description).toContain("delivered to you before your run ends");
    const parameters = getResult.parameters as { properties: { wait: { description: string } } };
    expect(parameters.properties.wait.description).toContain("steering message");
    expect(parameters.properties.wait.description).not.toContain("the user");
  });

  it("marks delegating agents when the child's own children may delegate", () => {
    const { tools } = harness(leadRecord({ depth: 1, remainingDepth: 2 }), 3);
    expect(tool(tools, "subagent").description).toContain("- deep: deep agent (can delegate)");
  });

  it("spawns grandchildren owned by the child, one level deeper, from its transcript", async () => {
    const { tools, manager } = harness();

    const text = await call(tools, "subagent", {
      subagent_type: "worker",
      task: "check the parser",
      run_in_background: true,
    });

    expect(text).toContain("Agent ID: grandchild-1");
    expect(manager.spawn).toHaveBeenCalledWith(
      { cwd: "/work", model: { provider: "anthropic", id: "lead-model" } },
      "worker",
      "check the parser",
      expect.objectContaining({
        lineage: { ownerId: "lead-1", depth: 2, remainingDepth: 0 },
        parentSession: {
          parentSessionFile: "/tasks/lead.jsonl",
          parentSessionId: "lead-session",
          toolCallId: "tc-child",
        },
        model,
        thinkingLevel: "high",
      }),
    );
  });

  it("holds a grandchild without a matching stack to the child's stack limit and guidance", async () => {
    const record = leadRecord({ depth: 1, remainingDepth: 1, propagatedStack: "open" });
    record.invocation = {
      ...record.invocation,
      allowedThinking: ["low", "medium"],
      thinkingGuidance: "Use medium for anything non-trivial.",
    };
    const { tools, manager } = harness(record);

    expect(tools?.find((tool) => tool.name === "subagent")?.description).toContain(
      "- worker: worker agent (thinking: low, medium)\n  Thinking guidance: Use medium for anything non-trivial.",
    );

    expect(
      await call(tools, "subagent", { subagent_type: "worker", task: "t", thinking: "high" }),
    ).toBe(
      'Agent "worker" stack "open" does not allow thinking "high". Allowed thinking levels: low, medium.',
    );

    await call(tools, "subagent", { subagent_type: "worker", task: "t", run_in_background: true });
    expect(manager.spawn).toHaveBeenCalledWith(
      expect.anything(),
      "worker",
      "t",
      expect.objectContaining({
        thinkingLevel: "medium",
        invocation: expect.objectContaining({
          allowedThinking: ["low", "medium"],
          thinkingGuidance: "Use medium for anything non-trivial.",
        }),
      }),
    );
  });

  it("runs a foreground grandchild with the child's concurrency slot released", async () => {
    const { tools, manager, blockedIds } = harness();

    await call(tools, "subagent", { subagent_type: "worker", task: "inline" });

    expect(blockedIds).toEqual(["lead-1"]);
    expect(manager.spawnForeground).toHaveBeenCalledWith(
      expect.anything(),
      "worker",
      "inline",
      expect.objectContaining({ lineage: { ownerId: "lead-1", depth: 2, remainingDepth: 0 } }),
    );
  });

  it("refuses targets outside the child's allowed_agents", async () => {
    const { tools, manager } = harness();

    const text = await call(tools, "subagent", {
      subagent_type: "outsider",
      task: "x",
      run_in_background: true,
    });

    expect(text).toBe('Agent "lead" is not authorized to delegate to "outsider".');
    expect(manager.spawn).not.toHaveBeenCalled();
  });

  it("rejects a spawn once the live maxDepth setting leaves no room below the child", async () => {
    const { tools, manager } = harness(leadRecord({ depth: 2, remainingDepth: 1 }), 3);
    const lowered = harness(leadRecord({ depth: 2, remainingDepth: 1 }), 3);
    lowered.settings.maxDepth = 2;

    expect(
      await call(tools, "subagent", { subagent_type: "deep", task: "x", run_in_background: true }),
    ).toContain("Agent ID: grandchild-1");
    expect(manager.spawn).toHaveBeenCalledWith(
      expect.anything(),
      "deep",
      "x",
      expect.objectContaining({ lineage: { ownerId: "lead-1", depth: 3, remainingDepth: 0 } }),
    );

    const text = await call(lowered.tools, "subagent", {
      subagent_type: "deep",
      task: "x",
      run_in_background: true,
    });
    expect(text).toContain('Agent "lead" cannot spawn subagents');
    expect(lowered.manager.spawn).not.toHaveBeenCalled();
  });

  it.for(["get_subagent_result", "steer_subagent"])(
    "%s treats a sibling's or the top-level session's child as unknown",
    async (name) => {
      const { tools, records } = harness();
      const sibling = createTestSubagent({
        id: "sibling-child",
        lineage: { ownerId: "other-lead", depth: 2, remainingDepth: 0 },
        status: "running",
      });
      const topLevel = createTestSubagent({ id: "top-child", status: "running" });
      const steer = vi.fn();
      for (const record of [sibling, topLevel]) {
        record.steer = steer;
        records.set(record.id, record);
      }

      for (const id of ["sibling-child", "top-child", "lead-1"]) {
        const text = await call(tools, name, { agent_id: id, steering: "stop" });
        expect(text).toContain(`Agent not found: "${id}"`);
      }
      expect(steer).not.toHaveBeenCalled();
    },
  );

  it("collects and steers its own grandchildren", async () => {
    const { tools, records } = harness();
    const own = createTestSubagent({
      id: "own-child",
      lineage: { ownerId: "lead-1", depth: 2, remainingDepth: 0 },
      result: "grandchild findings",
    });
    records.set(own.id, own);

    expect(await call(tools, "get_subagent_result", { agent_id: "own-child" })).toContain(
      "grandchild findings",
    );
    expect(own.consumed).toBe(true);
  });

  it("refuses to resume a record the child did not spawn", async () => {
    const { tools, records, manager } = harness();
    records.set(
      "sibling-child",
      createTestSubagent({
        id: "sibling-child",
        lineage: { ownerId: "other-lead", depth: 2, remainingDepth: 0 },
      }),
    );
    records.set("top-child", createTestSubagent({ id: "top-child" }));

    for (const id of ["sibling-child", "top-child"]) {
      expect(await call(tools, "subagent", { resume: id, task: "continue" })).toContain(
        `Agent not found: "${id}"`,
      );
    }
    expect(manager.resume).not.toHaveBeenCalled();
  });
});
