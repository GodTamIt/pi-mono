import { describe, expect, it, vi } from "vitest";
import type { TypeListOptions, TypeListRegistry } from "../../src/tools/helpers.ts";
import {
  buildAgentGuidelines,
  buildDetails,
  buildTypeListText,
  formatLifetimeTokens,
  getModelLabelFromConfig,
  getStatusNote,
  textResult,
} from "../../src/tools/helpers.ts";
import type { AgentStackProfile } from "../../src/types.ts";
import type { AgentDetails } from "../../src/ui/display.ts";
import { createTestSubagent } from "../helpers/make-subagent.ts";

/** Build a minimal TypeListRegistry stub for tests. */
function makeRegistry(opts: {
  defaults?: string[];
  users?: string[];
  resolve?: (name: string) => {
    description: string;
    model: string | undefined;
    enabled?: boolean;
    mode?: "primary" | "subagent" | "all";
    toolGuideline?: string;
    stacks?: ReadonlyMap<string, AgentStackProfile>;
    defaultStack?: string;
    maxDepth?: number;
  };
}): TypeListRegistry {
  return {
    getDefaultAgentNames: () => opts.defaults ?? [],
    getUserAgentNames: () => opts.users ?? [],
    resolveAgentConfig: (name: string) =>
      ({ ...(opts.resolve?.(name) ?? { description: "", model: undefined }) }) as ReturnType<
        TypeListRegistry["resolveAgentConfig"]
      >,
  };
}

describe("textResult", () => {
  it("wraps a message in the tool result shape", () => {
    const result = textResult("hello");
    expect(result).toEqual({
      content: [{ type: "text", text: "hello" }],
      details: undefined,
    });
  });

  it("includes details when provided", () => {
    const details: AgentDetails = {
      displayName: "Agent",
      description: "",
      subagentType: "general-purpose",
      toolUses: 0,
      tokens: "",
      durationMs: 0,
      status: "completed",
    };
    const result = textResult("done", details);
    expect(result.details).toBe(details);
  });
});

describe("formatLifetimeTokens", () => {
  it("returns formatted string when tokens > 0", () => {
    const result = formatLifetimeTokens({
      lifetimeUsage: { input: 500, output: 500, cacheWrite: 0 },
    });
    expect(result).toBe("1.0k tokens");
  });

  it('returns "" when total is zero', () => {
    const result = formatLifetimeTokens({ lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 } });
    expect(result).toBe("");
  });

  it("formats large token counts with k suffix", () => {
    const result = formatLifetimeTokens({
      lifetimeUsage: { input: 15000, output: 18800, cacheWrite: 0 },
    });
    expect(result).toBe("33.8k tokens");
  });
});

describe("getModelLabelFromConfig", () => {
  it("strips provider prefix", () => {
    expect(getModelLabelFromConfig("anthropic/claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });

  it("strips trailing date suffix", () => {
    expect(getModelLabelFromConfig("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  });

  it("strips both provider prefix and date suffix", () => {
    expect(getModelLabelFromConfig("anthropic/claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  });

  it("returns the string as-is when no prefix or suffix", () => {
    expect(getModelLabelFromConfig("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });

  it("handles model with multiple slashes", () => {
    expect(getModelLabelFromConfig("provider/sub/model-name")).toBe("model-name");
  });
});

describe("buildTypeListText", () => {
  it("lists default agents with their descriptions", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose"],
      resolve: () => ({ description: "General purpose agent", model: undefined }),
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).toContain("- general-purpose: General purpose agent");
  });

  it("includes model suffix for default agents that have a model set", () => {
    const registry = makeRegistry({
      defaults: ["Explore"],
      resolve: () => ({ description: "Fast explorer", model: "anthropic/claude-haiku-4-5" }),
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).toContain("- Explore: Fast explorer (claude-haiku-4-5)");
  });

  it("notes the default stack's allowed thinking and, when asked, which agents can delegate", () => {
    const registry = makeRegistry({
      defaults: ["Explore"],
      users: ["planner"],
      resolve: (name) =>
        name === "Explore"
          ? { description: "Fast explorer", model: "anthropic/claude-haiku-4-5", maxDepth: 1 }
          : {
              description: "Plans work",
              model: undefined,
              stacks: new Map([
                ["deep", { model: "a/b", allowedThinking: ["high"] }],
                ["quick", { model: "a/c", allowedThinking: ["low", "high"] }],
              ]),
              defaultStack: "quick",
              maxDepth: 1,
            },
    });
    expect(buildTypeListText(registry, "/home/.pi", { showDelegation: true })).toContain(
      "- Explore: Fast explorer (claude-haiku-4-5; can delegate)",
    );
    expect(buildTypeListText(registry, "/home/.pi", { showDelegation: true })).toContain(
      "- planner: Plans work (thinking: low, high; can delegate)",
    );
    const leafList = buildTypeListText(registry, "/home/.pi");
    expect(leafList).toContain("- planner: Plans work (thinking: low, high)\n");
    expect(leafList).not.toContain("can delegate");
  });

  it("shows the thinking limit and guidance of the stack each child would run", () => {
    const registry = makeRegistry({
      users: ["planner", "worker"],
      resolve: (name) =>
        name === "planner"
          ? {
              description: "Plans work",
              model: undefined,
              stacks: new Map<string, AgentStackProfile>([
                ["default", { model: "a/b", thinkingGuidance: "Default advice." }],
                [
                  "deep",
                  { model: "a/c", allowedThinking: ["high"], thinkingGuidance: "Deep advice." },
                ],
              ]),
            }
          : { description: "Does work", model: undefined },
    });
    const list = (propagatedStack?: TypeListOptions["propagatedStack"]) =>
      buildTypeListText(registry, "/home/.pi", { propagatedStack });

    expect(list()).toContain(
      "- planner: Plans work\n  Thinking guidance: Default advice.\n- worker: Does work\n",
    );
    const fallback = {
      stack: "deep",
      fallbackAllowedThinking: ["low", "medium"] as const,
      fallbackThinkingGuidance: "Primary advice.",
    };
    expect(list(fallback)).toContain(
      [
        "- planner: Plans work (thinking: high)",
        "  Thinking guidance: Deep advice.",
        "- worker: Does work (thinking: low, medium)",
        "  Thinking guidance: Primary advice.",
      ].join("\n"),
    );
  });

  it("includes agentDir in the trailing hint line", () => {
    const registry = makeRegistry({});
    const result = buildTypeListText(registry, "/home/user/.pi");
    expect(result).toContain("/home/user/.pi");
  });

  it("adds Custom agents section when user agents are present", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose"],
      users: ["my-agent"],
      resolve: (name) =>
        name === "general-purpose"
          ? { description: "General purpose", model: undefined }
          : { description: "My custom agent", model: undefined },
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).toContain("Custom agents:");
    expect(result).toContain("- my-agent: My custom agent");
  });

  it("excludes disabled agents from the default agents list", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose", "Architect"],
      resolve: (name) =>
        name === "Architect"
          ? { description: "design agent", model: undefined, enabled: false }
          : { description: "General purpose agent", model: undefined },
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).toContain("- general-purpose: General purpose agent");
    expect(result).not.toContain("Architect");
  });

  it("excludes primary-only agents from the advertised type list", () => {
    const registry = makeRegistry({
      defaults: ["architect", "reviewer"],
      resolve: (name) => ({
        description: `${name} agent`,
        model: undefined,
        mode: name === "architect" ? "primary" : "subagent",
      }),
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).not.toContain("architect agent");
    expect(result).toContain("reviewer agent");
  });

  it("excludes disabled agents from the custom agents list", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose"],
      users: ["my-agent", "disabled-custom"],
      resolve: (name) =>
        name === "disabled-custom"
          ? { description: "disabled custom agent", model: undefined, enabled: false }
          : { description: "My custom agent", model: undefined },
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).toContain("- my-agent: My custom agent");
    expect(result).not.toContain("disabled-custom");
  });

  it("omits Custom agents section when no user agents exist", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose"],
      resolve: () => ({ description: "General purpose", model: undefined }),
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).not.toContain("Custom agents:");
  });

  it("omits the Default agents header when no default agents exist", () => {
    const registry = makeRegistry({
      users: ["my-agent"],
      resolve: () => ({ description: "My custom agent", model: undefined }),
    });
    const result = buildTypeListText(registry, "/home/.pi");
    expect(result).not.toContain("Default agents:");
  });
});

describe("buildAgentGuidelines", () => {
  it("returns the enabled default agents' guideline lines in registry order", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose", "Explore", "Architect"],
      resolve: (name) => ({
        description: `${name} agent`,
        model: undefined,
        toolGuideline: `- Use ${name} for stuff.`,
      }),
    });
    expect(buildAgentGuidelines(registry)).toEqual([
      "- Use general-purpose for stuff.",
      "- Use Explore for stuff.",
      "- Use Architect for stuff.",
    ]);
  });

  it("omits a primary-only default agent's guideline line", () => {
    const registry = makeRegistry({
      defaults: ["architect", "reviewer"],
      resolve: (name) => ({
        description: `${name} agent`,
        model: undefined,
        mode: name === "architect" ? "primary" : "subagent",
        toolGuideline: `- Use ${name} for stuff.`,
      }),
    });
    expect(buildAgentGuidelines(registry)).toEqual(["- Use reviewer for stuff."]);
  });

  it("omits a disabled default agent's guideline line", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose", "Explore"],
      resolve: (name) => ({
        description: `${name} agent`,
        model: undefined,
        ...(name === "Explore" ? { enabled: false } : {}),
        toolGuideline: `- Use ${name} for stuff.`,
      }),
    });
    expect(buildAgentGuidelines(registry)).toEqual(["- Use general-purpose for stuff."]);
  });

  it("omits default agents that declare no guideline", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose", "custom-default"],
      resolve: (name) => ({
        description: `${name} agent`,
        model: undefined,
        ...(name === "general-purpose"
          ? { toolGuideline: "- Use general-purpose for stuff." }
          : {}),
      }),
    });
    expect(buildAgentGuidelines(registry)).toEqual(["- Use general-purpose for stuff."]);
  });

  it("returns an empty array when all default agents are disabled", () => {
    const registry = makeRegistry({
      defaults: ["general-purpose", "Explore"],
      resolve: (name) => ({
        description: `${name} agent`,
        model: undefined,
        enabled: false,
        toolGuideline: `- Use ${name} for stuff.`,
      }),
    });
    expect(buildAgentGuidelines(registry)).toEqual([]);
  });
});

describe("getStatusNote", () => {
  it("returns aborted note for aborted status", () => {
    expect(getStatusNote("aborted")).toBe(
      " (aborted \u2014 max turns exceeded, output may be incomplete)",
    );
  });

  it("returns steered note for steered status", () => {
    expect(getStatusNote("steered")).toBe(" (wrapped up \u2014 reached turn limit)");
  });

  it("returns stopped note for stopped status", () => {
    expect(getStatusNote("stopped")).toBe(" (stopped by user)");
  });

  it("returns empty string for completed status", () => {
    expect(getStatusNote("completed")).toBe("");
  });

  it("returns empty string for unknown status", () => {
    expect(getStatusNote("error")).toBe("");
  });
});

describe("buildDetails", () => {
  const base = {
    displayName: "TestAgent",
    description: "does stuff",
    subagentType: "general-purpose",
    modelName: undefined,
    tags: undefined,
  };
  const record = {
    toolUses: 3,
    startedAt: 1000,
    completedAt: 5000,
    status: "completed",
    error: undefined,
    id: "agent-42",
    lifetimeUsage: { input: 100, output: 50, cacheWrite: 0 },
  };

  it("maps record fields to AgentDetails shape", () => {
    const details = buildDetails(base, record);
    expect(details.toolUses).toBe(3);
    expect(details.durationMs).toBe(4000);
    expect(details.status).toBe("completed");
    expect(details.agentId).toBe("agent-42");
  });

  it("reads live counters and context from the record", () => {
    const recordWithActivity = createTestSubagent({ turnCount: 7, maxTurns: 10 });
    vi.spyOn(recordWithActivity, "getContextPercent").mockReturnValue(35);
    const details = buildDetails(base, recordWithActivity);
    expect(details.turnCount).toBe(7);
    expect(details.maxTurns).toBe(10);
    expect(details.contextPercent).toBe(35);
  });

  it("leaves turnCount/maxTurns undefined when the record has no such fields", () => {
    // Plain object — optional fields absent → undefined in details
    const details = buildDetails(base, record);
    expect(details.turnCount).toBeUndefined();
    expect(details.maxTurns).toBeUndefined();
    expect(details.contextPercent).toBeNull();
  });

  it("applies overrides on top of computed fields", () => {
    const details = buildDetails(base, record, { tokens: "99.9k tokens" });
    expect(details.tokens).toBe("99.9k tokens");
  });

  it("uses Date.now() for durationMs when completedAt is absent", () => {
    const openRecord = { ...record, completedAt: undefined };
    const before = Date.now();
    const details = buildDetails(base, openRecord);
    const after = Date.now();
    expect(details.durationMs).toBeGreaterThanOrEqual(before - openRecord.startedAt);
    expect(details.durationMs).toBeLessThanOrEqual(after - openRecord.startedAt);
  });
});
