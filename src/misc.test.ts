import { describe, expect, it } from 'vitest';

import { needsLocalNetwork } from './local-network.js';
import { Scheduler } from './scheduler.js';
import { parseMarks, parseStatus } from './state.js';
import { initialMarks } from './sync.js';

describe('needsLocalNetwork', () => {
  it('knows Tailscale, LAN and loopback servers', () => {
    for (const url of ['https://box.tail1234.ts.net', 'http://nas.local:8787', 'http://192.168.2.11:8787', 'http://100.100.63.33', 'http://localhost:3000', 'http://nas:8787', 'http://[::1]:80']) {
      expect(needsLocalNetwork(url), url).toBe(true);
    }
  });

  it('leaves public servers alone', () => {
    for (const url of ['https://seenbook.example.com', 'https://8.8.8.8', 'not a url']) expect(needsLocalNetwork(url), url).toBe(false);
  });
});

describe('stored state', () => {
  it('round-trips marks and refuses a damaged value', () => {
    const marks = initialMarks('now', 1000);
    expect(parseMarks(JSON.stringify(marks))).toEqual(marks);
    expect(parseMarks('')).toBeUndefined();
    expect(parseMarks('{"friends":1}')).toBeUndefined();
    expect(parseMarks('nope')).toBeUndefined();
  });

  it('reads a status with defaults', () => {
    expect(parseStatus('')).toEqual({ lastSyncAt: 0, totalSent: 0, lastError: '' });
    expect(parseStatus('{"totalSent":5}').totalSent).toBe(5);
  });
});

function fakeTimers() {
  let now = 0;
  const pending = new Map<number, { at: number; callback: () => void }>();
  let next = 0;
  return {
    timers: {
      set: (callback: () => void, ms: number) => { pending.set(++next, { at: now + ms, callback }); return next; },
      clear: (handle: unknown) => { pending.delete(handle as number); },
      now: () => now,
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...pending]) {
        if (timer.at <= now) { pending.delete(id); timer.callback(); }
      }
    },
  };
}

describe('Scheduler', () => {
  it('coalesces a burst into one run after the debounce', () => {
    const t = fakeTimers();
    let runs = 0;
    const s = new Scheduler(() => { runs++; return Promise.resolve(); }, t.timers, { delayMs: 5000, maxWaitMs: 60_000 });
    s.trigger(); t.advance(3000); s.trigger(); t.advance(3000);
    expect(runs).toBe(0);
    t.advance(2000);
    expect(runs).toBe(1);
  });

  it('does not let a steady stream postpone a run past the maximum wait', () => {
    const t = fakeTimers();
    let runs = 0;
    const s = new Scheduler(() => { runs++; return Promise.resolve(); }, t.timers, { delayMs: 5000, maxWaitMs: 12_000 });
    for (let i = 0; i < 5; i++) { s.trigger(); t.advance(4000); }
    expect(runs).toBe(1);
  });

  it('runs one at a time and queues exactly one more', async () => {
    const t = fakeTimers();
    let release: () => void = () => undefined;
    let runs = 0;
    const s = new Scheduler(() => { runs++; return new Promise<void>((resolve) => { release = resolve; }); }, t.timers, { delayMs: 10, maxWaitMs: 100 });
    s.trigger(); t.advance(10);
    s.trigger(); s.trigger();
    expect(runs).toBe(1);
    release();
    await Promise.resolve(); await Promise.resolve();
    t.advance(10);
    expect(runs).toBe(2);
  });
});
