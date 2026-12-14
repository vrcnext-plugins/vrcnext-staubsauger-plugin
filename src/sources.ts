/**
 * VRCNext's tables, read page by page past a high-water mark, and mapped to seenbook events
 * exactly as seenbook's importer (`packages/importer/src/vrcnext.ts`) maps them — same SQL
 * expressions, same event ids — so live data lines up with an earlier import.
 *
 * Each source pages on `(at, key)`: `at` is the row's time in epoch milliseconds and `key` its
 * primary key as text, the tiebreak for rows sharing a millisecond.
 */

import type { SqlRow, SqlValue } from '@vrcnext/plugin-api';

import type { ProfileBadge, SeenbookEvent } from './seenbook.js';
import { clip, type Emitter, placeContext, type Row, sqlMillis, vrchatAvatar } from './vrchat.js';

/** A position in one source: everything at or before it has been sent. */
export interface Mark {
  readonly at: number;
  readonly key: string;
}

/**
 * Rows per page. VRCNext's text columns hold bios of up to 8000 characters, twice in a bio
 * change, and the bridge caps a result at 8 MiB, so pages stay small enough for the worst case.
 */
export const PAGE_ROWS = 250;

/** `(at, key)` strictly after the mark; `?3` = 1 also takes the mark's own row. */
const AFTER = '(at > ?1 OR (at = ?1 AND (key > ?2 OR (?3 = 1 AND key = ?2))))';
const PAGE = `${AFTER} ORDER BY at, key LIMIT ?4`;

export const pageParams = (mark: Mark, inclusive: boolean, limit: number): readonly SqlValue[] =>
  [mark.at, mark.key, inclusive ? 1 : 0, limit];

export const FRIEND_EVENTS = `SELECT * FROM (SELECT ${sqlMillis('timestamp')} AS at, CAST(id AS TEXT) AS key, type, friend_id AS user,
    friend_name AS name, friend_image AS image, location, world_name AS worldName, old_value AS oldValue, new_value AS newValue
    FROM friend_events WHERE friend_id != '') WHERE at IS NOT NULL AND ${PAGE}`;

const eventsOf = (types: string): string => `SELECT * FROM (SELECT ${sqlMillis('timestamp')} AS at, CAST(id AS TEXT) AS key, type,
    CASE WHEN type = 'notification' THEN sender_id ELSE user_id END AS user,
    CASE WHEN type = 'notification' THEN sender_name ELSE user_name END AS name,
    location, world_name AS worldName, notif_id AS notifId, notif_type AS notifType, message
    FROM events WHERE type IN (${types})) WHERE at IS NOT NULL AND ${PAGE}`;

/** Meetings VRCNext recorded: first time and again. */
export const MEETINGS = eventsOf(`'first_meet', 'meet_again'`);
/** Notifications from someone, and blocks. */
export const NOTIFICATIONS = eventsOf(`'notification', 'moderation'`);
/** The owner's own instance visits; who was there comes from event_players. */
export const VISITS = eventsOf(`'instance_join'`);

/**
 * The cached profile of everyone VRCNext knows, at the time it was cached or the person last
 * seen. The joined `image_versions` row maps VRCNext's local image cache back to VRChat's link.
 */
export const SNAPSHOTS = `SELECT * FROM (SELECT max(ifnull(${sqlMillis("nullif(t.profile_cached_at, '')")}, 0), ifnull(${sqlMillis("nullif(t.last_seen, '')")}, 0)) AS at,
    t.user_id AS key, t.display_name AS name, t.image, v.url AS imageVersion, ifnull(${sqlMillis("nullif(t.profile_cached_at, '')")}, 0) AS cached,
    t.profile_bio AS bio, t.profile_pronouns AS pronouns, t.profile_status AS status, t.profile_status_desc AS statusDesc,
    t.profile_is_friend AS isFriend, t.profile_date_joined AS joined, t.profile_badges AS badges, t.profile_bio_links AS links
    FROM user_tracking t LEFT JOIN image_versions v ON v.key = 'Users/' || t.user_id) WHERE at > 0 AND ${PAGE}`;

/** Who was in the given visits; `?1…?n` are event ids. */
export const playersSql = (count: number): string =>
  `SELECT CAST(event_id AS TEXT) AS eventId, user_id AS user, display_name AS name, joined_at AS joinedAt, left_at AS leftAt
    FROM event_players WHERE event_id IN (${Array.from({ length: count }, (_, i) => `?${String(i + 1)}`).join(', ')})`;

// ── Reading rows ────────────────────────────────────────────────────────────────────────────

const text = (row: SqlRow, column: string): string | null => {
  const value = row[column];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
};
/** `null` for an empty string too, where VRCNext writes '' for nothing. */
const nonEmpty = (value: string | null): string | null => (value === '' ? null : value);
const str = (row: SqlRow, column: string): string => text(row, column) ?? '';
const num = (row: SqlRow, column: string): number => {
  const value = row[column];
  return typeof value === 'number' ? value : Number(value ?? 0) || 0;
};

/** The position a row stands at, for advancing a mark past it. */
export const markOf = (row: SqlRow): Mark => ({ at: num(row, 'at'), key: str(row, 'key') });

const baseRow = (row: SqlRow): Row => ({ at: num(row, 'at'), user: str(row, 'user'), name: text(row, 'name') });

// ── Mapping ─────────────────────────────────────────────────────────────────────────────────

const present = (events: readonly (SeenbookEvent | null)[]): SeenbookEvent[] => events.filter((e): e is SeenbookEvent => e !== null);

/** A friend-log row; `self` is skipped. */
export function friendEvent(emit: Emitter, sql: SqlRow, self: string): SeenbookEvent[] {
  const row = baseRow(sql);
  if (!row.user || row.user === self) return [];
  const id = `vn:fe:${str(sql, 'key')}`;
  const avatar = emit.avatar(`${id}:a`, row, text(sql, 'image'));
  const oldValue = text(sql, 'oldValue');
  const newValue = text(sql, 'newValue');
  switch (str(sql, 'type')) {
    case 'friend_gps': return present([avatar, emit.world(id, row, text(sql, 'location'), text(sql, 'worldName'))]);
    case 'friend_online': return present([avatar, emit.status(id, row, 'online')]);
    case 'friend_offline': return present([avatar, emit.status(id, row, 'offline')]);
    case 'friend_status': return present([avatar, emit.status(id, row, newValue ?? '', oldValue)]);
    case 'friend_statusdesc': return present([avatar, emit.activity(id, row, newValue ?? '', oldValue)]);
    case 'friend_bio': return present([avatar, emit.change(id, row, 'bio', { value: newValue, previous: oldValue })]);
    case 'friend_added': return present([avatar, emit.relationship(id, row, 'friend')]);
    case 'friend_removed': return present([avatar, emit.relationship(id, row, 'none')]);
    default: return present([avatar]);
  }
}

/** A meeting, notification or moderation row from `events`; `self` is skipped. */
export function eventRow(emit: Emitter, sql: SqlRow, self: string): SeenbookEvent[] {
  const row = baseRow(sql);
  if (!row.user || row.user === self) return [];
  const id = `vn:ev:${str(sql, 'key')}`;
  switch (str(sql, 'type')) {
    case 'first_meet':
    case 'meet_again': {
      const context = placeContext(text(sql, 'location'), text(sql, 'worldName'));
      return [emit.seen(id, row, context, context?.id)];
    }
    case 'notification': return [emit.seen(id, row, null, nonEmpty(text(sql, 'notifId')) ?? str(sql, 'key'))];
    case 'moderation':
      if (text(sql, 'notifType') !== 'block') return [];
      return [emit.relationship(id, row, text(sql, 'message') === 'on' ? 'blocked' : 'none')];
    default: return [];
  }
}

const jsonList = (value: string | null): unknown[] => {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // VRCNext wrote plain strings here before it switched to JSON arrays.
    return [value];
  }
};

const times = (value: string | null): number[] =>
  jsonList(value).filter((t): t is string => typeof t === 'string').map((t) => Date.parse(t)).filter((t) => !Number.isNaN(t));

const field = (value: object, key: string): string | undefined => {
  const found: unknown = (value as Record<string, unknown>)[key];
  return typeof found === 'string' && found.trim() ? found.trim() : undefined;
};

/** VRChat badges as VRCNext caches them ({ badgeId, badgeName, badgeDescription }), in seenbook's badge shape. */
const badgeList = (value: string | null): ProfileBadge[] => jsonList(value).flatMap((b) => {
  if (typeof b !== 'object' || b === null) return [];
  const label = field(b, 'badgeName');
  if (!label) return [];
  const id = field(b, 'badgeId');
  const detail = field(b, 'badgeDescription');
  return [{ label: clip(label), ...(id && { id: clip(id) }), ...(detail && detail !== label && { detail: clip(detail, 2000) }) }];
});
const links = (value: string | null): { type: string; name: string }[] =>
  jsonList(value).filter((l): l is string => typeof l === 'string').map((url) => ({ type: 'website', name: clip(url) }));

/** One `user_tracking` row as a non-sighting with the cached profile; `self` gives nothing. */
export function snapshot(sql: SqlRow, self: string): SeenbookEvent | null {
  const user = str(sql, 'key');
  if (!user || user === self) return null;
  const at = num(sql, 'at');
  const image = text(sql, 'image');
  const avatar = vrchatAvatar(image?.startsWith('https://') ? image : text(sql, 'imageVersion'));
  const bio = str(sql, 'bio');
  const pronouns = str(sql, 'pronouns');
  const status = str(sql, 'status');
  const statusDesc = str(sql, 'statusDesc');
  const joined = str(sql, 'joined');
  const profile = num(sql, 'cached') ? {
    bio: bio ? clip(bio, 8000) : null,
    pronouns: pronouns ? clip(pronouns) : null,
    ...(status ? { status: clip(status) } : {}),
    activity: statusDesc ? clip(statusDesc, 8000) : null,
    ...(/^\d{4}-\d{2}-\d{2}$/.test(joined) ? { createdAt: `${joined}T00:00:00Z` } : {}),
    badges: badgeList(text(sql, 'badges')),
    connections: links(text(sql, 'links')),
  } : {};
  const name = text(sql, 'name');
  return {
    id: `vn:ut:${user}:${String(at)}`, type: 'account_seen', at, sighting: false,
    account: {
      id: user, ...(name ? { displayName: clip(name) } : {}), ...profile,
      ...(avatar !== null ? { avatar } : {}), ...(num(sql, 'isFriend') ? { relationship: 'friend' as const } : {}),
    },
  };
}

/**
 * The people in one visit: a join and a leave per stay, or a plain sighting when VRCNext kept
 * no times. `since` drops events at or before it; the visit itself is re-read while it lasts.
 */
export function playerEvents(emit: Emitter, visit: SqlRow, players: readonly SqlRow[], options: { self: string; since: number }): SeenbookEvent[] {
  const context = placeContext(text(visit, 'location'), text(visit, 'worldName'));
  if (context === null) return [];
  const visitId = str(visit, 'key');
  const visitAt = num(visit, 'at');
  const out: SeenbookEvent[] = [];
  for (const player of players) {
    const user = str(player, 'user');
    if (!user || user === options.self) continue;
    const base = { user, name: text(player, 'name') };
    const joins = times(text(player, 'joinedAt'));
    const leaves = times(text(player, 'leftAt'));
    if (joins.length === 0) {
      if (visitAt > options.since) out.push(emit.seen(`vn:ep:${visitId}:${user}`, { ...base, at: visitAt }, context, context.id));
      continue;
    }
    joins.forEach((at, i) => {
      if (at > options.since) out.push(emit.presence(`vn:ep:${visitId}:${user}:j${String(i)}`, { ...base, at }, context, 'join'));
      const left = leaves[i];
      if (left !== undefined && left > options.since) out.push(emit.presence(`vn:ep:${visitId}:${user}:l${String(i)}`, { ...base, at: left }, context, 'leave'));
    });
  }
  return out;
}
