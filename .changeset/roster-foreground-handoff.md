---
"pi-agent-roster": patch
---

Move a running foreground subagent to the background when the user queues a message, instead of holding that message until the child finishes. The `subagent` call returns at once with the agent ID, the child keeps running, and its completion arrives as a task notification.
