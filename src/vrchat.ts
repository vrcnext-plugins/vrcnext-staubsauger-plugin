/**
 * VRChat helpers, ported from seenbook's importer (`packages/importer/src/vrchat.ts`).
 *
 * Kept line-for-line equivalent in behaviour, so an event this plugin sends names the same
 * places, avatars and values as the one the importer sent for the same row.
 */

import type { AccountInput, AvatarInput, ContextInput, PresenceAction, Relationship, SeenbookEvent } from './seenbook.js';

/** Locations VRChat reports when there is no world to name. */
const NO_WORLD = /^(?:private|offline|traveling|)$/;

const SHORT = 300;
const ID = 200;
const LONG = 8000;

export const clip = (text: string, max = SHORT): string => (text.length > max ? text.slice(0, max) : text);
const clipLong = (text: string): string => clip(text, LONG);

export interface Location {
  readonly worldId: string;
  /** The instance without its nonce, so every client names the same instance the same way. */
  readonly instanceId: string | null;
  readonly instanceName: string | null;
}

export function parsePlace(location: string | null | undefined): Location | null {
  if (location === null || location === undefined || NO_WORLD.test(location) || !location.startsWith('wrld_')) return null;
  const colon = location.indexOf(':');
  if (colon < 0) return { worldId: clip(location, ID), instanceId: null, instanceName: null };
  const instanceId = location.replace(/~nonce\([^)]*\)/, '');
  return { worldId: location.slice(0, colon), instanceId: clip(instanceId, ID), instanceName: location.slice(colon + 1).split('~')[0] ?? null };
}

export function worldContext(worldId: string, worldName: string | null | undefined): ContextInput {
  return { type: 'world', id: worldId, ...(worldName ? { name: clip(worldName) } : {}) };
}

/** The instance as a context with its world as parent, or just the world when the instance is unknown. */
export function placeContext(location: string | null | undefined, worldName: string | null | undefined): ContextInput | null {
  const parsed = parsePlace(location);
  if (parsed === null) return null;
  const world = worldContext(parsed.worldId, worldName);
  if (parsed.instanceId === null) return world;
  const name = worldName ? `${worldName} #${parsed.instanceName ?? ''}` : null;
  return { type: 'instance', id: parsed.instanceId, ...(name !== null ? { name: clip(name) } : {}), parent: world };
}

const VRCHAT_FILE = /^https:\/\/api\.vrchat\.cloud\/api\/1\/(?:file|image)\/(file_[0-9a-f-]{36})\/(\d+)(?:\/|$)/;

/**
 * A VRChat image link as an avatar: keyed by file id and version, pointing the server at the
 * 256 px rendition. VRCNext's local image cache and the old CloudFront thumbnails give `null`,
 * so nothing that only resolves on this machine ever leaves it.
 */
export function vrchatAvatar(url: string | null | undefined): AvatarInput | null {
  const match = url ? VRCHAT_FILE.exec(url) : null;
  if (match === null) return null;
  const [, file, version] = match;
  if (file === undefined || version === undefined) return null;
  return { key: `${file}/${version}`, url: `https://api.vrchat.cloud/api/1/image/${file}/${version}/256` };
}

export const account = (id: string, displayName: string | null | undefined): AccountInput =>
  ({ id, ...(displayName ? { displayName: clip(displayName) } : {}) });

/**
 * Remembers the last value sent per account and field within one sync, so runs of the same
 * status or world collapse into one event, and each avatar goes out once per account.
 */
export class Collapser {
  readonly #last = new Map<string, string>();
  readonly #avatars = new Set<string>();

  /** True when the value differs from the last one sent for this account and field. */
  changed(user: string, field: string, value: string): boolean {
    const key = `${field}\u0000${user}`;
    if (this.#last.get(key) === value) return false;
    this.#last.set(key, value);
    return true;
  }

  newAvatar(user: string, avatar: AvatarInput): boolean {
    const key = `${user}\u0000${avatar.key}`;
    if (this.#avatars.has(key)) return false;
    this.#avatars.add(key);
    return true;
  }
}

/** One mapped source row: the time it happened and the account it is about. */
export interface Row {
  readonly at: number;
  readonly user: string;
  readonly name: string | null;
}

/** Builders for the events every VRChat source produces, sharing the collapse state. */
export class Emitter {
  readonly #collapse: Collapser;

  constructor(collapse: Collapser) {
    this.#collapse = collapse;
  }

  status(id: string, row: Row, value: string, previous?: string | null): SeenbookEvent | null {
    if (!value || !this.#collapse.changed(row.user, 'status', value)) return null;
    return { id, type: 'attribute_change', at: row.at, account: account(row.user, row.name), field: 'status', value: clip(value), ...(previous ? { previous: clip(previous) } : {}) };
  }

  activity(id: string, row: Row, value: string, previous?: string | null): SeenbookEvent | null {
    if (!this.#collapse.changed(row.user, 'activity', value)) return null;
    return {
      id, type: 'attribute_change', at: row.at, account: account(row.user, row.name), field: 'activity',
      value: value ? clipLong(value) : null, ...(previous ? { previous: clipLong(previous) } : {}),
    };
  }

  /** A friend's location as seen in the friends list: a value of the world's value set, not a sighting. */
  world(id: string, row: Row, location: string | null, worldName: string | null): SeenbookEvent | null {
    const parsed = parsePlace(location);
    if (parsed === null || !this.#collapse.changed(row.user, 'world', parsed.worldId)) return null;
    return {
      id, type: 'attribute_change', at: row.at, account: account(row.user, row.name), field: 'activity',
      value: clip(worldName !== null && worldName !== '' ? worldName : parsed.worldId), context: worldContext(parsed.worldId, worldName),
    };
  }

  change(id: string, row: Row, field: string, { value, previous }: { value: string | null; previous: string | null }): SeenbookEvent | null {
    if ((value ?? '') === (previous ?? '')) return null;
    return {
      id, type: 'attribute_change', at: row.at, account: account(row.user, row.name), field,
      value: value ? clipLong(value) : null, previous: previous ? clipLong(previous) : null,
    };
  }

  avatar(id: string, row: Row, url: string | null | undefined): SeenbookEvent | null {
    const avatar = vrchatAvatar(url);
    if (avatar === null || !this.#collapse.newAvatar(row.user, avatar)) return null;
    return { id, type: 'avatar', at: row.at, account: account(row.user, row.name), avatar, current: false };
  }

  relationship(id: string, row: Row, relationship: Relationship): SeenbookEvent {
    return { id, type: 'account_seen', at: row.at, account: { ...account(row.user, row.name), relationship }, sighting: false };
  }

  seen(id: string, row: Row, context: ContextInput | null, occurrenceId?: string): SeenbookEvent {
    return {
      id, type: 'account_seen', at: row.at, account: account(row.user, row.name),
      ...(context !== null ? { context } : {}), ...(occurrenceId ? { occurrenceId: clip(occurrenceId, ID) } : {}),
    };
  }

  presence(id: string, row: Row, context: ContextInput, action: PresenceAction): SeenbookEvent {
    return { id, type: 'presence', at: row.at, account: account(row.user, row.name), context, action };
  }
}

/** SQL for a text timestamp as epoch milliseconds; handles Z, offsets and any number of fraction digits. */
export const sqlMillis = (column: string): string => `CAST(round(unixepoch(${column}, 'subsec') * 1000) AS INTEGER)`;
