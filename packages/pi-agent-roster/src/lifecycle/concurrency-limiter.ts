/**
 * FIFO admission state for background child IDs.
 *
 * An admitted child that blocks on its own children can suspend its slot and
 * later reacquire one. Reacquiring children go ahead of never-started ones, so
 * work already in progress finishes before new work starts.
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly pending: string[] = [];
  private readonly admitted = new Set<string>();
  private readonly suspended = new Set<string>();
  private readonly reacquiring: Array<{ id: string; resolve: () => void }> = [];
  private readonly settlements = new Map<
    string,
    { promise: Promise<void>; resolve: () => void; reject: (reason?: unknown) => void }
  >();

  constructor(private readonly getLimit: () => number) {}

  /** Queue an ID. The returned promise settles when the admitted run settles or is dropped. */
  schedule(id: string): Promise<void> {
    if (this.settlements.has(id)) throw new Error(`Child ${id} is already scheduled`);
    const settlement = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid
    this.pending.push(id);
    this.settlements.set(id, settlement);
    return settlement.promise;
  }

  /**
   * Grant free slots, first to suspended children reacquiring one that
   * `canReacquire` accepts, then to queued IDs in FIFO order. Returns only the
   * newly admitted queued IDs.
   */
  admit(canReacquire: (id: string) => boolean = () => true): string[] {
    const admitted: string[] = [];
    while (this.active < this.getLimit()) {
      const index = this.reacquiring.findIndex((entry) => canReacquire(entry.id));
      const reacquire = index === -1 ? undefined : this.reacquiring.splice(index, 1)[0];
      if (reacquire) {
        this.suspended.delete(reacquire.id);
        this.active++;
        reacquire.resolve();
        continue;
      }
      const id = this.pending.shift();
      if (id === undefined) break;
      this.active++;
      this.admitted.add(id);
      admitted.push(id);
    }
    return admitted;
  }

  /** Free an admitted ID's slot while it waits, without settling it. */
  suspend(id: string): boolean {
    if (!this.admitted.has(id) || this.suspended.has(id)) return false;
    this.suspended.add(id);
    this.active--;
    return true;
  }

  isSuspended(id: string): boolean {
    return this.suspended.has(id);
  }

  /**
   * Ask for a slot back for a suspended ID. Resolves once `admit()` grants
   * one; call `admit()` afterwards so a free slot is granted promptly.
   */
  reacquire(id: string): Promise<void> {
    if (!this.suspended.has(id)) return Promise.resolve();
    return new Promise((resolve) => this.reacquiring.push({ id, resolve }));
  }

  /** Settle an admitted ID and release its slot. */
  settle(id: string, error?: unknown): void {
    if (!this.admitted.delete(id)) return;
    const settlement = this.settlements.get(id);
    this.settlements.delete(id);
    if (this.suspended.delete(id)) this.cancelReacquire(id);
    else this.active--;
    if (error === undefined) settlement?.resolve();
    else settlement?.reject(error);
  }

  /** Remove an unadmitted ID and resolve its queue handle. */
  cancel(id: string): boolean {
    const index = this.pending.indexOf(id);
    if (index === -1) return false;
    this.pending.splice(index, 1);
    const settlement = this.settlements.get(id);
    this.settlements.delete(id);
    settlement?.resolve();
    return true;
  }

  /** Drop all IDs that have not been admitted, resolving their wait handles. */
  clear(): void {
    for (const id of this.pending.splice(0)) {
      const settlement = this.settlements.get(id);
      this.settlements.delete(id);
      settlement?.resolve();
    }
  }

  /**
   * Withdraw a reacquire request without granting a slot, so a stopped child
   * can unwind; the ID stays suspended until it settles.
   */
  cancelReacquire(id: string): void {
    for (let index = this.reacquiring.length - 1; index >= 0; index--) {
      const entry = this.reacquiring[index];
      if (entry?.id !== id) continue;
      this.reacquiring.splice(index, 1);
      entry.resolve();
    }
  }
}
