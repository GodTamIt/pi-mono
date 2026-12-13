---
"pi-agent-roster": minor
---

Add a per-stack `thinking_guidance` field, so advice on which thinking level to pick lives with the stack's model instead of in the agent's `description`.

- The `subagent` tool description now shows, for each agent, the levels and guidance of the stack its children would actually run: the stack matching the roster primary's stack, or the automatically selected stack under Pi's default primary. It is rebuilt when the primary agent or its stack changes.
- A child that falls back to its delegator's model also inherits the delegator's stack guidance, as it already does the limit.
