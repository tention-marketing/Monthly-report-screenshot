/**
 * In-process concurrency primitives. They never replace the database guarantees (unique report identity, versioned
 * updates, row locks), which hold across processes; they bound expensive work (Chromium renders) and avoid duplicate
 * external side effects (Google Drive / Docs writes) from concurrent requests in one API process. Keys are per report
 * or per Drive folder, so unrelated reports never wait for each other.
 */

/** Runs callbacks for the same key one after another; different keys run fully in parallel. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  /** `work` learns whether it had to wait behind earlier work for the same key. */
  async runExclusive<T>(key: string, work: (waited: boolean) => Promise<T>): Promise<T> {
    const waited = this.tails.has(key);
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseNext!: () => void;
    const current = new Promise<void>((resolve) => { releaseNext = resolve; });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try { return await work(waited); }
    finally {
      releaseNext();
      // The map holds only keys with work in flight or queued.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  /** Keys with work in flight or queued (observability and tests). */
  get activeKeys(): number { return this.tails.size; }
}

export class SemaphoreTimeoutError extends Error {
  constructor(readonly waitedMs: number) { super(`Waited ${waitedMs} ms for a free slot.`); this.name = "SemaphoreTimeoutError"; }
}

/** At most `limit` holders at once; the rest wait in FIFO order, each for at most `timeoutMs`. */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<{ grant: () => void; timer: ReturnType<typeof setTimeout> | null }> = [];
  private peakQueue = 0;
  private peakActive = 0;

  constructor(readonly limit: number, private readonly timeoutMs: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Semaphore limit must be a positive integer.");
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try { return await work(); } finally { this.releaseSlot(); }
  }

  get stats(): { active: number; queued: number; limit: number; peakActive: number; peakQueued: number } {
    return { active: this.active, queued: this.waiters.length, limit: this.limit, peakActive: this.peakActive, peakQueued: this.peakQueue };
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) { this.active += 1; this.peakActive = Math.max(this.peakActive, this.active); return Promise.resolve(); }
    const started = Date.now();
    return new Promise<void>((resolve, reject) => {
      const waiter: { grant: () => void; timer: ReturnType<typeof setTimeout> | null } = { grant: () => { if (waiter.timer) clearTimeout(waiter.timer); resolve(); }, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new SemaphoreTimeoutError(Date.now() - started));
      }, this.timeoutMs);
      this.waiters.push(waiter);
      this.peakQueue = Math.max(this.peakQueue, this.waiters.length);
    });
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    // The slot passes straight to the next waiter (active count unchanged), so no request can jump the queue.
    if (next) next.grant();
    else this.active -= 1;
  }
}

/** A positive integer from the environment, else the default. */
export function positiveIntegerSetting(environment: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const value = Number(environment[key]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
