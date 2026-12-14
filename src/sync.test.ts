import { describe, expect, it } from 'vitest';

import { DATA, fixture, SELF } from './fixture.test.js';
import type { SeenbookEvent } from './seenbook.js';
import type { PostOutcome } from './send.js';
import { initialMarks, type Marks, SOURCES, Sync, type SyncDeps } from './sync.js';

const ALL = new Set(SOURCES);
const observer = { accountId: SELF, accountName: 'Me' };

/** The same one-line descriptions seenbook's importer tests compare. */
const describeEvent = (e: SeenbookEvent): string => {
  switch (e.type) {
    case 'attribute_change': return `${e.account.id} ${e.field}${e.context ? `@${e.context.id}` : ''}=${e.value ?? ''}`;
    case 'presence': return `${e.account.id} ${e.action} ${e.context.id}`;
    case 'account_seen': return `${e.account.id} seen${e.context ? ` ${e.context.id}` : ''}${e.account.relationship ? ` ${e.account.relationship}` : ''}`;
    case 'avatar': return `${e.account.id} avatar ${e.avatar.key}`;
  }
};

const accepted = (count: number): PostOutcome => ({ kind: 'ok', result: { accepted: count, duplicates: 0, rejected: [] } });

function harness(data = DATA, answer: (events: SeenbookEvent[]) => PostOutcome = (events) => accepted(events.length)) {
  const db = fixture(data);
  const sent: SeenbookEvent[] = [];
  const saved: Marks[] = [];
  const deps: SyncDeps = {
    rows: db.rows,
    send: (body) => {
      const parsed = JSON.parse(body) as { events: SeenbookEvent[]; observer: unknown };
      expect(parsed.observer).toEqual(observer);
      const outcome = answer(parsed.events);
      if (outcome.kind === 'ok') sent.push(...parsed.events);
      return Promise.resolve(outcome);
    },
    saveMarks: (marks) => { saved.push(marks); return Promise.resolve(); },
    warn: () => undefined,
  };
  return { db, sent, saved, deps };
}

describe('mapping, as the importer maps the same rows', () => {
  it('sends every source with the importer’s collapsing, leaving the owner out', async () => {
    const h = harness();
    const report = await new Sync(h.deps, observer, initialMarks('everything', 0)).run(ALL);
    expect(h.sent.map(describeEvent)).toEqual([
      'usr_a avatar file_6c13094c-597d-4110-83f0-d59c5587ed5f/1',
      'usr_a status=offline',
      'usr_a activity@wrld_x=Home',
      'usr_a bio=new',
      'usr_b seen friend',
      'usr_b seen',
      'usr_c seen blocked',
      'usr_a seen friend',
      'usr_a join wrld_x:3',
      'usr_a leave wrld_x:3',
      'usr_b seen wrld_x:3',
    ]);
    expect(report).toEqual({ sent: 11, duplicates: 0, rejected: 0 });
  });

  it('keeps the importer’s event ids', async () => {
    const h = harness();
    await new Sync(h.deps, observer, initialMarks('everything', 0)).run(ALL);
    expect(h.sent.map((e) => e.id)).toEqual([
      'vn:fe:f1:a', 'vn:fe:f1', 'vn:fe:f3', 'vn:fe:f5', 'vn:fe:f6', 'vn:ev:e2', 'vn:ev:e3',
      `vn:ut:usr_a:${String(Date.parse('2024-01-03T00:00:00Z'))}`,
      'vn:ep:e1:usr_a:j0', 'vn:ep:e1:usr_a:l0', 'vn:ep:e1:usr_b',
    ]);
  });

  it('sends the profile with VRChat’s picture, never the local image cache', async () => {
    const h = harness();
    await new Sync(h.deps, observer, initialMarks('everything', 0)).run(new Set(['profiles'] as const));
    expect(h.sent[0]).toMatchObject({
      sighting: false,
      account: {
        bio: 'new', pronouns: 'she/her', status: 'busy', activity: 'working', createdAt: '2020-05-06T00:00:00Z', relationship: 'friend',
        badges: [{ id: 'bdg_1', label: 'Supporter', detail: 'Supported VRChat' }, { label: 'Mobile Hero' }], connections: [{ type: 'website', name: 'https://example.com' }],
        avatar: { key: 'file_7a6ccc1c-a09e-4a19-b359-c2daaf1d331a/3', url: 'https://api.vrchat.cloud/api/1/image/file_7a6ccc1c-a09e-4a19-b359-c2daaf1d331a/3/256' },
      },
    });
    expect(JSON.stringify(h.sent)).not.toContain('localhost');
  });

  it('parses fractional and offset timestamps to milliseconds', async () => {
    const h = harness();
    await new Sync(h.deps, observer, initialMarks('everything', 0)).run(new Set(['friends'] as const));
    expect(h.sent.find((e) => e.id === 'vn:fe:f3')?.at).toBe(Date.parse('2024-01-01T02:00:00.123Z'));
  });

  it('sends only the toggled sources', async () => {
    const h = harness();
    await new Sync(h.deps, observer, initialMarks('everything', 0)).run(new Set(['notifications'] as const));
    expect(h.sent.map(describeEvent)).toEqual(['usr_b seen', 'usr_c seen blocked']);
  });
});

describe('high-water marks', () => {
  it('sends nothing twice, and only what is new', async () => {
    const h = harness();
    const recent = new Map<string, number>();
    const first = new Sync(h.deps, observer, initialMarks('everything', 0), recent);
    await first.run(ALL);
    h.sent.length = 0;
    const second = new Sync(h.deps, observer, first.marks, recent);
    await second.run(ALL);
    expect(h.sent).toEqual([]);

    h.db.db.exec(`INSERT INTO friend_events VALUES ('f7', 'friend_online', '2024-01-05T00:00:00Z', 'usr_a', 'Alice', '', '', '', '', '', '', '', NULL)`);
    h.db.db.exec(`UPDATE event_players SET joined_at = '["2024-01-02T00:00:05Z","2024-01-02T00:40:00Z"]' WHERE user_id = 'usr_a'`);
    await new Sync(h.deps, observer, second.marks, recent).run(ALL);
    expect(h.sent.map((e) => e.id)).toEqual(['vn:fe:f7', 'vn:ep:e1:usr_a:j1']);
  });

  it('still sends a leave written after a later join was sent', async () => {
    const h = harness();
    const recent = new Map<string, number>();
    h.db.db.exec(`UPDATE event_players SET left_at = '[]' WHERE user_id = 'usr_a'`);
    const first = new Sync(h.deps, observer, initialMarks('everything', 0), recent);
    await first.run(new Set(['players'] as const));
    h.db.db.exec(`INSERT INTO events VALUES ('e5', 'instance_join', '2024-01-02T00:31:00Z', 'wrld_y', 'Club', 'wrld_y:9', '', '', '', '', '', '', '', NULL)`);
    h.db.db.exec(`INSERT INTO event_players VALUES ('e5', 'usr_d', 'Dan', '', '["2024-01-02T00:32:00Z"]', '[]')`);
    const second = new Sync(h.deps, observer, first.marks, recent);
    await second.run(new Set(['players'] as const));
    h.sent.length = 0;
    h.db.db.exec(`UPDATE event_players SET left_at = '["2024-01-02T00:30:00Z"]' WHERE user_id = 'usr_a'`);
    await new Sync(h.deps, observer, second.marks, recent).run(new Set(['players'] as const));
    expect(h.sent.map((e) => e.id)).toEqual(['vn:ep:e1:usr_a:l0']);
  });

  it('starting from now skips history', async () => {
    const h = harness();
    await new Sync(h.deps, observer, initialMarks('now', Date.parse('2025-01-01T00:00:00Z'))).run(ALL);
    expect(h.sent).toEqual([]);
  });

  it('pages through more rows than one page holds', async () => {
    const rows = Array.from({ length: 600 }, (_, i) =>
      `('g${String(i).padStart(4, '0')}', 'friend_status', '2024-02-01T00:00:00Z', 'usr_${String(i)}', 'P', '', '', '', '', '', '', 'busy', NULL)`);
    const h = harness(`INSERT INTO friend_events VALUES ${rows.join(',\n')};`);
    const sync = new Sync(h.deps, observer, initialMarks('everything', 0));
    await sync.run(new Set(['friends'] as const));
    expect(new Set(h.sent.map((e) => e.id)).size).toBe(600);
    expect(sync.marks.friends).toEqual({ at: Date.parse('2024-02-01T00:00:00Z'), key: 'g0599' });
  });

  it('moves no mark when the server did not accept the batch', async () => {
    const h = harness(DATA, () => ({ kind: 'retry', error: 'The server answered 503' }));
    const start = initialMarks('everything', 0);
    const sync = new Sync(h.deps, observer, start);
    const report = await sync.run(ALL);
    expect(report.error).toEqual({ kind: 'retry', message: 'The server answered 503' });
    expect(h.saved).toEqual([]);
    expect(sync.marks).toBe(start);
  });

  it('stops at the first refused source and keeps the marks of those before it', async () => {
    let calls = 0;
    const h = harness(DATA, (events) => (++calls === 1 ? accepted(events.length) : { kind: 'auth', error: 'The server answered 401' }));
    const sync = new Sync(h.deps, observer, initialMarks('everything', 0));
    const report = await sync.run(ALL);
    expect(report.error?.kind).toBe('auth');
    expect(sync.marks.friends.key).toBe('f6');
    expect(sync.marks.notifications).toEqual({ at: 0, key: '' });
  });
});

describe('deactivation', () => {
  it('reports stopped, not an error, and sends nothing more', async () => {
    let calls = 0;
    const h = harness(DATA, () => { calls++; return { kind: 'stopped' }; });
    const report = await new Sync(h.deps, observer, initialMarks('everything', 0), new Map()).run(ALL);
    expect(report.stopped).toBe(true);
    expect(report.error).toBeUndefined();
    expect(calls).toBe(1);
    expect(h.saved).toEqual([]);
  });
});
