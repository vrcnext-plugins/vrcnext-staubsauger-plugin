import { describe, expect, it } from 'vitest';

import type { SeenbookEvent } from './seenbook.js';
import { batches, batchRequest, eventsEndpoint, MAX_BATCH_BYTES, MAX_SENT_EVENTS, postBatch, readOutcome, TOKEN_HEADER } from './send.js';

const observer = { accountId: 'usr_me' };
const event = (i: number, bio = ''): SeenbookEvent => ({ id: `e${String(i)}`, type: 'account_seen', at: i, account: { id: 'usr_a', ...(bio ? { bio } : {}) } });

describe('batches', () => {
  it('cuts by serialized size, every body within the limit and valid JSON', () => {
    const events = Array.from({ length: 50 }, (_, i) => event(i, 'x'.repeat(100)));
    const { batches: out, oversized } = batches(observer, events, { maxBytes: 1000, maxEvents: 5000 });
    expect(oversized).toEqual([]);
    expect(out.length).toBeGreaterThan(1);
    for (const batch of out) {
      expect(new TextEncoder().encode(batch.body).length).toBeLessThanOrEqual(1000);
      expect((JSON.parse(batch.body) as { events: unknown[] }).events).toHaveLength(batch.count);
    }
    expect(out.flatMap((b) => (JSON.parse(b.body) as { events: SeenbookEvent[] }).events)).toEqual(events);
  });

  it('counts multi-byte characters as bytes', () => {
    const { batches: out } = batches(observer, [event(1, 'ü'.repeat(300)), event(2, 'ü'.repeat(300))], { maxBytes: 1000, maxEvents: 5000 });
    expect(out).toHaveLength(2);
  });

  it('cuts by count', () => {
    const { batches: out } = batches(observer, Array.from({ length: 12 }, (_, i) => event(i)), { maxBytes: 1_000_000, maxEvents: 5 });
    expect(out.map((b) => b.count)).toEqual([5, 5, 2]);
  });

  it('sets aside an event that fits no batch', () => {
    const { batches: out, oversized } = batches(observer, [event(1), event(2, 'y'.repeat(2000))], { maxBytes: 1000, maxEvents: 5000 });
    expect(oversized.map((e) => e.id)).toEqual(['e2']);
    expect(out.map((b) => b.count)).toEqual([1]);
  });

  it('carries the envelope', () => {
    const { batches: out } = batches(observer, [event(1)]);
    expect(JSON.parse(out[0]?.body ?? '')).toEqual({ v: 1, observer, events: [event(1)] });
  });
});

describe('request', () => {
  it('sends the token as X-Seenbook-Token, never Authorization', () => {
    const init = batchRequest('{}', ' sb_secret ');
    const headers = init.headers as Record<string, string>;
    expect(headers[TOKEN_HEADER]).toBe('sb_secret');
    expect(TOKEN_HEADER).toBe('x-seenbook-token');
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('authorization');
    expect(init.method).toBe('POST');
  });

  it('builds the endpoint under a path prefix', () => {
    expect(eventsEndpoint('https://seenbook.example.com')).toBe('https://seenbook.example.com/api/v1/events');
    expect(eventsEndpoint('https://example.com/seenbook/')).toBe('https://example.com/seenbook/api/v1/events');
    expect(() => eventsEndpoint('ftp://example.com')).toThrow(/http/);
  });
});

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
const ok = { accepted: 1, duplicates: 0, rejected: [] };

describe('outcomes', () => {
  it('classifies answers', async () => {
    expect((await readOutcome(json(200, ok))).kind).toBe('ok');
    expect((await readOutcome(json(401, {}))).kind).toBe('auth');
    expect((await readOutcome(json(403, {}))).kind).toBe('auth');
    expect((await readOutcome(json(503, {}))).kind).toBe('retry');
    expect((await readOutcome(json(400, {}))).kind).toBe('failed');
    expect((await readOutcome(new Response('<html>', { status: 200 }))).kind).toBe('failed');
  });

  it('retries a network error and a 5xx, then succeeds', async () => {
    const answers: (() => Response)[] = [
      () => { throw new TypeError('connection refused'); },
      () => json(502, {}),
      () => json(200, ok),
    ];
    const sleeps: number[] = [];
    const outcome = await postBatch({
      request: () => { const next = answers.shift(); return next ? Promise.resolve().then(next) : Promise.reject(new Error('extra call')); },
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    }, 'https://x/api/v1/events', {});
    expect(outcome.kind).toBe('ok');
    expect(sleeps).toEqual([2_000, 5_000]);
  });

  it('gives up after the last retry, and never retries a refused token', async () => {
    let calls = 0;
    const deps = { request: () => { calls++; return Promise.resolve(json(503, {})); }, sleep: () => Promise.resolve() };
    expect((await postBatch(deps, 'u', {})).kind).toBe('retry');
    expect(calls).toBe(5);
    calls = 0;
    expect((await postBatch({ ...deps, request: () => { calls++; return Promise.resolve(json(401, {})); } }, 'u', {})).kind).toBe('auth');
    expect(calls).toBe(1);
  });

  it('does not retry a denied permission', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'PermissionError' });
    const outcome = await postBatch({ request: () => Promise.reject(denied), sleep: () => Promise.resolve() }, 'u', {});
    expect(outcome).toEqual({ kind: 'failed', error: 'denied' });
  });

  it('retries a timed-out request like a 5xx', async () => {
    const answers: (() => Response)[] = [
      () => { throw new Error('outbound/fetch timed out'); },
      () => json(200, ok),
    ];
    const retries: string[] = [];
    const outcome = await postBatch({
      request: () => { const next = answers.shift(); return next ? Promise.resolve().then(next) : Promise.reject(new Error('extra call')); },
      sleep: () => Promise.resolve(),
      onRetry: (error) => { retries.push(error); },
    }, 'u', {});
    expect(outcome.kind).toBe('ok');
    expect(retries).toEqual(['Could not reach the server: outbound/fetch timed out']);
  });

  it('stops at once when the plugin is deactivated, without counting an attempt', async () => {
    const controller = new AbortController();
    let calls = 0;
    const retries: number[] = [];
    const outcome = await postBatch({
      request: () => { calls++; controller.abort(new Error('Plugin deactivated.')); return Promise.reject(new Error('Plugin deactivated.')); },
      sleep: () => Promise.resolve(),
      onRetry: (_error, attempt) => { retries.push(attempt); },
      signal: controller.signal,
    }, 'u', {});
    expect(outcome).toEqual({ kind: 'stopped' });
    expect(calls).toBe(1);
    expect(retries).toEqual([]);
  });

  it('stops when deactivated during the backoff, and never starts once aborted', async () => {
    const controller = new AbortController();
    let calls = 0;
    const outcome = await postBatch({
      request: () => { calls++; return Promise.resolve(json(503, {})); },
      sleep: () => { controller.abort(); return Promise.reject(new DOMException('Stopped', 'AbortError')); },
      signal: controller.signal,
    }, 'u', {});
    expect(outcome).toEqual({ kind: 'stopped' });
    expect(calls).toBe(1);
    expect((await postBatch({ request: () => { calls++; return Promise.resolve(json(200, ok)); }, sleep: () => Promise.resolve(), signal: controller.signal }, 'u', {})).kind).toBe('stopped');
    expect(calls).toBe(1);
  });

  it('keeps default batches small enough for the bridge timeout', () => {
    expect(MAX_BATCH_BYTES).toBeLessThanOrEqual(256 * 1024);
    const { batches: out } = batches(observer, Array.from({ length: 2500 }, (_, i) => event(i)));
    expect(out.map((b) => b.count)).toEqual([MAX_SENT_EVENTS, MAX_SENT_EVENTS, 500]);
  });
});
