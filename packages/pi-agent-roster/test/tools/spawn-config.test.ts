import { describe, expect, it } from "vitest";
import { AgentTypeRegistry } from "../../src/config/agent-types.ts";
import { AgentStackOverrides } from "../../src/stacks/stack-resolver.ts";
import { resolveResumeConfig, resolveSpawnConfig } from "../../src/tools/spawn-config.ts";
import type { AgentConfig, AgentStackProfile, ThinkingLevel } from "../../src/types.ts";
import { makeModel } from "../helpers/make-model.ts";
import { TEST_AGENTS } from "../helpers/test-agents.ts";

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "test-agent",
    description: "Test agent",
    systemPrompt: "You are a test agent.",
    promptMode: "replace",
    runInBackground: false,
    ...overrides,
  };
}

/** Registry with a single disabled Architect override. */
function makeDisabledArchitectRegistry(): AgentTypeRegistry {
  return new AgentTypeRegistry(
    () =>
      new Map([
        [
          "Architect",
          makeAgentConfig({ name: "Architect", description: "Disabled", enabled: false }),
        ],
      ]),
  );
}

/** Minimal registry with default agents only. */
const testRegistry = new AgentTypeRegistry(() => TEST_AGENTS);

/** Shorthand for building ModelInfo. */
function makeModelInfo(overrides: Partial<Parameters<typeof resolveSpawnConfig>[2]> = {}) {
  return {
    parentModel: makeModel({ id: "claude-sonnet", name: "Claude Sonnet" }),
    modelRegistry: { find: () => undefined, getAll: () => [], getAvailable: () => [] },
    ...overrides,
  };
}

const defaultSettings = { defaultMaxTurns: undefined as number | undefined };

describe("resolveResumeConfig", () => {
  it("parses background mode with the resume overrides", () => {
    expect(
      resolveResumeConfig({
        task: " continue ",
        stack: "deep",
        model: "anthropic/sonnet",
        thinking: "high",
        max_turns: 7,
        grace_turns: 2,
        run_in_background: true,
      }),
    ).toEqual({
      task: "continue",
      stack: "deep",
      model: "anthropic/sonnet",
      thinking: "high",
      maxTurns: 7,
      graceTurns: 2,
      runInBackground: true,
    });
  });

  it("defaults resume mode to foreground and rejects non-booleans", () => {
    expect(resolveResumeConfig({ task: "continue" })).toMatchObject({ runInBackground: false });
    expect(resolveResumeConfig({ task: "continue", run_in_background: "yes" })).toEqual({
      error: "run_in_background must be a boolean",
    });
  });
});

describe("resolveSpawnConfig — type resolution", () => {
  it("resolves a known agent type", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    expect("error" in result && result.error).toBeFalsy();
    if ("error" in result) return;
    expect(result.identity.subagentType).toBe("general-purpose");
    expect(result.identity.fellBack).toBe(false);
  });

  it("rejects an unknown agent type without a general-purpose fallback", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "unknown-type", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    expect(result).toEqual({ error: 'Unknown agent type: "unknown-type"' });
  });

  it("rejects a primary-only agent", () => {
    const registry = new AgentTypeRegistry(
      () => new Map([["primary", makeAgentConfig({ name: "primary", mode: "primary" })]]),
    );
    expect(
      resolveSpawnConfig(
        { subagent_type: "primary", task: "test" },
        registry,
        makeModelInfo(),
        defaultSettings,
      ),
    ).toEqual({ error: 'Agent type "primary" is not available as a subagent' });
  });

  it("sets displayName from registry", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "Explore", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.identity.displayName).toBe("Explore");
  });

  it("returns an error for a disabled agent type (exact match)", () => {
    const registry = makeDisabledArchitectRegistry();
    const result = resolveSpawnConfig(
      { subagent_type: "Architect", task: "test", description: "d" },
      registry,
      makeModelInfo(),
      defaultSettings,
    );
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toBe('Agent type "Architect" is disabled');
    }
  });

  it("reports the canonical casing in the disabled-agent error (case-insensitive input)", () => {
    const registry = makeDisabledArchitectRegistry();
    const result = resolveSpawnConfig(
      { subagent_type: "architect", task: "test", description: "d" },
      registry,
      makeModelInfo(),
      defaultSettings,
    );
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toBe('Agent type "Architect" is disabled');
    }
  });

  it("uses displayName from agent config when available", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    // general-purpose config has displayName: "Agent"
    expect(result.identity.displayName).toBe("Agent");
  });
});

describe("resolveSpawnConfig — stack/model resolution", () => {
  it("uses an injected session override and records the canonical stack/model", () => {
    const model = makeModel({ provider: "anthropic", id: "fast" });
    const config = makeAgentConfig({
      id: "worker",
      name: "worker",
      stacks: new Map([["Fast", { model: "anthropic/fast" }]]),
    });
    const registry = new AgentTypeRegistry(() => new Map([["worker", config]]));
    const overrides = new AgentStackOverrides();
    overrides.set(config, "fast");
    const result = resolveSpawnConfig(
      { subagent_type: "worker", task: "test" },
      registry,
      {
        parentModel: undefined,
        modelRegistry: {
          find: (provider, id) =>
            provider === model.provider && id === model.id ? model : undefined,
          getAll: () => [model],
          getAvailable: () => [model],
        },
      },
      defaultSettings,
      { stackOverrides: overrides },
    );
    if ("error" in result) throw new Error(result.error);
    expect(result.execution.agentInvocation).toMatchObject({
      stack: "Fast",
      modelName: "anthropic/fast",
    });
    expect(result.execution.model).toBe(model);
  });

  it("falls back to the primary resolution when the child lacks the propagated stack", () => {
    const childModel = makeModel({ provider: "anthropic", id: "child", reasoning: true });
    const primaryModel = makeModel({ provider: "openai", id: "primary-open", reasoning: true });
    const config = makeAgentConfig({
      id: "worker",
      name: "worker",
      defaultStack: "child",
      stacks: new Map([["child", { model: "anthropic/child", thinking: "low" }]]),
    });
    const registry = new AgentTypeRegistry(() => new Map([["worker", config]]));
    const modelInfo = {
      parentModel: childModel,
      modelRegistry: {
        find: (provider: string, id: string) =>
          [childModel, primaryModel].find(
            (model) => model.provider === provider && model.id === id,
          ),
        getAll: () => [childModel, primaryModel],
        getAvailable: () => [childModel, primaryModel],
      },
    };
    const propagatedStack = {
      stack: "open",
      fallbackModel: primaryModel,
      fallbackThinking: "high" as const,
    };
    const fallback = resolveSpawnConfig(
      { subagent_type: "worker", task: "test" },
      registry,
      modelInfo,
      defaultSettings,
      { propagatedStack },
    );
    if ("error" in fallback) throw new Error(fallback.error);
    expect(fallback.execution.model).toBe(primaryModel);
    expect(fallback.execution.agentInvocation).toMatchObject({
      stack: "open",
      modelName: "openai/primary-open",
      thinking: "high",
    });

    const childStackConfig = makeAgentConfig({
      id: "worker",
      name: "worker",
      stacks: new Map([["OPEN", { model: "anthropic/child", thinking: "low" }]]),
    });
    const childStackRegistry = new AgentTypeRegistry(() => new Map([["worker", childStackConfig]]));
    const childProfile = resolveSpawnConfig(
      { subagent_type: "worker", task: "test" },
      childStackRegistry,
      modelInfo,
      defaultSettings,
      { propagatedStack },
    );
    if ("error" in childProfile) throw new Error(childProfile.error);
    expect(childProfile.execution.model).toBe(childModel);
    expect(childProfile.execution.agentInvocation).toMatchObject({
      stack: "OPEN",
      modelName: "anthropic/child",
      thinking: "low",
    });
  });

  it("rejects child stack and model overrides while a primary stack is propagated", () => {
    const primaryModel = makeModel({ provider: "openai", id: "primary-open" });
    for (const override of [{ stack: "other" }, { model: "anthropic/other" }]) {
      const result = resolveSpawnConfig(
        { subagent_type: "general-purpose", task: "test", ...override },
        testRegistry,
        makeModelInfo(),
        defaultSettings,
        {
          propagatedStack: {
            stack: "open",
            fallbackModel: primaryModel,
            fallbackThinking: "high",
          },
        },
      );
      expect(result).toEqual({
        error: "stack and model cannot override the active primary agent's propagated stack.",
      });
    }
  });

  describe("per-spawn thinking", () => {
    const reasoningModel = makeModel({ provider: "openai", id: "primary-open", reasoning: true });
    const childModel = makeModel({ provider: "anthropic", id: "child", reasoning: true });
    const modelInfo = {
      parentModel: reasoningModel,
      modelRegistry: {
        find: (provider: string, id: string) =>
          [childModel, reasoningModel].find(
            (model) => model.provider === provider && model.id === id,
          ),
        getAll: () => [childModel, reasoningModel],
        getAvailable: () => [childModel, reasoningModel],
      },
    };
    const propagatedStack = {
      stack: "open",
      fallbackModel: reasoningModel,
      fallbackThinking: "high" as const,
    };

    function registryWith(overrides: Partial<AgentConfig>) {
      const config = makeAgentConfig({ id: "worker", name: "worker", ...overrides });
      return new AgentTypeRegistry(() => new Map([["worker", config]]));
    }

    function resolve(
      registry: AgentTypeRegistry,
      params: Record<string, unknown>,
      options: Parameters<typeof resolveSpawnConfig>[4] = { propagatedStack },
    ) {
      return resolveSpawnConfig(
        { subagent_type: "worker", task: "test", ...params },
        registry,
        modelInfo,
        defaultSettings,
        options,
      );
    }

    it("lets the caller pick thinking under a propagated stack, with or without a child stack", () => {
      const fallback = resolve(registryWith({}), { thinking: "low" });
      if ("error" in fallback) throw new Error(fallback.error);
      expect(fallback.execution.agentInvocation).toMatchObject({
        stack: "open",
        modelName: "openai/primary-open",
        thinking: "low",
      });

      const childStack = resolve(
        registryWith({
          stacks: new Map([["open", { model: "anthropic/child", thinking: "high" }]]),
        }),
        { thinking: "minimal" },
      );
      if ("error" in childStack) throw new Error(childStack.error);
      expect(childStack.execution.agentInvocation).toMatchObject({
        stack: "open",
        modelName: "anthropic/child",
        thinking: "minimal",
      });
    });

    function registryWithStacks(stacks: Record<string, AgentStackProfile>) {
      return registryWith({ stacks: new Map(Object.entries(stacks)) });
    }

    const limited = (allowedThinking: readonly ThinkingLevel[]): AgentStackProfile => ({
      model: "anthropic/child",
      allowedThinking,
    });

    it("rejects a requested level outside the selected stack's allowed_thinking", () => {
      const registry = registryWithStacks({
        default: limited(["low", "high"]),
        open: limited(["low", "high"]),
      });
      const message = (stack: string) =>
        `Agent "worker" stack "${stack}" does not allow thinking "medium". Allowed thinking levels: low, high.`;
      expect(resolve(registry, { thinking: "medium" })).toEqual({ error: message("open") });
      expect(resolve(registry, { thinking: "medium" }, {})).toEqual({ error: message("default") });
    });

    it("applies each stack's own limit", () => {
      const registry = registryWithStacks({
        default: limited(["low"]),
        deep: limited(["medium", "high"]),
      });
      const deep = resolve(registry, { stack: "deep", thinking: "high" }, {});
      if ("error" in deep) throw new Error(deep.error);
      expect(deep.execution.agentInvocation).toMatchObject({
        stack: "deep",
        thinking: "high",
        allowedThinking: ["medium", "high"],
      });
      expect(resolve(registry, { thinking: "high" }, {})).toEqual({
        error:
          'Agent "worker" stack "default" does not allow thinking "high". Allowed thinking levels: low.',
      });
    });

    it("applies the delegator's limit only when the child has no matching stack", () => {
      const options = {
        propagatedStack: {
          ...propagatedStack,
          fallbackAllowedThinking: ["low", "medium"] as const,
        },
      };
      expect(resolve(registryWith({}), { thinking: "high" }, options)).toEqual({
        error:
          'Agent "worker" stack "open" does not allow thinking "high". Allowed thinking levels: low, medium.',
      });
      const inherited = resolve(registryWith({}), {}, options);
      if ("error" in inherited) throw new Error(inherited.error);
      expect(inherited.execution.agentInvocation).toMatchObject({
        thinking: "medium",
        allowedThinking: ["low", "medium"],
      });

      const own = resolve(
        registryWithStacks({ open: { model: "anthropic/child" } }),
        { thinking: "high" },
        options,
      );
      if ("error" in own) throw new Error(own.error);
      expect(own.execution.thinking).toBe("high");
      expect(own.execution.agentInvocation.allowedThinking).toBeUndefined();
    });

    it("records the selected stack's thinking guidance, or the delegator's on fallback", () => {
      const options = {
        propagatedStack: { ...propagatedStack, fallbackThinkingGuidance: "Delegator advice." },
      };
      const registry = registryWithStacks({
        default: { model: "anthropic/child", thinkingGuidance: "Default advice." },
        open: { model: "anthropic/child", thinkingGuidance: "Open advice." },
      });
      const guidance = (result: ReturnType<typeof resolve>) => {
        if ("error" in result) throw new Error(result.error);
        return result.execution.agentInvocation.thinkingGuidance;
      };
      expect(guidance(resolve(registry, {}, options))).toBe("Open advice.");
      expect(guidance(resolve(registry, {}, {}))).toBe("Default advice.");
      expect(guidance(resolve(registryWith({}), {}, options))).toBe("Delegator advice.");
    });

    it("snaps an inherited level to the nearest allowed level, preferring lower", () => {
      const lower = resolve(registryWithStacks({ open: limited(["low", "xhigh"]) }), {});
      if ("error" in lower) throw new Error(lower.error);
      expect(lower.execution.thinking).toBe("low");

      const lowest = resolve(
        registryWithStacks({ open: limited(["medium", "high"]) }),
        {},
        {
          propagatedStack: { ...propagatedStack, fallbackThinking: "minimal" },
        },
      );
      if ("error" in lowest) throw new Error(lowest.error);
      expect(lowest.execution.thinking).toBe("medium");

      const unset = resolve(registryWithStacks({ default: limited(["low", "high"]) }), {}, {});
      if ("error" in unset) throw new Error(unset.error);
      expect(unset.execution.thinking).toBe("low");
    });

    it("rejects an allowlist the resolved model cannot satisfy", () => {
      const plain = makeModel({ provider: "openai", id: "plain" });
      const result = resolve(
        registryWith({}),
        {},
        {
          propagatedStack: {
            stack: "open",
            fallbackModel: plain,
            fallbackAllowedThinking: ["high"],
          },
        },
      );
      expect(result).toEqual({
        error:
          'Agent "worker" stack "open" allows thinking levels high, but model openai/plain supports none of them.',
      });
    });
  });

  it("inherits parent model when no model specified", () => {
    const parentModel = makeModel({ id: "claude-sonnet", name: "Claude Sonnet" });
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d" },
      testRegistry,
      makeModelInfo({ parentModel }),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.execution.model).toBe(parentModel);
    expect(result.presentation.modelName).toBe("anthropic/claude-sonnet");
  });

  it("returns error when user-specified model cannot be resolved", () => {
    const result = resolveSpawnConfig(
      {
        subagent_type: "general-purpose",
        task: "test",
        description: "d",
        model: "nonexistent-xyz",
      },
      testRegistry,
      makeModelInfo({
        modelRegistry: { find: () => undefined, getAll: () => [], getAvailable: () => [] },
      }),
      defaultSettings,
    );
    expect("error" in result && result.error).toBeTruthy();
  });
});

describe("resolveSpawnConfig — max turns normalization", () => {
  it("normalizes max_turns from params", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d", max_turns: 10 },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.execution.effectiveMaxTurns).toBe(10);
  });

  it("uses settings defaultMaxTurns when no max_turns in params", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      { defaultMaxTurns: 25 },
    );
    if ("error" in result) return;
    expect(result.execution.effectiveMaxTurns).toBe(25);
  });

  it("returns undefined effectiveMaxTurns when neither params nor settings specify", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.execution.effectiveMaxTurns).toBeUndefined();
  });
});

describe("resolveSpawnConfig — invocation fields", () => {
  it("sets runInBackground from params", () => {
    const result = resolveSpawnConfig(
      {
        subagent_type: "general-purpose",
        task: "test",
        description: "d",
        run_in_background: true,
      },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.execution.runInBackground).toBe(true);
  });

  it("builds a canonical invocation snapshot and clamps unsupported thinking", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d", thinking: "high" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.execution.agentInvocation).toEqual({
      modelName: "anthropic/claude-sonnet",
      thinking: undefined,
      stack: "default",
      maxTurns: undefined,
      graceTurns: undefined,
      runInBackground: false,
    });
  });
});

describe("resolveSpawnConfig — detailBase and tags", () => {
  it("builds detailBase with description from params", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "my task" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.presentation.detailBase.description).toBe("my task");
    expect(result.presentation.detailBase.subagentType).toBe("general-purpose");
    expect(result.presentation.detailBase.displayName).toBe("Agent");
  });

  it("includes thinking tag when thinking is supported", () => {
    const model = makeModel({ id: "claude-sonnet", name: "Claude Sonnet", reasoning: true });
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d", thinking: "high" },
      testRegistry,
      makeModelInfo({
        parentModel: model,
        modelRegistry: {
          find: () => model,
          getAll: () => [model],
          getAvailable: () => [model],
        },
      }),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.presentation.agentTags).toContain("thinking: high");
  });

  it("omits mode label for replace-mode agents", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "Explore", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.presentation.agentTags).toEqual([
      "max turns: unlimited",
      "grace turns: unlimited",
    ]);
  });

  it("includes twin tag for append-mode agents like general-purpose", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "general-purpose", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    // general-purpose has promptMode: "append" → gets "twin" label
    expect(result.presentation.agentTags).toContain("twin");
  });

  it("shows unlimited budgets on replace-mode detail", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "Explore", task: "test", description: "d" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.presentation.detailBase.tags).toEqual([
      "max turns: unlimited",
      "grace turns: unlimited",
    ]);
  });
});

describe("resolveSpawnConfig — task and rawType passthrough", () => {
  it("passes through task and rawType", () => {
    const result = resolveSpawnConfig(
      { subagent_type: "Explore", task: "search for bugs", description: "bug search" },
      testRegistry,
      makeModelInfo(),
      defaultSettings,
    );
    if ("error" in result) return;
    expect(result.execution.task).toBe("search for bugs");
    expect(result.identity.rawType).toBe("Explore");
  });
});
