import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { SubagentLineage } from "../delegation/scope.ts";
import type { ChildRuntimeBaseline } from "../lifecycle/child-runtime-baseline.ts";
import type { AgentSpawnConfig } from "../lifecycle/subagent-manager.ts";
import type { ParentSessionInfo, Subagent } from "../types.ts";
import { type AgentDetails, describeActivity, formatMs } from "../ui/display.ts";
import { SPINNER } from "../ui/glyphs.ts";
import { buildDetails, formatLifetimeTokens, getStatusNote, textResult } from "./helpers.ts";
import type { ResolvedSpawnConfig } from "./spawn-config.ts";
import {
  settledOrAborted,
  type UserMessageContext,
  untilSettledOrUserMessage,
} from "./yield-to-user.ts";

/** Narrow manager interface for the foreground runner. */
export interface ForegroundManagerDeps {
  spawnForeground(
    baseline: ChildRuntimeBaseline,
    type: string,
    task: string,
    opts: Omit<AgentSpawnConfig, "isBackground">,
  ): Subagent;
}

/** All values the foreground runner needs beyond the resolved config. */
export interface ForegroundParams {
  config: ResolvedSpawnConfig;
  baseline: ChildRuntimeBaseline;
  parentSession: ParentSessionInfo;
  lineage?: SubagentLineage | undefined;
}

/**
 * Run an agent synchronously in the foreground, streaming spinner updates.
 * Owns: spinner interval, streaming onUpdate callbacks, cleanup, and result formatting.
 *
 * When the user queues a message while the child runs, the child is handed to
 * the background and the call returns at once: Pi delivers that message only
 * after this tool returns, and the child's completion is announced later.
 */
export async function runForeground(
  manager: ForegroundManagerDeps,
  params: ForegroundParams,
  signal: AbortSignal | undefined,
  onUpdate: ((update: AgentToolResult<AgentDetails>) => void) | undefined,
  ctx?: UserMessageContext | undefined,
) {
  const { identity, execution, presentation } = params.config;
  let spinnerFrame = 0;
  const startedAt = Date.now();

  let recordRef: Subagent | undefined;

  const streamUpdate = () => {
    const toolUses = recordRef?.toolUses ?? 0;
    const status = recordRef?.status ?? "running";
    const active = status === "queued" || status === "running";
    const details: AgentDetails = {
      ...presentation.detailBase,
      toolUses,
      tokens: recordRef ? formatLifetimeTokens(recordRef) : "",
      // Read activity off the record; fall back to safe defaults before onSessionCreated fires
      turnCount: recordRef?.turnCount ?? 1,
      maxTurns: recordRef?.maxTurns ?? execution.effectiveMaxTurns,
      contextPercent: recordRef?.getContextPercent() ?? null,
      durationMs: recordRef
        ? (recordRef.completedAt ?? Date.now()) - recordRef.startedAt
        : Date.now() - startedAt,
      status,
      agentId: recordRef?.id,
      childSessionId: recordRef?.childSessionId,
      activity: active
        ? describeActivity(recordRef?.activeTools ?? new Map(), recordRef?.responseText ?? "")
        : undefined,
      spinnerFrame: spinnerFrame % SPINNER.length,
    };
    onUpdate?.({
      content: [{ type: "text", text: `${toolUses} tool uses...` }],
      details,
    });
  };

  // Animate spinner at ~80ms (smooth rotation through 10 braille frames)
  const spinnerInterval = setInterval(() => {
    spinnerFrame++;
    streamUpdate();
    // Stream one settled snapshot, then stop ticking while spawnAndWait unwinds.
    if (recordRef && recordRef.status !== "queued" && recordRef.status !== "running") {
      clearInterval(spinnerInterval);
    }
  }, 80);

  streamUpdate();

  let record: Subagent;
  try {
    record = manager.spawnForeground(params.baseline, identity.subagentType, execution.task, {
      description: execution.description,
      model: execution.model,
      maxTurns: execution.effectiveMaxTurns,
      graceTurns: execution.effectiveGraceTurns,
      thinkingLevel: execution.thinking,
      invocation: execution.agentInvocation,
      signal,
      parentSession: params.parentSession,
      lineage: params.lineage,
      observer: {
        onSessionCreated: (agent) => {
          recordRef = agent;
        },
      },
    });
  } catch (err) {
    clearInterval(spinnerInterval);
    return textResult(err instanceof Error ? err.message : String(err));
  }

  // The parent signal reaches the child directly, so it is not raced here: an
  // interrupt aborts the child and the run promise settles on its own.
  const run = record.promise ?? Promise.resolve();
  const yielded = await untilSettledOrUserMessage(
    (waitSignal) => settledOrAborted(run, waitSignal),
    undefined,
    ctx,
  );
  clearInterval(spinnerInterval);

  if (yielded && record.moveToBackground()) {
    return backgroundHandoffResult(record, params);
  }
  await run;

  // Foreground-return delivery edge: the result is handed back in this tool
  // result, so the outcome is collected. Mark it consumed.
  record.markConsumed();

  const tokenText = formatLifetimeTokens(record);
  const details = buildDetails(presentation.detailBase, record, { tokens: tokenText });

  const fallbackNote = identity.fellBack
    ? `Note: Unknown agent type "${identity.rawType}" — using general-purpose.\n\n`
    : "";

  if (record.status === "error") {
    return textResult(`${fallbackNote}Agent failed: ${record.error}`, details);
  }

  const durationMs = (record.completedAt ?? Date.now()) - record.startedAt;
  const statsParts = [`${record.toolUses} tool uses`];
  if (tokenText) statsParts.push(tokenText);
  return textResult(
    `${fallbackNote}Agent completed in ${formatMs(durationMs)} (${statsParts.join(", ")})${getStatusNote(record.status)}.\n\n` +
      (record.result?.trim() ?? "No output."),
    details,
  );
}

/** The tool result for a child handed to the background mid-run. */
function backgroundHandoffResult(record: Subagent, params: ForegroundParams) {
  const { identity, execution, presentation } = params.config;
  // A delegating child is interrupted by its spawner's steer, not by a user.
  const nested = params.lineage?.ownerId !== undefined;
  return textResult(
    (nested
      ? `Agent moved to background because you were sent a steering message.\n`
      : `Agent moved to background because the user sent a message.\n`) +
      `Agent ID: ${record.id}\n` +
      `Type: ${identity.displayName}\n` +
      `Description: ${execution.description}\n` +
      (record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
      (nested
        ? `\nThe agent is still running. Handle the message now; its result is delivered to ` +
          `you before your run ends.\n`
        : `\nThe agent is still running. Respond to the user now; you will be notified ` +
          `automatically when this agent completes.\n`) +
      `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.\n` +
      `Do not duplicate this agent's work.`,
    buildDetails({ ...presentation.detailBase, isBackground: true }, record, {
      agentId: record.id,
    }),
  );
}
