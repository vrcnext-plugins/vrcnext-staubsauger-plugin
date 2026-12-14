/**
 * Staubsauger.
 *
 * Sends what VRCNext records about the people you meet — the friend log, who was in your
 * instances, notifications, cached profiles — to your own seenbook server. It reads VRCNext's
 * database through `ctx.sql`, the same tables and mapping seenbook's importer uses, so live
 * events line up with an earlier import.
 *
 * Syncing does not poll. A sync runs at activation (catching up), a few seconds after a game-log
 * join, leave or world change, and after a friend-log event, coalesced into one run at a time.
 * Only seenbook's lookup requests are polled for (`src/commands.ts`): the host cannot hold a
 * stream open.
 */

import { definePlugin, publicImageUrl, timeAgo, type PluginContext, type PluginId } from '@vrcnext/plugin-api';

import { CommandPoller, Lookups, type PollOutcome, readCommands } from './src/commands.js';
import { hostRequest } from './src/local-network.js';
import { lookupEvent } from './src/lookup.js';
import { apiEndpoint, batches, batchRequest, commandsRequest, eventsEndpoint, postBatch, type PostOutcome } from './src/send.js';
import { CONNECTION_KEYS, settings } from './src/settings.js';
import { Scheduler } from './src/scheduler.js';
import type { ObserverInput, SeenbookEvent } from './src/seenbook.js';
import { parseMarks } from './src/state.js';
import { StatusBoard } from './src/status.js';
import { initialMarks, Sync, type SourceName } from './src/sync.js';

type Ctx = PluginContext<typeof settings>;

/** Long enough for VRCNext to have written the row the trigger announced. */
const DEBOUNCE_MS = 5_000;
/** A steady stream of triggers still syncs this often. */
const MAX_WAIT_MS = 60_000;

const TRIGGER_TYPES = ['gl_player_join', 'gl_player_left', 'gl_world_join'] as const;

const TIMERS = {
  set: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
  clear: (handle: unknown): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  now: (): number => Date.now(),
};

class Staubsauger {
  readonly #ctx: Ctx;
  readonly #scheduler: Scheduler;
  /** Set when the server refused the token; cleared when the connection settings change. */
  #refused = false;
  /** One old-host local-network prompt per session; replaced by "Sync now". */
  #request: (url: string, init: RequestInit) => Promise<Response>;
  /** Joins and leaves sent lately, shared by every sync; see {@link Sync}. */
  readonly #recentPresence = new Map<string, number>();
  readonly #status: StatusBoard;
  readonly #poller: CommandPoller;
  readonly #lookups: Lookups;

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
    this.#request = this.#localNetworkRequest();
    this.#status = new StatusBoard({
      get: () => ctx.settings.get('status'),
      set: (text) => ctx.settings.set('status', text),
    });
    this.#scheduler = new Scheduler(() => this.#run(), TIMERS, { delayMs: DEBOUNCE_MS, maxWaitMs: MAX_WAIT_MS });
    const log = ctx.logger.scoped('lookups');
    this.#lookups = new Lookups({
      lookup: (userId) => this.#lookUp(userId),
      sleep: (ms) => this.#sleep(ms),
      now: () => Date.now(),
      warn: (message, error) => { log.warn(message, error); },
    });
    this.#poller = new CommandPoller({
      poll: () => this.#pollCommands(),
      handle: (commands) => { this.#lookups.add(commands); },
      warn: (message) => { log.warn(message); },
    }, TIMERS);
  }

  start(): void {
    const ctx = this.#ctx;
    ctx.disposables.add(() => { this.#scheduler.stop(); this.#poller.stop(); });
    for (const type of TRIGGER_TYPES) ctx.gameLog.onType(type, () => { this.#scheduler.trigger(); });
    ctx.events.on('friendTimelineEvent', () => { this.#scheduler.trigger(); });
    let connection = this.#connectionKey();
    let lookups = this.#lookupKey();
    ctx.disposables.add(ctx.settings.onChange(() => {
      this.#status.onChange();
      const nextLookups = this.#lookupKey();
      if (nextLookups !== lookups) {
        lookups = nextLookups;
        this.#restartPoller();
      }
      const next = this.#connectionKey();
      if (next === connection) return;
      connection = next;
      this.#refused = false;
      this.#scheduler.trigger();
    }));
    this.#addStatusCard();
    this.#scheduler.trigger();
    this.#restartPoller();
  }

  /** The settings the lookup poller depends on. */
  #lookupKey(): string {
    const { enabled, serverUrl, token, answerLookups } = this.#ctx.settings.values;
    return JSON.stringify([enabled, serverUrl, token, answerLookups]);
  }

  #restartPoller(): void {
    const { enabled, serverUrl, token, answerLookups } = this.#ctx.settings.values;
    this.#poller.stop();
    if (enabled && answerLookups && serverUrl.trim() && token.trim()) this.#poller.start();
  }

  async #pollCommands(): Promise<PollOutcome> {
    const { serverUrl, token } = this.#ctx.settings.values;
    // reuse: asking the user's own server what it wants looked up is the point of this request
    return readCommands(await this.#request(apiEndpoint(serverUrl, 'commands'), commandsRequest(token)));
  }

  /** Fetches one account's profile through VRCNext and sends it as an ordinary event. */
  async #lookUp(userId: string): Promise<void> {
    const log = this.#ctx.logger.scoped('lookups');
    const observer = await this.#observer();
    if (observer === undefined) {
      log.info(`Skipped looking up ${userId}: VRCNext is not signed in to VRChat.`);
      return;
    }
    const signal = this.#ctx.signal;
    const user = await this.#ctx.vrchat.user(userId, { cached: false, signal });
    if (user === undefined) {
      log.warn(`VRCNext found no profile for ${userId}.`);
      return;
    }
    const picture = publicImageUrl(user.imageUrl) || await this.#ctx.vrchat.originalImageUrl({ kind: 'user', id: userId }, { signal });
    const outcome = await this.#send(observer, lookupEvent(user, picture, Date.now()));
    if (outcome.kind === 'ok') log.info(`Looked up ${userId} for seenbook.`);
    else if (outcome.kind !== 'stopped') log.warn(`Sending the lookup of ${userId} failed: ${outcome.error}`);
  }

  /** Sends one event the way a sync sends its batches. */
  #send(observer: ObserverInput, event: SeenbookEvent): Promise<PostOutcome> {
    const { serverUrl, token } = this.#ctx.settings.values;
    const [batch] = batches(observer, [event]).batches;
    if (batch === undefined) return Promise.resolve({ kind: 'failed', error: 'The profile is too large for one request.' });
    return this.#post(eventsEndpoint(serverUrl), batch.body, token);
  }

  #post(endpoint: string, body: string, token: string): Promise<PostOutcome> {
    const log = this.#ctx.logger.scoped('sync');
    // reuse: sending to the user's own server is the whole purpose of this plugin
    return postBatch({
      request: this.#request,
      sleep: (ms) => this.#sleep(ms),
      signal: this.#ctx.signal,
      onRetry: (error, attempt) => { log.warn(`Attempt ${String(attempt)} failed (${error}); retrying.`); },
    }, endpoint, batchRequest(body, token));
  }

  #connectionKey(): string {
    return JSON.stringify(CONNECTION_KEYS.map((key) => this.#ctx.settings.get(key)));
  }

  #enabledSources(): Set<SourceName> {
    const values = this.#ctx.settings.values;
    const out = new Set<SourceName>();
    if (values.sendFriendLog) out.add('friends');
    if (values.sendInstancePlayers) { out.add('players'); out.add('meetings'); }
    if (values.sendNotifications) out.add('notifications');
    if (values.sendProfiles) out.add('profiles');
    return out;
  }

  /** The signed-in account; `undefined` rather than a guess when VRCNext has none. */
  async #observer(): Promise<ObserverInput | undefined> {
    let me = this.#ctx.vrchat.self();
    if (me === undefined) {
      // reuse: `self()` answers nothing until the vrchat grant is in; the friend list is mirrored
      // and free, and awaiting it is how a plugin waits for that grant
      await this.#ctx.vrchat.friends({ signal: this.#ctx.signal });
      me = this.#ctx.vrchat.self();
    }
    if (me?.id.startsWith('usr_') !== true) return undefined;
    return { accountId: me.id, ...(me.displayName ? { accountName: me.displayName } : {}) };
  }

  /** `plugin.json` lists `network:local` in `optionalPermissions` for hosts that still use it. */
  #localNetworkRequest(): (url: string, init: RequestInit) => Promise<Response> {
    return hostRequest(this.#ctx);
  }

  #run(): Promise<void> {
    return this.#status.whileSyncing(() => this.#sync());
  }

  async #sync(): Promise<void> {
    const values = this.#ctx.settings.values;
    if (!values.enabled || this.#refused) return;
    if (!values.serverUrl.trim() || !values.token.trim()) {
      this.#setNote('Set the server URL and token to start.');
      return;
    }
    try {
      await this.#syncWith(values.serverUrl, values.token);
    } catch (error) {
      if (this.#ctx.signal.aborted) return;
      this.#ctx.logger.error('Sync failed.', error);
      await this.#record(0, error instanceof Error ? error.message : String(error));
    }
  }

  async #syncWith(serverUrl: string, token: string): Promise<void> {
    const endpoint = eventsEndpoint(serverUrl);
    const observer = await this.#observer();
    if (observer === undefined) {
      this.#setNote('Waiting for VRCNext to be signed in to VRChat.');
      return;
    }
    this.#setNote('');
    const stored = parseMarks(this.#ctx.settings.get('marks'));
    const marks = stored ?? initialMarks(this.#ctx.settings.get('startFrom'), Date.now());
    if (stored === undefined) await this.#ctx.settings.set('marks', JSON.stringify(marks));
    const log = this.#ctx.logger.scoped('sync');
    const sync = new Sync({
      rows: (sql, params) => this.#ctx.sql.rows('vrcnext', sql, params),
      send: (body) => this.#post(endpoint, body, token),
      saveMarks: (next) => this.#ctx.settings.set('marks', JSON.stringify(next)),
      warn: (message) => { log.warn(message); },
    }, observer, marks, this.#recentPresence);
    const report = await sync.run(this.#enabledSources());
    if (report.stopped === true || this.#ctx.signal.aborted) return;
    if (report.error?.kind === 'auth') this.#refused = true;
    if (report.sent > 0 || report.rejected > 0) {
      log.info(`Sent ${String(report.sent)} events (${String(report.duplicates)} already known, ${String(report.rejected)} rejected).`);
    }
    await this.#record(report.sent, report.error?.message ?? (report.rejected > 0 ? `${String(report.rejected)} events rejected; see the log.` : ''));
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = this.#ctx.signal;
      const onAbort = (): void => { clearTimeout(timer); reject(new DOMException('Stopped', 'AbortError')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #record(sent: number, error: string): Promise<void> {
    return this.#status.record(sent, error);
  }

  #setNote(note: string): void {
    this.#status.setNote(note);
  }

  #addStatusCard(): void {
    const k = this.#ctx.ui.kit;
    this.#ctx.ui.addSettingsCard({
      title: 'Staubsauger',
      icon: 'cloud_upload',
      render: (card) => {
        const body = card.ownerDocument.createElement('div');
        card.appendChild(body);
        const refresh = (): void => {
          if (this.#ctx.signal.aborted) return;
          const status = this.#status.view();
          k.setChildren(body, [
            k.row({ label: 'Last sync', value: status.syncing ? 'Syncing…' : status.lastSyncAt ? timeAgo(status.lastSyncAt) : 'never' }),
            k.row({ label: 'Events sent', value: String(status.totalSent) }),
            status.lastError && k.row({ label: 'Last error', value: k.badge('err', 'error'), detail: status.lastError }),
            status.note && k.row({ label: 'Waiting', value: status.note }),
            k.buttonRow(
              k.button({ label: status.syncing ? 'Syncing…' : 'Sync now', icon: 'sync', disabled: status.syncing, onClick: () => { this.#syncNow(); } }),
              k.button({ label: 'Start over', icon: 'restart_alt', onClick: () => { void this.#startOver(); }, title: 'Forget the sync position and begin again from "Start from".' }),
            ),
          ]);
        };
        this.#status.onChange = refresh;
        refresh();
      },
    });
  }

  #syncNow(): void {
    this.#refused = false;
    this.#request = this.#localNetworkRequest();
    this.#restartPoller();
    // feedback straight away; the run itself starts after the scheduler's short wait
    if (!this.#status.syncing) this.#status.setSyncing(true);
    this.#scheduler.trigger();
  }

  async #startOver(): Promise<void> {
    await this.#ctx.settings.set('marks', '');
    this.#syncNow();
  }
}

export default definePlugin({
  id: 'staubsauger' as PluginId,
  settings,
  activate(ctx) {
    new Staubsauger(ctx).start();
  },
});
