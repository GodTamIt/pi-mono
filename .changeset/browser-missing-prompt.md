---
"@ohgodtamit/pi-agent-browser": patch
---

Stop crashing in `before_agent_start` when a run starts from a custom message, such as a subagent completion notification, that carries no user prompt. Such turns no longer append the browser system prompt.
