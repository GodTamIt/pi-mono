# pi-agent-roster

Primary-agent profiles and in-process subagent orchestration for Pi. Define a roster in Markdown. Named stacks are reusable model/thinking presets that let you switch between authenticated models without editing agent definitions. Delegate foreground or background work without leaving the parent TUI.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./media/terminal-dark.svg">
  <img src="./media/terminal-light.svg" alt="Sanitized Pi terminal showing a lead profile, two running background agents, and one agent waiting for a concurrency slot." width="1200">
</picture>

## Installation

Requirements: Node `>=22.22.2`, Pi `>=0.84.0 <0.86.0`, and authentication for every model named by a selected profile or stack.

For a persistent installation:

```sh
pi install npm:pi-agent-roster@0.9.0
```

For a single run without changing Pi's saved package list:

```sh
pi -e npm:pi-agent-roster@0.9.0
```

Pi packages execute with full system access. Review the extension and any child-loaded extensions before enabling them.

## Quick Start: the roster is empty by default

The package intentionally ships **no built-in agents**. Delegation tools stay hidden until at least one enabled `subagent` or `all` profile exists.

1. Save this as `.pi/agents/reviewer.md` before starting Pi:

   ```markdown
   ---
   display_name: Reviewer
   description: Reviews a focused change for correctness and missed edge cases
   mode: subagent
   permission:
     "*": deny
     read: allow
     grep: allow
     find: allow
   context_files: false
   stacks:
     default:
       model: provider/code-large
       thinking: high
     fast:
       model: provider/code-small
       thinking: low
   ---

   Review only the requested change. Cite concrete files and distinguish defects
   from optional improvements.
   ```

   Stacks are named model/thinking profiles. Replace the placeholder model IDs above
   with models available to you. `default` is selected automatically; ask for `fast`
   when you want a lighter review.

2. Start Pi:

   ```sh
   pi
   ```

3. Ask Pi to use the `reviewer` subagent with the `fast` stack for a lighter review, and include the complete task, paths, constraints, and expected output. The child receives no parent conversation.

If Pi was already running when the file changed, use `/agents:reload`. Restarting also rebuilds the model-facing tool description, which is useful after adding the first agent.

## Agent definitions

Agent identity comes from the Markdown filename and is case-insensitive. Definitions are discovered in this order:

1. `$PI_CODING_AGENT_DIR/agents/*.md` — global; the directory defaults to `~/.pi/agent/agents`.
2. `<project>/.pi/agents/*.md` — project; wins over a global file with the same identity.

An invalid project override still masks the global definition. Files are scanned in lexical order, one bad file does not stop the rest, and diagnostics are written with the source path. Duplicate names that differ only by case are rejected within a layer.

### Frontmatter reference

| Field | Meaning | Default |
| --- | --- | --- |
| `display_name` | Label shown in pickers, rows, widgets, reports, and the selected-primary footer status. | Filename |
| `description` | Short purpose shown to the model and in the TUI. Put advice on thinking levels in a stack's `thinking_guidance`; see [Thinking levels](#thinking-levels). | Filename |
| `mode` | `primary`, `subagent`, or `all`. | `subagent` |
| `enabled` | Keeps a definition discoverable but unavailable when `false`. | `true` |
| `allowed_agents` | Case-insensitive delegation allowlist used whenever this profile delegates, as the selected primary or as a child. `[]` denies all; omission is unrestricted. | Unrestricted |
| `permission` | Flat mapping from exact tool names, or `*`, to lowercase `allow` or `deny`. | All available tools allowed |
| `context_files` | Whether child sessions discover and append the normal `AGENTS.md`/`CLAUDE.md` hierarchy. It has no effect on primary prompt assembly. | `true` |
| `model` | Exact `provider/model` or fuzzy available-model name. | Active parent model |
| `thinking` | `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. | Active parent level |
| `max_depth` | Levels of agents this agent may spawn below itself, `0–16`, capped by the `maxDepth` setting. See [Nested delegation](#nested-delegation). | `0` for a child; unlimited for a primary |
| `stacks` | Named model/thinking profiles, each with `model`, optional `thinking`, optional `allowed_thinking`, and optional `thinking_guidance`. Stack models must use `provider/model` format. Name the go-to profile `default` to select it automatically. | None |
| `default_stack` | Optional name of a different stack to select automatically. | `default` |
| `max_turns` | Soft turn limit, `1–10000`; `0` also means unlimited. | Project/global setting |
| `grace_turns` | Turns allowed after the wrap-up request, `0–1000`. | Project/global setting |
| `run_in_background` | When present, forces tool launches for this agent into that mode; otherwise the call chooses. | Foreground |
| `prompt_mode` | `append` or `replace`. | `append` |

The Markdown body is the profile's system instruction. There are exactly two prompt modes:

- **Primary `append`:** Pi's system prompt, already assembled when roster selection begins, followed by the profile body.
- **Primary `replace`:** the profile body replaces that captured Pi prompt.
- **Child `append`:** roster's isolated-child runtime baseline, tool-aware operational guidance, active-agent and environment facts, then the wrapped profile body.
- **Child `replace`:** the profile body only. It replaces every roster-owned child baseline, guidance, and metadata block.

#### Tool permissions

`permission` is a flat mapping from exact tool names to lowercase `allow` or `deny`; `*` is the fallback. Nested mappings, arrays, `ask`, paths, command/file patterns, and globs such as `ba*` remain invalid. An omitted mapping or omitted `*` defaults to allow, and exact names override `*` regardless of YAML order. Permissions resolve against the current primary registered tools, or a child's built-ins plus child-extension tools; unknown exact names are rejected. The managed delegation tool names are always valid keys; a child receives those tools only when it may delegate (see [Nested delegation](#nested-delegation)).

For child `append` prompts, built-in operational guidance is added only for enabled `read`, `edit`, `write`, `find`, and `grep` tools. `replace` omits roster-owned guidance; tool descriptions themselves are unchanged.

#### Context files

`context_files` is a boolean profile frontmatter parameter that defaults to `true`. It may appear on any profile, but only child execution reads it: normal `AGENTS.md`/`CLAUDE.md` discovery applies in both `append` and `replace` modes, and `false` disables it. Child execution does not inherit the parent conversation or other prompt resources, and this setting cannot alter the already assembled primary prompt. Children never use Pi's built-in default system prompt.

### Primary and child example

A primary may delegate whenever its permissions do not deny the managed tools and `allowed_agents` admits a child:

```markdown
---
display_name: Lead
description: Coordinates implementation and review
mode: primary
allowed_agents: [reviewer, tests]
permission:
  bash: deny
stacks:
  fast:
    model: provider/code-small
    thinking: low
  default:
    model: provider/code-large
    thinking: high
---

Split independent work, give each child a self-contained task, and synthesize the results.
```

Children cannot delegate by default. A child definition opts in with `max_depth`, as described in [Nested delegation](#nested-delegation).

## Stacks, precedence, and reload

The preceding example defines model/thinking combinations once under `stacks`. The stack named `default` is the go-to and is selected automatically; switch among authenticated `provider/model` values available to Pi without editing the agent definition. Use `default_stack` only when another named stack should be selected automatically instead.

Every agent has a `default` selection. When `stacks.default` exists, its model and thinking values are used. Otherwise `default` is a synthetic fallback that uses the agent's `model` and `thinking` when present, then the model and thinking level captured from Pi at session start. Other named stacks override those fallback values in the same way.

Stack selection precedence is:

1. Explicit `stack` on a tool or service request, or `--stack` at startup.
2. Session-local override from `/stack`.
3. The agent's `default_stack`, when configured.
4. The named `stacks.default` profile, or the synthetic `default` fallback when that profile is absent.

When a roster primary is active, its selected stack **name** propagates to every new or resumed subagent. If the child defines a case-insensitively matching stack, the child uses that profile's model and thinking configuration. If it does not, the child falls back to the primary stack's resolved model and thinking level. Child `stack` and `model` invocation arguments are rejected in this mode, so callers do not need to pass `stack` when delegating. A `thinking` argument is still accepted; see [Thinking levels](#thinking-levels). The stack name keeps propagating to nested children, whose fallback is the model and thinking level of the agent that spawned them.

When Pi's default primary is active, children continue to resolve independently: one-off `model` and `thinking` arguments win, then the child's named-stack values, then child agent fields, then the captured Pi baseline. Thinking is clamped to a level the selected model supports, preferring the nearest lower level and otherwise the model's lowest supported level. Only authenticated models in Pi's available-model registry can resolve.

### Thinking levels

Any delegator, including an active roster primary, may pass `thinking` on a `subagent` call or resume to pick the child's level for that task. A requested level wins over the stack's and agent's levels. Omit it to inherit the level resolved from the stack, the agent, or the delegator.

Models have different effective thinking ranges, and some need at least a certain level to work well. Each stack can say which levels to pick and restrict them, because the useful range depends on the stack's model:

```yaml
stacks:
  default:
    model: provider/code-large
    thinking: high
    allowed_thinking: [medium, high]
    thinking_guidance: Use medium for routine changes and high for concurrency or security work.
  fast:
    model: provider/code-small
    allowed_thinking: [high, xhigh]
    thinking_guidance: Use high; xhigh only when high misses cross-file issues.
```

- `thinking_guidance` is free text the model reads when picking a level. It is shown on one line, so line breaks become spaces.
- `allowed_thinking` restricts what callers may pick while that stack is selected. List levels as a list or comma-separated string; levels may be skipped, and the stack's `thinking` must be in the list. A requested level outside the list is rejected with an error naming the stack and its allowed levels.
- The `subagent` tool description shows, for each agent, the levels and guidance of the stack its children would run: the stack matching the roster primary's stack, or the automatically selected stack under Pi's default primary. For example:

  ```text
  - planner: Plans work (thinking: medium, high; can delegate)
    Thinking guidance: Use medium for routine changes and high for concurrency or security work.
  ```

  The description is rebuilt when the primary agent or its stack changes.
- A stack without `allowed_thinking`, including the synthetic `default` fallback, is unrestricted.
- When a child has no stack matching a propagated stack name and falls back to its delegator's model, the delegator's stack limit and guidance come with it, down any number of nesting levels.
- An inherited level outside the list snaps to the nearest allowed level, preferring lower; with nothing lower, it takes the lowest allowed level. An unset inherited level also takes the lowest allowed level.
- Clamping uses only levels that are both allowed and supported by the resolved model. If none are, resolution fails with an error rather than running at an unapproved level.

Useful commands:

```text
/agent                     # choose a primary profile
/agent lead                # select a primary directly (case-insensitive)
/agent default             # restore Pi's captured startup state
/stack                     # choose a stack for the active roster primary
/stack fast                # set the active primary's stack directly
/stack lead fast           # set an agent's session-local override directly
/stack lead default        # force the named default, or synthetic fallback
/stack lead auto           # clear the override; resume configured selection
/agents:reload             # rescan definitions and reapply the selected primary
```

With a roster primary active, `/stack` opens that primary's stack picker directly, and `/stack <stack>` selects one of its stacks without a picker. `/stack <agent>` still opens that agent's picker when the name is not also an active-primary stack. Without an active roster primary, select an agent with `/agent` or use `/stack <agent> <stack>`. Command completion includes direct active-primary stacks and the compatible agent-first forms. When a roster primary is active, stack changes are restricted to that primary because child stack overrides are disabled.

Names are case-insensitive. A stale session override falls back to the configured default with a warning. Overrides reset at the next Pi session start. `/agents:reload` waits for the parent to become idle; if the current primary disappeared or became ineligible, it restores Pi's default profile.

Definitions are also refreshed immediately before delegation, so removed, disabled, or newly unauthorized targets cannot enter the queue.

## Startup flags, authentication, and reset

```sh
pi --agent lead --stack default
```

- `--agent <name>` selects an enabled `primary` or `all` profile at session start.
- `--stack <name>` requires a non-default `--agent`; it cannot select a stack by itself. It remains authoritative across session replacement and extension reload, ahead of `/stack` overrides and configured defaults.

Authenticate models through Pi (for example, `/login`) before selecting a profile. A missing model or unavailable authentication produces an error and preserves the current model, thinking level, prompt, and tools.

Use `/agent` for the interactive profile picker, `/agent <name>` for direct selection, and `/agent default` to restore the model, thinking level, prompt, and tools captured at session start. The unified one-line footer shows a compact, truncated summary of the current parent prompt, the selected primary display name and effective stack when present, and active background counts such as `agents: N running, M queued`. Restoring Pi's default removes the agent and stack segments but leaves task and count segments as applicable. The stack name is the effective resolved profile, including `default` when the synthetic fallback is in use. Resetting does not switch or fork the Pi session. Profile and stack changes wait until the parent is idle.

`Ctrl+Alt+A` opens the `/agent` selector and `Ctrl+Alt+S` opens `/stack` for the active primary. These shortcuts dispatch only while the parent is idle; while an agent run is active they show a warning instead of queueing a selection command.

## Orchestration and child lifecycle

The `subagent` tool runs a child as a Pi `AgentSession` in the same process.

- **Foreground** calls start immediately, bypass the background queue, stream an inline status row, and return the final text. If you queue a message while a foreground child runs, the child moves to the background instead of holding your message: the call returns at once with the agent ID, the child keeps running without following the parent's interrupt signal, and its completion arrives as a task notification. Foreground resumes still block until they finish.
- **Background** calls return an ID immediately. A FIFO limiter admits four by default; excess work remains visibly queued.
- **Steering** reaches a running child after its current tool execution. Messages sent before session creation are buffered.
- **Completion** of a background child sends the parent a task notification that starts a new turn when the parent is idle, so the parent can end its turn instead of blocking while you keep talking to it. The tool guidance steers the model toward this pattern.
- **Collection** through `get_subagent_result` can poll or wait. A wait stops early, leaving the child running, as soon as you queue a message for the parent, so a long wait never holds back your input. Collecting a settled result suppresses duplicate completion nudges.
- **Resume** re-prompts only that child's own history. A released live session is reconstructed from its persisted child transcript.

### Nested delegation

Children can spawn children of their own. Two limits bound the tree:

- The global `maxDepth` setting (default `2`) is the deepest agent level allowed. The primary session is depth 0 and its children are depth 1, so `1` restores primary-only delegation.
- A definition's `max_depth` is how many levels it may spawn below itself, at any depth. Children default to `0`, so a child delegates only when its definition opts in. Primaries default to unlimited within `maxDepth`; `max_depth: 0` on a primary hides the managed tools.

A child spawned at depth `d` by a delegator with `r` levels left may delegate `min(r − 1, child max_depth, maxDepth − d)` further levels. It receives `subagent`, `get_subagent_result`, and `steer_subagent` only when that is at least 1 and its `permission` allows them. Its `allowed_agents` gates which agents it may spawn.

- **Scope:** each child sees, collects, steers, and resumes only the agents it spawned. The top-level session may also inspect and steer any agent in the tree, without collecting a nested result on its owner's behalf. Resume stays limited to the agent that spawned the child.
- **Waiting:** a child does not finish while its own background agents run. Their completions arrive in the child session as task notifications that start further turns, and a steer sent while it waits starts a turn too. Turn budgets count across all of these turns. Nested completions do not reach the top-level session; the child reports them in its own result.
- **Stopping:** stopping or failing an agent stops its active descendants, and `abortAllOnInterrupt` covers every depth.
- **Concurrency:** `maxConcurrent` is shared across depths. A background child releases its slot while it waits on its own agents (a foreground nested call, a `get_subagent_result` wait, or the end-of-run wait) and takes one back ahead of work that has not started yet, so a full queue cannot deadlock. Nested foreground calls bypass the queue, as top-level foreground calls do.
- **Hand-off:** steering a child that is blocked on a foreground grandchild moves the grandchild to the background, as the top-level session does when you send a message.
- **Prompting:** the `subagent` tool description marks agents with a nonzero `max_depth` as "can delegate" and suggests handing them the whole problem, when the caller's children have depth to use. A delegating child's tool descriptions tell it that background results arrive before its run ends, rather than describing a user who keeps talking to it.

Nested transcripts live under the spawning child's transcript, at `<child-session>/tasks/`.

A finite `max_turns` first sends a wrap-up message. `grace_turns` controls how many additional turns are allowed before a hard abort; an unlimited grace period never hard-aborts for the soft limit. Invocation values override agent values, which override project/global defaults.

Background and queued children are aborted when the parent is interrupted with `Esc` by default. Foreground children hold the parent run signal and always stop with it. The policy is configurable in `/subagents:settings`.

Child sessions live beside the parent transcript under `<parent-session>/tasks/`. Headless parents use a temporary, project-keyed directory. Each child emits `session_shutdown` before release or shutdown disposal; handlers are bounded to five seconds so Pi can still exit. Consumed live sessions are released after 10 minutes by default; unconsumed sessions use a 12-hour safety cap. Lightweight records and transcript pointers remain available for the parent session. Settled records are cleared on session start or switch, and shutdown aborts and disposes all remaining work.

## Tools

| Tool | Purpose | Important inputs |
| --- | --- | --- |
| `subagent` | Spawn or resume a child. Foreground waits; background returns an ID. A roster primary propagates its stack name; a matching child stack wins, otherwise the primary resolution is used. | `task`, `subagent_type`, `description`, `stack`, `model`, `thinking`, `max_turns`, `grace_turns`, `run_in_background`, `resume`; stack/model overrides require Pi's default primary, and `thinking` must be in the selected stack's `allowed_thinking` |
| `get_subagent_result` | Inspect, wait for, and collect a background result. | `agent_id`, `wait`, `verbose` |
| `steer_subagent` | Add an explicit mid-run message to a running child. | `agent_id`, `steering` |

The three managed subagent tools are visible only when at least one enabled, authorized child target exists and the primary has delegation depth left. Delegating children receive their own copies, scoped to the agents they spawn. Tasks and steering text must be non-empty. New tasks and resume tasks must be self-contained.

## Extension service

The package root exports a typed cross-extension service:

```ts
import { getSubagentsService } from "pi-agent-roster";

const service = getSubagentsService();
if (!service) throw new Error("pi-agent-roster is not active");

const id = service.spawn({
  type: "reviewer",
  task: "Review src/policy.ts and report concrete defects with line references.",
  stack: "fast",
});

const result = service.inspect(id);
```

`getSubagentsService()` returns `undefined` before the extension publishes at startup and after session shutdown. The service provides:

- `spawn`, `resume`, `inspect`, `listAgents`, `abort`, and `steer`
- `waitForAll` and `hasRunning`
- `registerWorkspaceProvider`, returning a disposer

Service spawns are background by default. `foreground: true` starts immediately but still returns an ID synchronously; callers can inspect or await through the service. `bypassQueue` is intended for integrations that must start immediately. As with tool launches, an active roster primary propagates its stack name, uses a matching child stack when present, falls back to the primary resolution otherwise, and rejects a service request's child `stack` override. `thinking` follows the same rules as the tool argument. Service spawns act for the top-level session; resuming a nested agent through the service is rejected because only the agent that spawned it may resume it.

`SUBAGENT_EVENTS` exports the high-level event channel names: `subagents:created`, `started`, `completed`, `failed`, `resumed`, `compacted`, and `steered`. Ordered `subagents:child:*` session lifecycle events are also emitted for synchronous observers. `SubagentRecord` includes status, invocation, usage, context, compaction, conversation, result/error, and transcript metadata, plus `depth` and, for nested agents, `parentAgentId`. Lifecycle events and persisted `subagents:record` entries carry the same lineage fields.

Only one `WorkspaceProvider` can be registered. Its `prepare()` method may return a worktree, container mount, temporary directory, or remote workspace; its `dispose()` result can append provider-owned text to the child result.

## Settings

Settings are loaded shallowly with project values winning:

1. `$PI_CODING_AGENT_DIR/agent-roster.json` — global defaults, never written by the extension.
2. `<project>/.pi/agent-roster.json` — project overrides written by `/subagents:settings`.

| Setting | Default | Accepted values |
| --- | ---: | --- |
| `maxConcurrent` | `4` | Integer `1–1024` |
| `maxDepth` | `2` | Integer `1–16`; the deepest agent level below the primary |
| `defaultMaxTurns` | Unlimited | Integer `1–10000`; `0` is normalized to unlimited |
| `graceTurns` | Unlimited | Integer `0–1000` |
| `consumedSessionRetentionMinutes` | `10` | Integer `1–20160` |
| `unconsumedSessionRetentionMinutes` | `720` | Integer `1–20160` |
| `abortAllOnInterrupt` | `true` | Boolean |
| `excludedExtensionPackages` | `[]` | Exact Pi package-source strings; manual JSON edit only |

Open `/subagents:settings` to edit the merged current values into the project layer; the global file remains read-only. The exclusion list deliberately has no picker, and an unrelated settings edit preserves a hand-written list.

```json
{
  "maxConcurrent": 3,
  "maxDepth": 2,
  "defaultMaxTurns": 24,
  "graceTurns": 2,
  "consumedSessionRetentionMinutes": 15,
  "unconsumedSessionRetentionMinutes": 720,
  "abortAllOnInterrupt": true,
  "excludedExtensionPackages": ["npm:example-child-tools"]
}
```

An excluded package's extensions are prevented from loading in child sessions by exact source-string match; the user's parent settings are not modified. Malformed files and invalid or unknown fields warn and are ignored field-by-field where possible. Restart Pi after hand-editing settings; interactive changes apply immediately and are persisted to the project file.

The exported `pi-agent-roster/settings` entry point also provides the generic typed `loadLayeredSettings()` helper for other extensions.

## TUI, `Ctrl+O`, and session viewer

The UI is designed to stay useful at both wide and narrow terminal widths:

- Foreground children update their native tool row in place.
- Background children appear in an above-editor tree with state, elapsed time, turns, tool uses, context fill, stack, and model, with the thinking level beside the model when the row has room. Nested agents are indented under the agent that spawned them, and an agent waiting on its own children says how many. The tree is capped and summarizes hidden rows.
- Pi's default `Ctrl+O` binding (`app.tools.expand`) expands or collapses tool output. An expanded subagent row includes task and session IDs, timing, budgets, activity history, and current/final output, with a pointer to the full transcript viewer.
- `/subagents:sessions` opens a searchable picker followed by a read-only overlay that uses up to 90% of the terminal width (at least 120 columns, clamped to the terminal) and 85% of its height. Nested entries name the agent that spawned them. Live sessions stream; released sessions load their JSONL snapshot. The border takes the child's thinking-level color, as Pi's editor does, and carries the agent's name, status, and source. Labeled header rows show the session ID and spawner; the model and stack; the thinking level on a gauge across the levels the model supports, with the model's range and the run's stack `allowed_thinking`; context-window tokens against the model window with a fill bar, free tokens, and compactions; turns, tool uses, and elapsed time; and lifetime input/output/cache-write tokens. The footer keeps a live status strip (status, thinking level, context percentage, turns) beside the scroll position and keys. Narrow panes keep only the thinking, context, and run rows.

Viewer controls are `↑`/`↓` or `j`/`k`, `PgUp`/`PgDn`, `Home`/`End`, and `q`, `Esc`, or `Ctrl+C` to close. Footer hints shorten at narrow widths.

## RPC and headless operation

Pickers (`/agent`, `/stack`, and `/subagents:sessions`) use Pi's RPC-capable `ui.select`, so
RPC clients receive the same choices as the TUI without terminal-only APIs. The background tree
is published as plain string-array widgets, and completion events reach the parent as
model-facing task notifications. When no UI is attached, pickers skip instead of blocking, so
non-interactive runs never hang on a hidden prompt.

## Isolation and security model

Isolation is explicit rather than implied:

- **Conversation:** a child receives no parent messages. `inherit_context` and service equivalents are rejected. Resume sees only the child's transcript plus the new task.
- **Prompt/resources:** children never use Pi's default prompt; prompt templates, themes, and ambient append fragments are disabled. `context_files` independently enables or disables discovered `AGENTS.md`/`CLAUDE.md` files for either child prompt mode.
- **Tools:** flat permissions resolve against built-ins and child-extension tools. `subagent`, `get_subagent_result`, and `steer_subagent` are excluded from every child that may not delegate. A delegating child receives copies supplied by the parent extension, bound to the shared manager, concurrency limit, and depth limits. The roster's own extension copy inside a child session stays inert.
- **Sessions:** every child has its own ID, JSONL transcript, lifecycle, usage accounting, and bounded shutdown.
- **Filesystem:** there is **no filesystem isolation by default**. Children use the parent working directory and run in the same process with the privileges of loaded extensions. Register a `WorkspaceProvider` when worktree, container, temporary-directory, or remote isolation is required.
- **Packages:** `excludedExtensionPackages` can prevent selected package extensions from loading in children without rewriting Pi's real settings.

Do not put secrets or assumptions from the parent chat into agent definitions. Pass only the minimum task context a child needs, and treat child extensions as trusted code.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No agents or managed tools appear | The empty default is intentional. Add an enabled `mode: subagent` or `mode: all` definition, reload, and restart if the tool catalog needs rebuilding. |
| A project agent does not fall back to the global one | Project identity wins even when invalid. Fix or remove the project file and read the `[pi-agent-roster]` diagnostic. |
| A primary cannot delegate | Ensure its `permission` does not deny the managed tools, `allowed_agents` admits at least one enabled child profile, and its `max_depth` is not `0`. |
| A child cannot delegate | Give its definition `max_depth: 1` or more, raise `maxDepth` if the child is already at the deepest level, and check its `permission` and `allowed_agents`. |
| “does not allow thinking” | The requested level is outside the selected stack's `allowed_thinking`. Pick a listed level or omit `thinking` to inherit one. |
| “Model not found” or authentication error | Use `/login`, confirm the model is in Pi's available registry, and use `provider/model` for named stack entries. Failed selection preserves the current profile. |
| A stack disappeared | Run `/stack <agent> auto` to clear the override, or choose `default` (the named go-to profile when defined, otherwise the synthetic fallback); stale overrides otherwise fall back with a warning. |
| “Unknown child tools” | Each exact `permission` key must be built in or registered by an extension that the child actually loads. Check Pi package filters and `excludedExtensionPackages`. |
| Background work stopped on `Esc` | `abortAllOnInterrupt` defaults to `true`. Toggle it in `/subagents:settings`; foreground work still follows the parent interrupt. |
| The child seems unaware of the conversation | This is required isolation. Repeat every necessary fact, path, constraint, and output expectation in `task`. |
| `/subagents:sessions` is empty | Queued work has no child session yet. Only records with a live session or persisted transcript are listed. |
| A result can no longer resume live | The retention sweep may have released the heavy session; resume reconstructs from the child transcript while its record remains available. |
| The extension does not load | Confirm Node `>=22.22.2` and Pi `>=0.84.0 <0.86.0`, then reinstall the package. |

## Provenance

Provenance details, including pinned commits, authors, licenses, retained notices, and path-level source mappings, are recorded in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

## License

[MIT](./LICENSE) © 2026 Christopher Tam. Third-party adaptations remain subject to their retained MIT notices.
