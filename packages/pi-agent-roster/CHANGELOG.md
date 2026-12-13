# Changelog

## 0.9.0

### Minor Changes

- 39a4f87: Add a per-stack `thinking_guidance` field, so advice on which thinking level to pick lives with the stack's model instead of in the agent's `description`.
  
  - The `subagent` tool description now shows, for each agent, the levels and guidance of the stack its children would actually run: the stack matching the roster primary's stack, or the automatically selected stack under Pi's default primary. It is rebuilt when the primary agent or its stack changes.
  - A child that falls back to its delegator's model also inherits the delegator's stack guidance, as it already does the limit.

## 0.8.0

### Minor Changes

- 8d50882: Move `allowed_thinking` from the agent to each stack, because the useful thinking range depends on the stack's model.
  
  - **Breaking:** a top-level `allowed_thinking` field now fails to load with a message to move it under `stacks.<name>.allowed_thinking`. A stack's `thinking` must be in its own list; stacks without a list, including the synthetic `default` fallback, are unrestricted.
  - When a child has no stack matching the propagated stack name and falls back to its delegator's model, the delegator's stack limit applies to it and to its own children.
  - The `subagent` tool description lists the levels of each agent's automatically selected stack, errors name the stack whose limit was exceeded, and the session viewer shows the limit the run actually resolved.

## 0.7.0

### Minor Changes

- bfcab81: Support dynamic, nested workflows.
  
  - Delegators, including an active roster primary, can pick a child's `thinking` level per spawn or resume. A new `allowed_thinking` frontmatter list restricts the levels callers may pick; an inherited level outside the list snaps to the nearest allowed level.
  - Subagents can spawn subagents. The new `maxDepth` setting (default `2`) caps how deep the tree goes, and a definition opts a child in with `max_depth`. Each child manages only the agents it spawned, waits for its own background agents before finishing, stops them when it stops, and releases its concurrency slot while it waits. The top-level session can inspect and steer every agent in the tree, and the background widget shows nested agents under the agent that spawned them.
  - The `subagent` tool description notes each agent's allowed thinking levels and whether it can delegate, and tells the model that models have different effective thinking ranges, so it should pick levels from each agent's description. Delegating children get tool guidance written for them: their background results arrive before their run ends, and there is no user to talk to.
  - Fix the roster's own copy inside a child session replacing the parent's published service and removing it again when the child shut down.
  - Redesign the `/subagents:sessions` viewer: a thinking-colored border with the agent's name and status, labeled rows for model, thinking level (with the model's supported range and the agent's allowed levels), context window, run, and tokens, and a live status strip in the footer.

## 0.6.1

### Patch Changes

- b519fee: Move a running foreground subagent to the background when the user queues a message, instead of holding that message until the child finishes. The `subagent` call returns at once with the agent ID, the child keeps running, and its completion arrives as a task notification.

## 0.6.0

### Minor Changes

- bd083f3: Steer delegation toward background runs with automatic completion notifications, and end a `get_subagent_result` wait early, with the child still running, when the user queues a message. Show the thinking level next to the model in background-agent rows when there is room. Enlarge the `/subagents:sessions` transcript overlay and add context-window tokens, fill bar, free tokens, compactions, run facts, and lifetime token usage to its header.

## 0.5.3

### Patch Changes

- 9ea3613: Fix an uncaught crash when rendering subagent invocation rows whose tool-result details lack a display name or description — a gap that opens when details cross the JSON or session-restore boundary without every field TS types as required. `sanitizeTerminalText` now tolerates absent input, invocation rows fall back to "—" for missing names, descriptions, and task text, and live-record merging no longer clobbers a good base description with an absent one.

## 0.5.2

### Patch Changes

- 496ef74: Show a one-line task summary in the subagent TUI call row so pending, resumed, and error invocations are legible before a rich result row arrives. The rich invocation row keeps ownership of its summary, so the call preview appears only when no result row supplies one.

## 0.5.1

### Patch Changes

- a805056: Stop offscreen subagent tool rows from erasing terminal scrollback. Settled native rows are now immutable receipts: background launches render a frozen "Background request accepted" receipt with a hint to `get_subagent_result` / `/subagents:sessions`, and completed foreground rows freeze their final output and transcript. Settled rows no longer read the live child record or clock and release their child subscriptions, so later activity, completion, resume, or theme renders cannot change them.

## 0.5.0

### Minor Changes

- 03818bf: Show the target and a bounded, terminal-safe steering preview in the steer_subagent TUI call row without changing the model-facing result.

## 0.4.2

### Patch Changes

- Restore compact built-in tool rendering in the `/subagents:sessions` transcript. Pi 0.85 removed the built-in tool fallback from `ToolExecutionComponent`, so child sessions' `read`, `edit`, `write`, `bash`, `find`, `grep`, and `ls` calls fell back to the default shell. The transcript now rebuilds those definitions from the child's `cwd` when the source has none, while custom definitions keep precedence.

## 0.4.1

### Patch Changes

- 440b6cc: Refresh terminal preview artwork for the current roster UI.
- Extend Pi compatibility to `>=0.84.0 <0.86.0`, lowering the minimum from 0.84.3 to 0.84.0 and adding the 0.85.x line. Development/test pins and smoke fixtures use exact Pi 0.85.0.

## 0.4.0

### Minor Changes

- Add RPC and headless compatibility for the /agent, /stack, and /subagents:sessions pickers, and render the TUI searchable picker inside a responsive border box.

## 0.3.1

### Patch Changes

- Preserve explicit primary stacks across resumed sessions, support direct active-stack selection, and harden subagent invocation rendering against duplicate rows and terminal-output leakage.

## 0.3.0

### Minor Changes

- f99cad6: Enrich subagent progress displays with compact two-line Background agents blocks, richer tool-call summary and activity details, and UI-only inline foreground child conversations.

## 0.2.0

### Minor Changes

- 8554999: Add a unified one-line footer for the current task, selected primary and stack, and active background counts.

## 0.1.0

### Minor Changes

- 9310c88: Prepare the initial release of the agent roster package.

## 0.1.0-alpha.8

### Minor Changes

- 5e6579e: Streamline primary stack selection, add agent and stack shortcuts, and show the effective stack in the footer.

## 0.1.0-alpha.7

### Minor Changes

- f1f487c: Support named `default` stacks, add `/stack` argument completion, and propagate the user-selected primary stack to matching subagent profiles with primary model/thinking fallback.

## 0.1.0-alpha.6

### Patch Changes

- 4236aba: Show the selected primary agent in Pi's footer and remove obsolete roster readiness diagnostics.

## 0.1.0-alpha.5

### Patch Changes

- 8661b78: Render subagents in Pi's native tool shell, avoid duplicate turn-limit wrap-ups, support asynchronous background resumes, and reinforce required child output contracts.

## 0.1.0-alpha.4

### Patch Changes

- 97e077c: Polish subagent panels, preserve full results and child runtime prompts, restrict delegation to child-capable agents, improve usage formatting, and prevent background activity from resetting terminal scrollback.

## 0.1.0-alpha.3

### Patch Changes

- 6210b27: Warn and continue when a primary agent references unknown permission tools.

## 0.1.0-alpha.2

### Patch Changes

- 23ab734: Clarify agent tool permissions and context-file configuration.

## 0.1.0-alpha.1

### Minor Changes

- ca800ce: Add configurable context-file loading and tool permissions to agent profiles.

## 0.1.0-alpha.0

### Minor Changes

- 9310c88: Prepare the initial release of the agent roster package.
