import { PermissionError, type Permission } from '@vrcnext/plugin-api';
import { describe, expect, it } from 'vitest';

import { hostRequest, LOCAL_NETWORK_PERMISSION, LOCAL_NETWORK_REFUSED, withLocalNetwork } from './local-network.js';
import { postBatch } from './send.js';
import { StatusBoard } from './status.js';

const ok = (): Response => new Response(JSON.stringify({ accepted: 1, duplicates: 0, rejected: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
const refusal = (): PermissionError => new PermissionError(LOCAL_NETWORK_PERMISSION, 'local host', 'people.tail230321.ts.net');

function host(fetchFails: number, answer: boolean | undefined) {
  const asked: Permission[] = [];
  let calls = 0;
  const request = withLocalNetwork({
    request: () => {
      calls++;
      return calls <= fetchFails ? Promise.reject(refusal()) : Promise.resolve(ok());
    },
    ask: (permission) => { asked.push(permission); return Promise.resolve(answer ?? false); },
    optional: true,
  });
  const post = () => postBatch({ request, sleep: () => Promise.resolve() }, 'https://people.tail230321.ts.net/api/events', { method: 'POST' });
  return { asked, post, calls: () => calls };
}

describe('withLocalNetwork', () => {
  it('new host: never asks for network:local and the send goes through', async () => {
    const h = host(0, false);
    expect((await h.post()).kind).toBe('ok');
    expect(h.asked).toEqual([]);
  });

  it('old host: asks once on a network:local refusal and retries', async () => {
    const h = host(1, true);
    expect((await h.post()).kind).toBe('ok');
    expect(h.asked).toEqual([LOCAL_NETWORK_PERMISSION]);
    expect(h.calls()).toBe(2);
  });

  it('old host refusing: a clear error, and no second prompt', async () => {
    const h = host(99, false);
    expect(await h.post()).toEqual({ kind: 'failed', error: LOCAL_NETWORK_REFUSED });
    expect(await h.post()).toEqual({ kind: 'failed', error: LOCAL_NETWORK_REFUSED });
    expect(h.asked).toHaveLength(1);
    expect(LOCAL_NETWORK_REFUSED).not.toMatch(/Sync now/);
  });

  it('passes other permission errors through without asking', async () => {
    const asked: Permission[] = [];
    const request = withLocalNetwork({
      request: () => Promise.reject(new PermissionError('network')),
      ask: (p) => { asked.push(p); return Promise.resolve(true); },
      optional: true,
    });
    await expect(request('https://x', {})).rejects.toThrow('network');
    expect(asked).toEqual([]);
  });
});

describe('StatusBoard.whileSyncing', () => {
  const board = (): StatusBoard => { let text = ''; return new StatusBoard({ get: () => text, set: (t) => { text = t; return Promise.resolve(); } }); };

  it('clears the flag on an early return', async () => {
    const b = board();
    let during = false;
    await b.whileSyncing(() => { during = b.syncing; return Promise.resolve(); });
    expect(during).toBe(true);
    expect(b.syncing).toBe(false);
  });

  it('clears the flag when the work throws or is aborted', async () => {
    const b = board();
    await expect(b.whileSyncing(() => Promise.reject(new DOMException('Stopped', 'AbortError')))).rejects.toThrow();
    expect(b.syncing).toBe(false);
  });
});

describe('hostRequest', () => {
  it('sends through the host\'s own ctx.http.fetch (0.1.2 wrapped itself and never sent anything)', async () => {
    const urls: string[] = [];
    const request = hostRequest({
      http: { fetch: (url: string) => { urls.push(url); return Promise.resolve(ok()); } },
      permissions: { request: () => Promise.resolve(false) },
      logger: { warn: () => undefined },
    });
    const outcome = await postBatch({ request, sleep: () => Promise.resolve() }, 'https://people.tail230321.ts.net/api/v1/events', { method: 'POST' });
    expect(urls).toEqual(['https://people.tail230321.ts.net/api/v1/events']);
    expect(outcome.kind).not.toBe('retry');
    expect(outcome.kind).not.toBe('failed');
  });
});
