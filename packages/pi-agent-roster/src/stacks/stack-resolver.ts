import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { type ModelRegistry, resolveModel } from "../session/model-resolver.ts";
import type { AgentConfig, ThinkingLevel } from "../types.ts";

const DEFAULT_STACK = "default";
const THINKING_ORDER: ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

export interface StackFallbackNotice {
  kind: "stale-session-override";
  requested: string;
  selected: string;
  message: string;
}

export interface ResolveAgentStackOptions {
  agent: AgentConfig;
  registry: ModelRegistry;
  runtimeModel?: Model<Api> | undefined;
  runtimeThinking?: ThinkingLevel | undefined;
  explicitStack?: string | undefined;
  sessionOverride?: string | undefined;
  /** Legacy one-off invocation override, applied after profile selection. */
  model?: string | undefined;
  /** Legacy one-off invocation override, applied after profile selection. */
  thinking?: ThinkingLevel | undefined;
}

export interface ResolvedAgentStack {
  stack: string;
  model: Model<Api> | undefined;
  modelName?: string | undefined;
  thinking?: ThinkingLevel | undefined;
  /** The selected stack's `allowed_thinking`, when it restricts callers. */
  allowedThinking?: readonly ThinkingLevel[] | undefined;
  /** The selected stack's `thinking_guidance`. */
  thinkingGuidance?: string | undefined;
  notice?: StackFallbackNotice | undefined;
}

export type AgentStackResolution =
  | { ok: true; value: ResolvedAgentStack }
  | { ok: false; error: string };

/** Resolve one agent's local stack without consulting or mutating any global stack store. */
export function resolveAgentStack(options: ResolveAgentStackOptions): AgentStackResolution {
  const { agent } = options;
  if (agent.enabled === false) {
    return { ok: false, error: `Agent ${JSON.stringify(agent.name)} is disabled.` };
  }
  const explicit = clean(options.explicitStack);
  const override = clean(options.sessionOverride);
  let selected: string;
  let notice: StackFallbackNotice | undefined;

  if (explicit) {
    const canonical = resolveStackName(agent, explicit);
    if (!canonical) return unknownStack(agent, explicit, "explicit stack");
    selected = canonical;
  } else if (override) {
    const canonical = resolveStackName(agent, override);
    if (canonical) {
      selected = canonical;
    } else {
      selected = configuredDefault(agent);
      notice = {
        kind: "stale-session-override",
        requested: override,
        selected,
        message: `Stack ${JSON.stringify(override)} no longer exists for agent ${JSON.stringify(agent.name)}; using ${JSON.stringify(selected)}.`,
      };
    }
  } else {
    selected = configuredDefault(agent);
  }

  const syntheticThinking = agent.thinking ?? options.runtimeThinking;
  const named = findProfile(agent, selected);
  // `default` may be either a named profile or the synthetic agent/runtime fallback.
  // Schema validation normally guarantees every other selected stack exists.
  if (selected !== DEFAULT_STACK && !named) return unknownStack(agent, selected, "selected stack");

  const modelInput = clean(options.model) ?? named?.model ?? clean(agent.model);
  let model = options.runtimeModel;
  if (modelInput) {
    const resolution = resolveModel(modelInput, options.registry);
    if (typeof resolution === "string") {
      return {
        ok: false,
        error: `Agent ${JSON.stringify(agent.name)} stack ${JSON.stringify(selected)}: ${resolution}`,
      };
    }
    model = resolution;
  }

  const allowedThinking = named?.allowedThinking;
  const thinkingResolution = resolveThinking({
    agent,
    stack: selected,
    allowed: allowedThinking,
    model,
    requested: options.thinking,
    inherited: named?.thinking ?? syntheticThinking,
  });
  if (!thinkingResolution.ok) return thinkingResolution;
  const thinking = thinkingResolution.thinking;
  return {
    ok: true,
    value: {
      stack: selected,
      model,
      ...(model ? { modelName: `${model.provider}/${model.id}` } : {}),
      ...(thinking ? { thinking } : {}),
      ...(allowedThinking ? { allowedThinking } : {}),
      ...(named?.thinkingGuidance ? { thinkingGuidance: named.thinkingGuidance } : {}),
      ...(notice ? { notice } : {}),
    },
  };
}

/** Session-only override storage keyed by stable agent identity. */
export class AgentStackOverrides {
  private readonly selections = new Map<string, string>();

  get(agent: AgentConfig): string | undefined {
    return this.selections.get(identity(agent));
  }

  set(agent: AgentConfig, stack: string): void {
    const value = clean(stack);
    if (!value) throw new Error("stack must be non-empty");
    this.selections.set(identity(agent), value);
  }

  clear(agent: AgentConfig): void {
    this.selections.delete(identity(agent));
  }

  reset(): void {
    this.selections.clear();
  }
}

export type ThinkingResolution =
  | { ok: true; thinking: ThinkingLevel | undefined }
  | { ok: false; error: string };

export interface ResolveThinkingOptions {
  agent: AgentConfig;
  /** The stack whose `allowed_thinking` applies; named in errors. */
  stack: string;
  allowed: readonly ThinkingLevel[] | undefined;
  model: Model<Api> | undefined;
  /** A level the caller asked for; it must be in `allowed`. */
  requested?: ThinkingLevel | undefined;
  /** The level a stack, the agent, or the delegator supplies when none is requested. */
  inherited?: ThinkingLevel | undefined;
}

/**
 * Resolve a child's thinking level within its stack's `allowed_thinking` list
 * and the model's supported levels. An explicit request outside the list is an
 * error; an inherited level snaps to the nearest allowed level, preferring lower.
 */
export function resolveThinking(options: ResolveThinkingOptions): ThinkingResolution {
  const { agent, model, requested, allowed } = options;
  const label = `Agent ${JSON.stringify(agent.name)} stack ${JSON.stringify(options.stack)}`;
  if (requested && allowed && !allowed.includes(requested)) {
    return {
      ok: false,
      error: `${label} does not allow thinking ${JSON.stringify(requested)}. Allowed thinking levels: ${allowed.join(", ")}.`,
    };
  }
  const level = requested ?? options.inherited;
  if (!allowed) return { ok: true, thinking: clampThinking(level, model) };

  const candidates = model
    ? allowed.filter((item) => supportedThinking(model).includes(item))
    : allowed;
  if (candidates.length === 0) {
    return {
      ok: false,
      error: `${label} allows thinking levels ${allowed.join(", ")}, but model ${model ? `${model.provider}/${model.id}` : "none"} supports none of them.`,
    };
  }
  return { ok: true, thinking: nearestLevel(level, candidates) };
}

export function clampThinking(
  thinking: ThinkingLevel | undefined,
  model: Model<Api> | undefined,
): ThinkingLevel | undefined {
  if (!thinking || !model) return thinking;
  const supported = supportedThinking(model);
  if (supported.length === 0) return undefined;
  return nearestLevel(thinking, supported);
}

/** The thinking levels `model` supports, lowest first, without "off". */
export function supportedThinking(model: Model<Api>): ThinkingLevel[] {
  return getSupportedThinkingLevels(model).filter(
    (level): level is ThinkingLevel => level !== "off",
  );
}

/** The candidate equal to or nearest below `level`, else the lowest candidate. */
function nearestLevel(
  level: ThinkingLevel | undefined,
  candidates: readonly ThinkingLevel[],
): ThinkingLevel | undefined {
  const ordered = [...candidates].sort(
    (a, b) => THINKING_ORDER.indexOf(a) - THINKING_ORDER.indexOf(b),
  );
  if (!level) return ordered[0];
  const index = THINKING_ORDER.indexOf(level);
  const lower = ordered.filter((candidate) => THINKING_ORDER.indexOf(candidate) <= index);
  return lower.at(-1) ?? ordered[0];
}

/** A stack's limit on, and advice for, the thinking level callers pick. */
export interface StackThinking {
  allowedThinking?: readonly ThinkingLevel[] | undefined;
  thinkingGuidance?: string | undefined;
}

/** The propagated stack name and the delegator's own limit and advice, used on fallback. */
export interface PropagatedStackThinking {
  stack: string;
  fallbackAllowedThinking?: readonly ThinkingLevel[] | undefined;
  fallbackThinkingGuidance?: string | undefined;
}

/**
 * The thinking limit and advice a new `agent` child runs under: its stack matching the
 * propagated name, else the delegator's, else the stack it selects when nothing overrides it.
 */
export function childStackThinking(
  agent: AgentConfig,
  propagated: PropagatedStackThinking | undefined,
): StackThinking {
  const profile = propagated
    ? findProfile(agent, propagated.stack)
    : findProfile(agent, configuredDefault(agent));
  if (profile || !propagated) {
    return {
      allowedThinking: profile?.allowedThinking,
      thinkingGuidance: profile?.thinkingGuidance,
    };
  }
  return {
    allowedThinking: propagated.fallbackAllowedThinking,
    thinkingGuidance: propagated.fallbackThinkingGuidance,
  };
}

function configuredDefault(agent: AgentConfig): string {
  if (!agent.defaultStack || normalize(agent.defaultStack) === DEFAULT_STACK) return DEFAULT_STACK;
  return resolveStackName(agent, agent.defaultStack) ?? DEFAULT_STACK;
}

function resolveStackName(agent: AgentConfig, wanted: string): string | undefined {
  const entry = [...(agent.stacks?.keys() ?? [])].find(
    (name) => normalize(name) === normalize(wanted),
  );
  if (entry) return entry;
  return normalize(wanted) === DEFAULT_STACK ? DEFAULT_STACK : undefined;
}

function findProfile(agent: AgentConfig, name: string) {
  const canonical = [...(agent.stacks?.keys() ?? [])].find(
    (stack) => normalize(stack) === normalize(name),
  );
  return canonical ? agent.stacks?.get(canonical) : undefined;
}

function unknownStack(agent: AgentConfig, selected: string, context: string): AgentStackResolution {
  const named = [...(agent.stacks?.keys() ?? [])];
  const available = [
    ...(named.some((name) => normalize(name) === DEFAULT_STACK) ? [] : [DEFAULT_STACK]),
    ...named,
  ].join(", ");
  return {
    ok: false,
    error: `Unknown ${context} ${JSON.stringify(selected)} for agent ${JSON.stringify(agent.name)}. Available stacks: ${available}`,
  };
}

function identity(agent: AgentConfig): string {
  return agent.id ?? normalize(agent.name);
}

function clean(value: string | undefined): string | undefined {
  const result = value?.trim();
  return result || undefined;
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}
