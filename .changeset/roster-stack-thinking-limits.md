---
"pi-agent-roster": minor
---

Move `allowed_thinking` from the agent to each stack, because the useful thinking range depends on the stack's model.

- **Breaking:** a top-level `allowed_thinking` field now fails to load with a message to move it under `stacks.<name>.allowed_thinking`. A stack's `thinking` must be in its own list; stacks without a list, including the synthetic `default` fallback, are unrestricted.
- When a child has no stack matching the propagated stack name and falls back to its delegator's model, the delegator's stack limit applies to it and to its own children.
- The `subagent` tool description lists the levels of each agent's automatically selected stack, errors name the stack whose limit was exceeded, and the session viewer shows the limit the run actually resolved.
