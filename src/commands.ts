/**
 * Lookups the seenbook server asks for.
 *
 * Opening a person's page in seenbook asks every client on that person's platforms to look the
 * account up again. `ctx.http.fetch` goes through the bridge, which hands back a whole response
 * after at most 30 s, so seenbook's Server-Sent Events stream cannot be read from a plugin; this
 * client polls `GET /api/v1/commands` instead, the fallback seenbook keeps for such clients. The
 * answer is not a reply but an ordinary event batch with the account's current profile.
 */

import type { Timers } from './scheduler.js';

/** The platform this client answers for; commands about other platforms are ignored. */
export const PLATFORM = 'vrchat';

/** seenbook counts a poller as connected for 5 minutes, and suggests polling about this often. */
export const POLL_MS = 30_000;
/** The longest wait between polls while the server keeps failing. */
export const MAX_BACKOFF_MS = 5 * 60_000;
/** The same account is looked up at most this often, however often seenbook asks. */
export const ACCOUNT_GUARD_MS = 10 * 60_000;
/** Lookups go out at least this far apart, so a burst of page views stays gentle on VRChat. */
export const LOOKUP_SPACING_MS = 3_000;
/** Command ids remembered for deduplication. */
const SEEN_IDS = 500;
const MAX_ID = 200;

/** A `lookup_account` command for a VRChat account. */
export interface LookupCommand {
  readonly id: string;
  readonly userId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID;

/** The VRChat lookups in seenbook's answer; anything else, or malformed, is left out. */
export function parseCommands(value: unknown): LookupCommand[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((command: unknown) => {
    if (!isRecord(command) || command['type'] !== 'lookup_account' || !isId(command['id'])) return [];
    const account = command['account'];
    if (!isRecord(account) || account['platform'] !== PLATFORM) return [];
    const userId = account['id'];
    return isId(userId) && userId.startsWith('usr_') ? [{ id: command['id'], userId }] : [];
  });
}

/** How one poll ended. `auth` stops polling until the connection settings change. */
export type PollOutcome =
  | { readonly kind: 'ok'; readonly commands: readonly LookupCommand[] }
  | { readonly kind: 'auth' | 'retry'; readonly error: string };

/** Classifies seenbook's answer to `GET /api/v1/commands`. */
export async function readCommands(response: Response): Promise<PollOutcome> {
  const body = await response.text().catch(() => '');
  if (response.status === 401 || response.status === 403) {
    return { kind: 'auth', error: `The server refused the token (${String(response.status)}).` };
  }
  if (!response.ok) return { kind: 'retry', error: `The server answered ${String(response.status)}: ${body.slice(0, 300)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) return { kind: 'retry', error: 'The server answered, but not with a list of commands; is it an older seenbook?' };
  return { kind: 'ok', commands: parseCommands(parsed) };
}

export interface LookupDeps {
  /** Looks one account up and sends what was found. */
  lookup(userId: string): Promise<void>;
  /** Rejects when the plugin stops. */
  sleep(ms: number): Promise<void>;
  now(): number;
  warn(message: string, error: unknown): void;
}

/**
 * The lookups waiting to run, one at a time: deduplicated by command id, each account at most
 * once per {@link ACCOUNT_GUARD_MS}, and {@link LOOKUP_SPACING_MS} apart.
 */
export class Lookups {
  readonly #deps: LookupDeps;
  readonly #seen = new Set<string>();
  readonly #lastAsked = new Map<string, number>();
  #queue: string[] = [];
  #running = false;
  #lastStart = Number.NEGATIVE_INFINITY;

  constructor(deps: LookupDeps) {
    this.#deps = deps;
  }

  add(commands: readonly LookupCommand[]): void {
    const now = this.#deps.now();
    for (const { id, userId } of commands) {
      if (this.#seen.has(id)) continue;
      this.#seen.add(id);
      const last = this.#lastAsked.get(userId);
      if ((last !== undefined && now - last < ACCOUNT_GUARD_MS) || this.#queue.includes(userId)) continue;
      this.#lastAsked.set(userId, now);
      this.#queue.push(userId);
    }
    for (const id of this.#seen) {
      if (this.#seen.size <= SEEN_IDS) break;
      this.#seen.delete(id);
    }
    for (const [userId, at] of this.#lastAsked) if (now - at >= ACCOUNT_GUARD_MS) this.#lastAsked.delete(userId);
    void this.#drain();
  }

  async #drain(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      for (let userId = this.#queue.shift(); userId !== undefined; userId = this.#queue.shift()) {
        const wait = this.#lastStart + LOOKUP_SPACING_MS - this.#deps.now();
        if (wait > 0) await this.#deps.sleep(wait);
        this.#lastStart = this.#deps.now();
        try {
          await this.#deps.lookup(userId);
        } catch (error) {
          this.#deps.warn(`Looking up ${userId} failed.`, error);
        }
      }
    } catch {
      // Only the sleep rejects, when the plugin stops; what is still queued goes with it.
      this.#queue = [];
    } finally {
      this.#running = false;
    }
  }
}

export interface PollerDeps {
  poll(): Promise<PollOutcome>;
  handle(commands: readonly LookupCommand[]): void;
  warn(message: string): void;
}

/**
 * Polls every {@link POLL_MS} while started; after a failure the wait doubles up to
 * {@link MAX_BACKOFF_MS}, and a refused token stops it until the next {@link start}.
 */
export class CommandPoller {
  readonly #deps: PollerDeps;
  readonly #timers: Timers;
  #handle: unknown;
  /** Bumped by start and stop, so a poll still in flight from before does not schedule another. */
  #generation = 0;
  #delay = POLL_MS;

  constructor(deps: PollerDeps, timers: Timers) {
    this.#deps = deps;
    this.#timers = timers;
  }

  start(): void {
    this.stop();
    this.#delay = POLL_MS;
    this.#schedule(0);
  }

  stop(): void {
    this.#generation++;
    if (this.#handle !== undefined) this.#timers.clear(this.#handle);
    this.#handle = undefined;
  }

  #schedule(ms: number): void {
    const generation = this.#generation;
    this.#handle = this.#timers.set(() => { void this.#tick(generation); }, ms);
  }

  async #tick(generation: number): Promise<void> {
    this.#handle = undefined;
    let outcome: PollOutcome;
    try {
      outcome = await this.#deps.poll();
    } catch (error) {
      outcome = { kind: 'retry', error: `Could not reach the server: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (generation !== this.#generation) return;
    switch (outcome.kind) {
      case 'ok':
        this.#delay = POLL_MS;
        this.#deps.handle(outcome.commands);
        break;
      case 'auth':
        this.#deps.warn(`Lookups stopped: ${outcome.error}`);
        return;
      case 'retry':
        this.#delay = Math.min(this.#delay * 2, MAX_BACKOFF_MS);
        this.#deps.warn(`Checking for lookups failed (${outcome.error}); next try in ${String(Math.round(this.#delay / 1000))} s.`);
        break;
    }
    this.#schedule(this.#delay);
  }
}
