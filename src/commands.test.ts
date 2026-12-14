import type { VrcUser } from '@vrcnext/plugin-api';
import { describe, expect, it } from 'vitest';

import {
  ACCOUNT_GUARD_MS, CommandPoller, LOOKUP_SPACING_MS, type LookupCommand, Lookups, MAX_BACKOFF_MS, parseCommands, POLL_MS,
  type PollOutcome, readCommands,
} from './commands.js';
import { lookupEvent } from './lookup.js';
import { apiEndpoint, commandsRequest } from './send.js';

const command = (id: string, platform: string, userId: string, type = 'lookup_account'): unknown =>
  ({ id, type, at: 1, account: { platform, id: userId, username: null } });

/** Lets every already-resolved promise chain run. */
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('parseCommands', () => {
  it('keeps VRChat lookups and drops other platforms, types and malformed entries', () => {
    expect(parseCommands([
      command('a', 'vrchat', 'usr_1'),
      command('b', 'discord', '175928847299117063'),
      command('c', 'vrchat', 'usr_2', 'something_else'),
      command('d', 'vrchat', 'not-a-user'),
      { id: 'e', type: 'lookup_account' },
      'nope',
    ])).toEqual([{ id: 'a', userId: 'usr_1' }]);
    expect(parseCommands({ commands: [] })).toEqual([]);
  });
});

describe('readCommands', () => {
  it('reads a list, refuses a bad token, and retries anything else', async () => {
    expect(await readCommands(new Response(JSON.stringify([command('a', 'vrchat', 'usr_1')]), { status: 200 })))
      .toEqual({ kind: 'ok', commands: [{ id: 'a', userId: 'usr_1' }] });
    expect((await readCommands(new Response('{"error":"bad token"}', { status: 401 }))).kind).toBe('auth');
    expect((await readCommands(new Response('busy', { status: 503 }))).kind).toBe('retry');
    expect((await readCommands(new Response('<html>', { status: 200 }))).kind).toBe('retry');
  });

  it('asks the commands endpoint with the token header, under a path prefix', () => {
    expect(apiEndpoint('https://example.com/seenbook/', 'commands')).toBe('https://example.com/seenbook/api/v1/commands');
    expect(commandsRequest(' sb_x ')).toEqual({ method: 'GET', headers: { 'x-seenbook-token': 'sb_x' } });
  });
});

function lookupsHarness() {
  let now = 0;
  const looked: string[] = [];
  const sleeps: number[] = [];
  const warnings: string[] = [];
  let abort = false;
  const lookups = new Lookups({
    lookup: (userId) => { looked.push(userId); return userId === 'usr_bad' ? Promise.reject(new Error('boom')) : Promise.resolve(); },
    sleep: (ms) => { sleeps.push(ms); now += ms; return abort ? Promise.reject(new Error('Stopped')) : Promise.resolve(); },
    now: () => now,
    warn: (message) => { warnings.push(message); },
  });
  const add = (...items: [string, string][]): void => { lookups.add(items.map(([id, userId]): LookupCommand => ({ id, userId }))); };
  return { lookups, looked, sleeps, warnings, add, advance: (ms: number) => { now += ms; }, stop: () => { abort = true; } };
}

describe('Lookups', () => {
  it('runs each command once, spaced apart, and survives a failing lookup', async () => {
    const h = lookupsHarness();
    h.add(['1', 'usr_a'], ['2', 'usr_bad'], ['3', 'usr_b'], ['1', 'usr_a']);
    await settle();
    expect(h.looked).toEqual(['usr_a', 'usr_bad', 'usr_b']);
    expect(h.sleeps).toEqual([LOOKUP_SPACING_MS, LOOKUP_SPACING_MS]);
    expect(h.warnings).toEqual(['Looking up usr_bad failed.']);
  });

  it('looks the same account up at most once per guard period', async () => {
    const h = lookupsHarness();
    h.add(['1', 'usr_a']);
    await settle();
    h.add(['2', 'usr_a']);
    await settle();
    expect(h.looked).toEqual(['usr_a']);
    h.advance(ACCOUNT_GUARD_MS);
    h.add(['3', 'usr_a']);
    await settle();
    expect(h.looked).toEqual(['usr_a', 'usr_a']);
  });

  it('drops the queue when the plugin stops', async () => {
    const h = lookupsHarness();
    h.stop();
    h.add(['1', 'usr_a'], ['2', 'usr_b']);
    await settle();
    expect(h.looked).toEqual(['usr_a']);
  });
});

function pollerHarness(answers: (PollOutcome | Error)[]) {
  const pending = new Map<number, { at: number; callback: () => void }>();
  let now = 0;
  let next = 0;
  const delays: number[] = [];
  const handled: (readonly LookupCommand[])[] = [];
  const warnings: string[] = [];
  const poller = new CommandPoller({
    poll: () => {
      const answer = answers.shift() ?? { kind: 'ok', commands: [] };
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    handle: (commands) => { handled.push(commands); },
    warn: (message) => { warnings.push(message); },
  }, {
    set: (callback, ms) => { delays.push(ms); pending.set(++next, { at: now + ms, callback }); return next; },
    clear: (handle) => { pending.delete(handle as number); },
    now: () => now,
  });
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const [id, timer] of [...pending]) if (timer.at <= now) { pending.delete(id); timer.callback(); }
    await settle();
  };
  return { poller, delays, handled, warnings, advance, pending };
}

describe('CommandPoller', () => {
  it('polls at once, then every interval, backing off after failures', async () => {
    const ok: PollOutcome = { kind: 'ok', commands: [{ id: 'a', userId: 'usr_1' }] };
    const fail: PollOutcome = { kind: 'retry', error: 'busy' };
    const h = pollerHarness([ok, fail, new Error('offline'), fail, fail, fail, ok]);
    h.poller.start();
    for (let i = 0; i < 7; i++) await h.advance(MAX_BACKOFF_MS);
    expect(h.delays).toEqual([0, POLL_MS, POLL_MS * 2, POLL_MS * 4, POLL_MS * 8, MAX_BACKOFF_MS, MAX_BACKOFF_MS, POLL_MS]);
    expect(h.handled).toHaveLength(2);
    expect(h.warnings).toHaveLength(5);
  });

  it('stops for good on a refused token', async () => {
    const h = pollerHarness([{ kind: 'auth', error: 'no' }]);
    h.poller.start();
    await h.advance(0);
    expect(h.pending.size).toBe(0);
    expect(h.warnings).toEqual(['Lookups stopped: no']);
  });

  it('stops cleanly and starts again', async () => {
    const h = pollerHarness([]);
    h.poller.start();
    h.poller.stop();
    await h.advance(0);
    expect(h.pending.size).toBe(0);
    h.poller.start();
    await h.advance(0);
    expect(h.pending.size).toBe(1);
  });
});

describe('lookupEvent', () => {
  const user = {
    id: 'usr_1', displayName: 'Alice', imageUrl: 'http://localhost:1234/imgcache/Users/usr_1', status: 'join me',
    statusDescription: 'around', isFriend: true, bio: 'hello', pronouns: '', dateJoined: '2020-01-02',
  } as VrcUser;

  it('maps the profile like a cached one, with a picture VRChat serves', () => {
    const picture = 'https://api.vrchat.cloud/api/1/file/file_0123abcd-0123-4567-89ab-0123456789ab/3/file';
    expect(lookupEvent(user, picture, 5000)).toEqual({
      id: 'vn:lk:usr_1:5000', type: 'account_seen', at: 5000, sighting: false,
      account: {
        id: 'usr_1', displayName: 'Alice', bio: 'hello', pronouns: null, status: 'join me', activity: 'around',
        createdAt: '2020-01-02T00:00:00Z', relationship: 'friend',
        avatar: { key: 'file_0123abcd-0123-4567-89ab-0123456789ab/3', url: 'https://api.vrchat.cloud/api/1/image/file_0123abcd-0123-4567-89ab-0123456789ab/3/256' },
      },
    });
  });

  it('sends no picture that only resolves on this machine, and no relationship for a stranger', () => {
    const event = lookupEvent({ ...user, isFriend: false, dateJoined: '' }, '', 1);
    expect(event.account).not.toHaveProperty('avatar');
    expect(event.account).not.toHaveProperty('relationship');
    expect(event.account).not.toHaveProperty('createdAt');
  });
});
