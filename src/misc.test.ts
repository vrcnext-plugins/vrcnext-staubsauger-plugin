import { describe, expect, it } from 'vitest';

import { Scheduler } from './scheduler.js';
import { parseMarks, parseStatus } from './state.js';
import { initialMarks } from './sync.js';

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
