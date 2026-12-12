---
"pi-agent-roster": minor
---

Support dynamic, nested workflows.

- Delegators, including an active roster primary, can pick a child's `thinking` level per spawn or resume. A new `allowed_thinking` frontmatter list restricts the levels callers may pick; an inherited level outside the list snaps to the nearest allowed level.
- Subagents can spawn subagents. The new `maxDepth` setting (default `2`) caps how deep the tree goes, and a definition opts a child in with `max_depth`. Each child manages only the agents it spawned, waits for its own background agents before finishing, stops them when it stops, and releases its concurrency slot while it waits. The top-level session can inspect and steer every agent in the tree, and the background widget shows nested agents under the agent that spawned them.
- The `subagent` tool description notes each agent's allowed thinking levels and whether it can delegate, and tells the model that models have different effective thinking ranges, so it should pick levels from each agent's description. Delegating children get tool guidance written for them: their background results arrive before their run ends, and there is no user to talk to.
- Fix the roster's own copy inside a child session replacing the parent's published service and removing it again when the child shut down.
- Redesign the `/subagents:sessions` viewer: a thinking-colored border with the agent's name and status, labeled rows for model, thinking level (with the model's supported range and the agent's allowed levels), context window, run, and tokens, and a live status strip in the footer.
