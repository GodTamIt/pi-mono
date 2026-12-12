import { describe, expect, it } from "vitest";
import {
  allowsTarget,
  childLineage,
  childScope,
  primaryRemainingDepth,
  topLevelScope,
} from "../../src/delegation/scope.ts";
import type { AgentConfig } from "../../src/types.ts";

function agent(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return { name, description: name, systemPrompt: "", promptMode: "replace", ...overrides };
}

describe("childLineage", () => {
  it.for([
    {
      name: "a child without max_depth gets no depth of its own",
      delegator: { depth: 0, remainingDepth: 5, maxDepth: 5 },
      target: {},
      expected: { depth: 1, remainingDepth: 0 },
    },
    {
      name: "a child's max_depth opts it in",
      delegator: { depth: 0, remainingDepth: 5, maxDepth: 5 },
      target: { maxDepth: 2 },
      expected: { depth: 1, remainingDepth: 2 },
    },
    {
      name: "the delegator's remaining depth bounds the child",
      delegator: { depth: 0, remainingDepth: 2, maxDepth: 5 },
      target: { maxDepth: 4 },
      expected: { depth: 1, remainingDepth: 1 },
    },
    {
      name: "the global cap bounds the child below the delegator's own allowance",
      delegator: { depth: 1, remainingDepth: 4, maxDepth: 3 },
      target: { maxDepth: 4 },
      expected: { depth: 2, remainingDepth: 1 },
    },
    {
      name: "a child at the global cap cannot delegate whatever it asks for",
      delegator: { depth: 1, remainingDepth: 1, maxDepth: 2 },
      target: { maxDepth: 3 },
      expected: { depth: 2, remainingDepth: 0 },
    },
  ])("$name", ({ delegator, target, expected }) => {
    expect(childLineage(delegator, agent("target", target), "Delegator")).toEqual(expected);
  });

  it("records the owner and carries a propagated stack through every level", () => {
    expect(
      childLineage(
        { ownerId: "parent", depth: 1, remainingDepth: 2, maxDepth: 4, propagatedStack: "deep" },
        agent("target", { maxDepth: 1 }),
        "Agent",
      ),
    ).toEqual({ ownerId: "parent", depth: 2, remainingDepth: 1, propagatedStack: "deep" });
  });

  it.for([
    { name: "the delegator has no remaining depth", depth: 1, remainingDepth: 0, maxDepth: 4 },
    { name: "the delegator sits at the global cap", depth: 2, remainingDepth: 3, maxDepth: 2 },
    { name: "the global cap is zero", depth: 0, remainingDepth: 0, maxDepth: 0 },
  ])("explains why nothing can be spawned when $name", (delegator) => {
    const lineage = childLineage(delegator, agent("target", { maxDepth: 5 }), 'Agent "lead"');
    expect(lineage).toBe(
      'Agent "lead" cannot spawn subagents: no delegation depth is left (max_depth or the maxDepth setting).',
    );
  });
});

describe("primaryRemainingDepth", () => {
  it("leaves Pi's default primary and a primary without max_depth unlimited within the cap", () => {
    expect(primaryRemainingDepth(undefined, 3)).toBe(3);
    expect(primaryRemainingDepth(agent("lead"), 3)).toBe(3);
  });

  it("applies the primary's max_depth, never above the cap", () => {
    expect(primaryRemainingDepth(agent("lead", { maxDepth: 1 }), 3)).toBe(1);
    expect(primaryRemainingDepth(agent("lead", { maxDepth: 0 }), 3)).toBe(0);
    expect(primaryRemainingDepth(agent("lead", { maxDepth: 9 }), 3)).toBe(3);
  });

  it("lets a primary's direct child delegate as far as the cap and its own max_depth allow", () => {
    const remainingDepth = primaryRemainingDepth(undefined, 3);
    expect(
      childLineage(
        { depth: 0, remainingDepth, maxDepth: 3 },
        agent("worker", { maxDepth: 5 }),
        "Pi's default primary",
      ),
    ).toEqual({ depth: 1, remainingDepth: 2 });
  });
});

describe("allowsTarget", () => {
  it("admits every target when the delegator is unknown or omits allowed_agents", () => {
    expect(allowsTarget(undefined, agent("worker"))).toBe(true);
    expect(allowsTarget(agent("lead"), agent("worker"))).toBe(true);
  });

  it("matches allowed_agents case-insensitively against the target's id, else its name", () => {
    const lead = agent("lead", { allowedAgents: [" REVIEWER "] });
    expect(allowsTarget(lead, agent("Code Review", { id: "reviewer" }))).toBe(true);
    expect(allowsTarget(lead, agent("Reviewer"))).toBe(true);
    expect(allowsTarget(lead, agent("worker"))).toBe(false);
  });

  it("admits nothing for an empty allowed_agents list", () => {
    expect(allowsTarget(agent("lead", { allowedAgents: [] }), agent("worker"))).toBe(false);
  });
});

describe("delegation scopes", () => {
  const topLevel = { ownerId: undefined };
  const ownChild = { ownerId: "child-a" };
  const siblingChild = { ownerId: "child-b" };

  it("lets the top-level session inspect every record but own only its direct children", () => {
    const scope = topLevelScope({});
    expect([topLevel, ownChild, siblingChild].map((record) => scope.canAccess(record))).toEqual([
      true,
      true,
      true,
    ]);
    expect([topLevel, ownChild, siblingChild].map((record) => scope.owns(record))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("gives the top-level session a leaf lineage unless one is supplied", () => {
    expect(topLevelScope({}).lineageFor(agent("worker", { maxDepth: 3 }))).toEqual({
      depth: 1,
      remainingDepth: 0,
    });
  });

  it("confines a child to the records it spawned", () => {
    const scope = childScope({
      ownerId: "child-a",
      lineageFor: () => "unused",
      whileBlocked: (wait) => wait(),
    });
    expect([topLevel, ownChild, siblingChild].map((record) => scope.canAccess(record))).toEqual([
      false,
      true,
      false,
    ]);
    expect([topLevel, ownChild, siblingChild].map((record) => scope.owns(record))).toEqual([
      false,
      true,
      false,
    ]);
  });
});
