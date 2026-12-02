/** The hidden settings' contents: high-water marks and the last result, as JSON text. */

import type { Mark } from './sources.js';
import type { Marks } from './sync.js';

const isMark = (value: unknown): value is Mark =>
  typeof value === 'object' && value !== null
  && 'at' in value && typeof value.at === 'number' && Number.isFinite(value.at)
  && 'key' in value && typeof value.key === 'string';

/** Stored marks, or `undefined` when there are none yet (or they are unreadable). */
export function parseMarks(text: string): Marks | undefined {
  if (!text) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { friends, meetings, notifications, profiles, visits, presenceAt } = record;
  if (!isMark(friends) || !isMark(meetings) || !isMark(notifications) || !isMark(profiles) || !isMark(visits)) return undefined;
  if (typeof presenceAt !== 'number') return undefined;
  return { friends, meetings, notifications, profiles, visits, presenceAt };
}

export interface Status {
  readonly lastSyncAt: number;
  readonly totalSent: number;
  readonly lastError: string;
}

export const EMPTY_STATUS: Status = { lastSyncAt: 0, totalSent: 0, lastError: '' };

export function parseStatus(text: string): Status {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return EMPTY_STATUS;
    const { lastSyncAt, totalSent, lastError } = value as Record<string, unknown>;
    return {
      lastSyncAt: typeof lastSyncAt === 'number' ? lastSyncAt : 0,
      totalSent: typeof totalSent === 'number' ? totalSent : 0,
      lastError: typeof lastError === 'string' ? lastError : '',
    };
  } catch {
    return EMPTY_STATUS;
  }
}
