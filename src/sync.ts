/**
 * One sync: every enabled source, page by page from its high-water mark, sent in batches.
 *
 * A mark moves only after every batch of its page was answered 2xx, and is saved at once, so a
 * failure or a disabled plugin resumes where the last confirmed page ended. A page sent twice is
 * harmless: event ids are derived from the source rows and seenbook ignores a repeated id.
 */

import type { SqlRow, SqlValue } from '@vrcnext/plugin-api';

import type { ObserverInput, SeenbookEvent } from './seenbook.js';
import { batches, type PostOutcome } from './send.js';
import {
  eventRow, FRIEND_EVENTS, friendEvent, type Mark, markOf, MEETINGS, NOTIFICATIONS, PAGE_ROWS, pageParams,
  playerEvents, playersSql, snapshot, SNAPSHOTS, VISITS,
} from './sources.js';
import { Collapser, Emitter } from './vrchat.js';

export const SOURCES = ['friends', 'meetings', 'notifications', 'profiles', 'players'] as const;
export type SourceName = (typeof SOURCES)[number];

/** Where each source stands. `players` re-reads from `visits`, the visit before the newest. */
export interface Marks {
  readonly friends: Mark;
  readonly meetings: Mark;
  readonly notifications: Mark;
  readonly profiles: Mark;
  readonly visits: Mark;
  /** The newest join or leave sent. */
  readonly presenceAt: number;
}

/** Visits per page: each pulls in its players, and the bridge caps a result at 10 000 rows. */
export const VISIT_PAGE = 40;

/**
 * How far back a join or leave may be and still be sent. VRCNext writes the leaves of the last
 * instance around when the next one starts, possibly after a sync already sent its joins.
 */
export const LATE_MS = 10 * 60_000;

/** How far back "start from now" looks for the visit still in progress. */
export const OPEN_VISIT_MS = 24 * 60 * 60_000;

export type StartFrom = 'now' | 'everything';

export function initialMarks(startFrom: StartFrom, now: number): Marks {
  const at = startFrom === 'now' ? now : 0;
  const mark = { at, key: '' };
  return {
    friends: mark, meetings: mark, notifications: mark, profiles: mark,
    visits: { at: startFrom === 'now' ? now - OPEN_VISIT_MS : 0, key: '' },
    presenceAt: at,
  };
}

export interface SyncDeps {
  rows(sql: string, params: readonly SqlValue[]): Promise<readonly SqlRow[]>;
  /** Posts one request body, retries included. */
  send(body: string): Promise<PostOutcome>;
  saveMarks(marks: Marks): Promise<void>;
  warn(message: string): void;
}

export interface SyncReport {
  sent: number;
  duplicates: number;
  rejected: number;
  /** Why the sync stopped early; `auth` means the token was refused. */
  error?: { readonly kind: 'auth' | 'failed' | 'retry'; readonly message: string };
  /** The plugin was deactivated mid-sync; neither a success nor an error. */
  stopped?: boolean;
}

type Mapper = (emit: Emitter, row: SqlRow, self: string) => readonly SeenbookEvent[];

const TABLES: readonly { readonly name: Exclude<SourceName, 'players'>; readonly sql: string; readonly map: Mapper }[] = [
  { name: 'friends', sql: FRIEND_EVENTS, map: friendEvent },
  { name: 'meetings', sql: MEETINGS, map: eventRow },
  { name: 'notifications', sql: NOTIFICATIONS, map: eventRow },
  { name: 'profiles', sql: SNAPSHOTS, map: (_emit, row, self) => { const e = snapshot(row, self); return e === null ? [] : [e]; } },
];

export class Sync {
  readonly #deps: SyncDeps;
  readonly #observer: ObserverInput;
  readonly #emit = new Emitter(new Collapser());
  readonly report: SyncReport = { sent: 0, duplicates: 0, rejected: 0 };
  readonly #recent: Map<string, number>;
  #marks: Marks;

  /**
   * `recent` holds the joins and leaves sent within {@link LATE_MS}, by id, so the grace period that
   * catches late leaves does not send the others again. Pass the same map to every sync; after a
   * reload it starts empty and the server drops the few repeats by id.
   */
  constructor(deps: SyncDeps, observer: ObserverInput, marks: Marks, recent = new Map<string, number>()) {
    this.#deps = deps;
    this.#observer = observer;
    this.#marks = marks;
    this.#recent = recent;
  }

  get marks(): Marks {
    return this.#marks;
  }

  /** Runs every enabled source in turn; stops at the first one that could not send. */
  async run(enabled: ReadonlySet<SourceName>): Promise<SyncReport> {
    for (const table of TABLES) {
      if (enabled.has(table.name) && !(await this.#table(table))) return this.report;
    }
    if (enabled.has('players')) await this.#players();
    return this.report;
  }

  async #table(table: (typeof TABLES)[number]): Promise<boolean> {
    for (;;) {
      // reuse: the page holds no history at all, only VRCNext's database does
      const rows = await this.#deps.rows(table.sql, pageParams(this.#marks[table.name], false, PAGE_ROWS));
      const last = rows.at(-1);
      if (last === undefined) return true;
      const self = this.#observer.accountId;
      if (!(await this.#send(rows.flatMap((row) => table.map(this.#emit, row, self))))) return false;
      await this.#advance({ ...this.#marks, [table.name]: markOf(last) });
      if (rows.length < PAGE_ROWS) return true;
    }
  }

  /**
   * Instance players. A visit gains players and leave times for as long as it lasts, so the
   * newest visit is never passed: the mark stays on the visit before it, which is re-read each
   * time along with everything newer, and only joins and leaves after `presenceAt` (less
   * {@link LATE_MS}) go out.
   */
  async #players(): Promise<void> {
    let from = this.#marks.visits;
    let inclusive = true;
    const seen: Mark[] = [];
    for (;;) {
      // reuse: who was in an instance, and when they left, is only in event_players
      const visits = await this.#deps.rows(VISITS, pageParams(from, inclusive, VISIT_PAGE));
      const lastVisit = visits.at(-1);
      if (lastVisit === undefined) return;
      const players = await this.#deps.rows(playersSql(visits.length), visits.map((v) => markOf(v).key));
      const since = this.#marks.presenceAt - LATE_MS;
      const self = this.#observer.accountId;
      const events = visits
        .flatMap((visit) => playerEvents(this.#emit, visit, players.filter((p) => p['eventId'] === markOf(visit).key), { self, since }))
        .filter((e) => !this.#recent.has(e.id));
      if (!(await this.#send(events))) return;
      for (const e of events) this.#recent.set(e.id, e.at);
      for (const [id, at] of this.#recent) if (at <= since) this.#recent.delete(id);
      seen.push(...visits.map(markOf));
      const newest = events.reduce((max, e) => Math.max(max, e.at), this.#marks.presenceAt);
      await this.#advance({ ...this.#marks, visits: seen.at(-2) ?? this.#marks.visits, presenceAt: newest });
      if (visits.length < VISIT_PAGE) return;
      from = markOf(lastVisit);
      inclusive = false;
    }
  }

  async #advance(marks: Marks): Promise<void> {
    this.#marks = marks;
    await this.#deps.saveMarks(marks);
  }

  /** Sends events in size-bounded batches; false when one was not accepted. */
  async #send(events: readonly SeenbookEvent[]): Promise<boolean> {
    if (events.length === 0) return true;
    const cut = batches(this.#observer, events);
    for (const event of cut.oversized) this.#deps.warn(`Skipped ${event.id}: too large for one request.`);
    for (const batch of cut.batches) {
      const outcome = await this.#deps.send(batch.body);
      if (outcome.kind === 'stopped') {
        this.report.stopped = true;
        return false;
      }
      if (outcome.kind !== 'ok') {
        this.report.error = { kind: outcome.kind, message: outcome.error };
        return false;
      }
      this.report.sent += outcome.result.accepted;
      this.report.duplicates += outcome.result.duplicates;
      this.report.rejected += outcome.result.rejected.length;
      for (const rejected of outcome.result.rejected.slice(0, 3)) this.#deps.warn(`Rejected by seenbook: ${rejected.error}`);
    }
    return true;
  }
}
