/**
 * Debounced, coalesced, single-flight runs.
 *
 * Triggers arrive in bursts (a full instance, friends coming online), and VRCNext writes its row
 * a moment after the event that announced it. Each trigger restarts a short wait, a burst never
 * postpones a run past `maxWaitMs`, and a trigger during a run queues exactly one more.
 */

export interface Timers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
}

export class Scheduler {
  readonly #run: () => Promise<void>;
  readonly #timers: Timers;
  readonly #delayMs: number;
  readonly #maxWaitMs: number;
  #handle: unknown;
  #firstAt: number | undefined;
  #running = false;
  #again = false;
  #stopped = false;

  constructor(run: () => Promise<void>, timers: Timers, options: { delayMs: number; maxWaitMs: number }) {
    this.#run = run;
    this.#timers = timers;
    this.#delayMs = options.delayMs;
    this.#maxWaitMs = options.maxWaitMs;
  }

  /** Asks for a run soon. */
  trigger(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    const now = this.#timers.now();
    this.#firstAt ??= now;
    if (this.#handle !== undefined) this.#timers.clear(this.#handle);
    const wait = Math.max(0, Math.min(this.#delayMs, this.#firstAt + this.#maxWaitMs - now));
    this.#handle = this.#timers.set(() => { void this.#fire(); }, wait);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#handle !== undefined) this.#timers.clear(this.#handle);
    this.#handle = undefined;
  }

  async #fire(): Promise<void> {
    this.#handle = undefined;
    this.#firstAt = undefined;
    this.#running = true;
    try {
      await this.#run();
    } finally {
      this.#running = false;
    }
    if (this.#again) {
      this.#again = false;
      this.trigger();
    }
  }
}
