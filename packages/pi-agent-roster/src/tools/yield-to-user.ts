/**
 * yield-to-user.ts — End a blocking tool call when the user queues a message.
 *
 * Pi delivers steering messages only after the current tool calls return, so a
 * tool that blocks on a child would hold the user's message until the child
 * finished. These helpers let a blocking call notice queued messages and
 * return early instead.
 */

/** How often a blocking call re-checks for user messages queued behind it. */
export const PENDING_MESSAGE_POLL_MS = 250;

/** The slice of Pi's ExtensionContext these helpers consult; absent in non-session callers. */
export interface UserMessageContext {
  hasPendingMessages?(): boolean;
}

/** Whether the parent has queued messages; false when the context is unavailable or stale. */
export function hasPendingMessages(ctx: UserMessageContext | undefined): boolean {
  try {
    return ctx?.hasPendingMessages?.() ?? false;
  } catch {
    return false;
  }
}

/**
 * Run `settle` until it resolves, `signal` aborts, or a user message is queued.
 * `settle` receives a signal that fires when the wait should end early; it must
 * resolve promptly once that signal aborts. Returns true only when the wait
 * ended because of a queued user message.
 */
export async function untilSettledOrUserMessage(
  settle: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal | undefined,
  ctx: UserMessageContext | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (hasPendingMessages(ctx)) return true;
  const yieldToUser = new AbortController();
  const timer = setInterval(() => {
    if (hasPendingMessages(ctx)) yieldToUser.abort();
  }, PENDING_MESSAGE_POLL_MS);
  try {
    await settle(signal ? AbortSignal.any([signal, yieldToUser.signal]) : yieldToUser.signal);
  } finally {
    clearInterval(timer);
  }
  return yieldToUser.signal.aborted && !signal?.aborted;
}

/** Resolve when `promise` settles or `signal` aborts, whichever happens first. */
export function settledOrAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      resolve();
    };
    signal.addEventListener("abort", finish, { once: true });
    promise.then(finish, finish);
  });
}
