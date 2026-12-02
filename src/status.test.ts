import { describe, expect, it } from 'vitest';

import { StatusBoard } from './status.js';

function board() {
  let stored = '';
  let renders = 0;
  const b = new StatusBoard({ get: () => stored, set: (text) => { stored = text; return Promise.resolve(); } }, () => 1000);
  b.onChange = () => { renders++; };
  return { b, renders: () => renders };
}

describe('status board', () => {
  it('re-renders as a sync starts, fails and succeeds', async () => {
    const { b, renders } = board();
    b.setSyncing(true);
    expect(b.view().syncing).toBe(true);
    expect(renders()).toBe(1);
    await b.record(0, 'the bridge went away');
    b.setSyncing(false);
    expect(renders()).toBe(3);
    expect(b.view()).toMatchObject({ syncing: false, lastError: 'the bridge went away', lastSyncAt: 1000 });
    await b.record(5, '');
    expect(renders()).toBe(4);
    expect(b.view()).toMatchObject({ lastError: '', totalSent: 5 });
  });

  it('adds up events sent and shows a note', async () => {
    const { b } = board();
    await b.record(3, '');
    await b.record(4, '');
    b.setNote('Waiting');
    expect(b.view()).toMatchObject({ totalSent: 7, note: 'Waiting' });
  });
});
