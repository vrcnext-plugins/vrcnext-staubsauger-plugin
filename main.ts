/**
 * Staubsauger.
 *
 * Sends what VRCNext records about the people you meet — the friend log, who was in your
 * instances, notifications, cached profiles — to your own seenbook server. It reads VRCNext's
 * database through `ctx.sql`, the same tables and mapping seenbook's importer uses, so live
 * events line up with an earlier import.
 *
 * Nothing polls. A sync runs at activation (catching up), a few seconds after a game-log join,
 * leave or world change, and after a friend-log event, coalesced into one run at a time.
 */

import { definePlugin, timeAgo, type PluginContext, type PluginId } from '@vrcnext/plugin-api';

import { LOCAL_NETWORK_PERMISSION, needsLocalNetwork } from './src/local-network.js';
import { batchRequest, eventsEndpoint, postBatch } from './src/send.js';
import { CONNECTION_KEYS, settings } from './src/settings.js';
import { Scheduler } from './src/scheduler.js';
import type { ObserverInput } from './src/seenbook.js';
import { parseMarks } from './src/state.js';
import { StatusBoard } from './src/status.js';
import { initialMarks, Sync, type SourceName } from './src/sync.js';

type Ctx = PluginContext<typeof settings>;

/** Long enough for VRCNext to have written the row the trigger announced. */
const DEBOUNCE_MS = 5_000;
/** A steady stream of triggers still syncs this often. */
const MAX_WAIT_MS = 60_000;

const TRIGGER_TYPES = ['gl_player_join', 'gl_player_left', 'gl_world_join'] as const;

class Staubsauger {
  readonly #ctx: Ctx;
  readonly #scheduler: Scheduler;
  /** Set when the server refused the token; cleared when the connection settings change. */
  #refused = false;
  #askedLocalNetwork = false;
  /** Joins and leaves sent lately, shared by every sync; see {@link Sync}. */
  readonly #recentPresence = new Map<string, number>();
  readonly #status: StatusBoard;

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
    this.#status = new StatusBoard({
      get: () => ctx.settings.get('status'),
      set: (text) => ctx.settings.set('status', text),
    });
    this.#scheduler = new Scheduler(() => this.#run(), {
      set: (callback, ms) => setTimeout(callback, ms),
      clear: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
      now: () => Date.now(),
    }, { delayMs: DEBOUNCE_MS, maxWaitMs: MAX_WAIT_MS });
  }

  start(): void {
    const ctx = this.#ctx;
    ctx.disposables.add(() => { this.#scheduler.stop(); });
    for (const type of TRIGGER_TYPES) ctx.gameLog.onType(type, () => { this.#scheduler.trigger(); });
    ctx.events.on('friendTimelineEvent', () => { this.#scheduler.trigger(); });
    let connection = this.#connectionKey();
    ctx.disposables.add(ctx.settings.onChange(() => {
      this.#status.onChange();
      const next = this.#connectionKey();
      if (next === connection) return;
      connection = next;
      this.#refused = false;
      this.#scheduler.trigger();
    }));
    this.#addStatusCard();
    this.#scheduler.trigger();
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

  /** Asks once per session for the local-network permission a Tailscale or LAN server needs. */
  async #localNetworkAllowed(serverUrl: string): Promise<boolean> {
    if (!needsLocalNetwork(serverUrl) || this.#ctx.permissions.has(LOCAL_NETWORK_PERMISSION)) return true;
    if (this.#askedLocalNetwork) return false;
    this.#askedLocalNetwork = true;
    try {
      return await this.#ctx.permissions.request(LOCAL_NETWORK_PERMISSION);
    } catch (error) {
      this.#ctx.logger.warn('Could not ask for the local-network permission.', error);
      return false;
    }
  }

  async #run(): Promise<void> {
    this.#status.setSyncing(true);
    try {
      await this.#sync();
    } finally {
      if (!this.#ctx.signal.aborted) this.#status.setSyncing(false);
    }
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
    if (!(await this.#localNetworkAllowed(serverUrl))) {
      await this.#record(0, 'The server is on a local network or Tailscale, and the local-network permission was not granted. Press "Sync now" to be asked again.');
      return;
    }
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
      // reuse: sending to the user's own server is the whole purpose of this plugin
      send: (body) => postBatch({
        request: (url, init) => this.#ctx.http.fetch(url, init),
        sleep: (ms) => this.#sleep(ms),
        signal: this.#ctx.signal,
        onRetry: (error, attempt) => { log.warn(`Attempt ${String(attempt)} failed (${error}); retrying.`); },
      }, endpoint, batchRequest(body, token)),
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
    this.#askedLocalNetwork = false;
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
