/**
 * The status card's state: the stored last result plus whether a sync is running right now.
 *
 * Every change calls `onChange`, so the card re-renders as a sync starts and ends instead of
 * waiting to be reopened.
 */

import { parseStatus, type Status } from './state.js';

export interface StatusStore {
  get(): string;
  set(text: string): Promise<void>;
}

export interface StatusView extends Status {
  readonly syncing: boolean;
  readonly note: string;
}

export class StatusBoard {
  readonly #store: StatusStore;
  readonly #now: () => number;
  #syncing = false;
  #note = '';
  onChange: () => void = () => undefined;

  constructor(store: StatusStore, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  get syncing(): boolean {
    return this.#syncing;
  }

  view(): StatusView {
    return { ...parseStatus(this.#store.get()), syncing: this.#syncing, note: this.#note };
  }

  setSyncing(syncing: boolean): void {
    this.#syncing = syncing;
    this.onChange();
  }

  /** Runs `work` with the syncing flag set, clearing it on every exit: return, throw or abort. */
  async whileSyncing(work: () => Promise<void>): Promise<void> {
    this.setSyncing(true);
    try {
      await work();
    } finally {
      this.setSyncing(false);
    }
  }

  setNote(note: string): void {
    this.#note = note;
    this.onChange();
  }

  /** Stores a finished sync's result; an empty `error` clears the last one. */
  async record(sent: number, error: string): Promise<void> {
    const previous = parseStatus(this.#store.get());
    const status: Status = { lastSyncAt: this.#now(), totalSent: previous.totalSent + sent, lastError: error };
    await this.#store.set(JSON.stringify(status));
    this.onChange();
  }
}
