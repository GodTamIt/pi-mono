/**
 * child-marker.ts — Tell this extension's child-session copies apart from the parent's.
 *
 * Child sessions load the same extensions as the parent, including this one.
 * That copy must stay inert: it would otherwise publish its own service over
 * the parent's and delete it again when the child shuts down. The parent gives
 * each child loader its own event bus that answers a synchronous probe.
 */

const CHILD_SESSION_PROBE = "pi-agent-roster:child-session-probe";

interface ProbeBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

/** Make `bus` identify the session that loads extensions on it as a roster child. */
export function markChildEventBus<T extends ProbeBus>(bus: T): T {
  bus.on(CHILD_SESSION_PROBE, (probe) => {
    if (probe && typeof probe === "object") (probe as { child?: boolean }).child = true;
  });
  return bus;
}

/** Whether this extension instance was loaded into a child session the roster created. */
export function isRosterChildSession(events: Pick<ProbeBus, "emit"> | undefined): boolean {
  if (typeof events?.emit !== "function") return false;
  const probe = { child: false };
  events.emit(CHILD_SESSION_PROBE, probe);
  return probe.child;
}
