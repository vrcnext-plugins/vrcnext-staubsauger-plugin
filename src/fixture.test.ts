// Shared test fixture: seenbook importer's VRCNext fixture in an in-memory SQLite, behind a
// fake of `ctx.sql.rows`. Named `*.test.ts` so the bridge never bundles it; it has no tests.

import { DatabaseSync } from 'node:sqlite';

import type { SqlRow, SqlValue } from '@vrcnext/plugin-api';

export const SELF = 'usr_00000000-0000-0000-0000-000000000001';
export const IMAGE = 'https://api.vrchat.cloud/api/1/image/file_6c13094c-597d-4110-83f0-d59c5587ed5f/1/800';

const SCHEMA = `
CREATE TABLE friend_events (id TEXT PRIMARY KEY, type TEXT, timestamp TEXT, friend_id TEXT, friend_name TEXT, friend_image TEXT,
    world_id TEXT, world_name TEXT, world_thumb TEXT, location TEXT, old_value TEXT, new_value TEXT, left_at TEXT);
CREATE TABLE events (id TEXT PRIMARY KEY, type TEXT, timestamp TEXT, world_id TEXT, world_name TEXT, location TEXT, user_id TEXT, user_name TEXT,
    notif_id TEXT, notif_type TEXT, sender_id TEXT, sender_name TEXT, message TEXT, left_at TEXT);
CREATE TABLE event_players (event_id TEXT, user_id TEXT, display_name TEXT, image TEXT, joined_at TEXT, left_at TEXT);
CREATE TABLE user_tracking (user_id TEXT PRIMARY KEY, display_name TEXT, image TEXT, last_seen TEXT, profile_cached_at TEXT, profile_bio TEXT,
    profile_pronouns TEXT, profile_status TEXT, profile_status_desc TEXT, profile_is_friend INTEGER, profile_date_joined TEXT, profile_badges TEXT, profile_bio_links TEXT);
CREATE TABLE image_versions (key TEXT PRIMARY KEY, url TEXT);
`;

export const DATA = `
INSERT INTO friend_events VALUES
    ('f1', 'friend_offline', '2024-01-01T00:00:00Z', 'usr_a', 'Alice', '${IMAGE}', '', '', '', '', '', '', NULL),
    ('f2', 'friend_offline', '2024-01-01T01:00:00Z', 'usr_a', 'Alice', '${IMAGE}', '', '', '', '', '', '', NULL),
    ('f3', 'friend_gps', '2024-01-01T02:00:00.1234567Z', 'usr_a', 'Alice', '', 'wrld_x', 'Home', '', 'wrld_x:1~region(eu)', '', '', NULL),
    ('f4', 'friend_gps', '2024-01-01T03:00:00+00:00', 'usr_a', 'Alice', '', 'wrld_x', 'Home', '', 'wrld_x:2', '', '', NULL),
    ('f5', 'friend_bio', '2024-01-01T04:00:00Z', 'usr_a', 'Alice', '', '', '', '', '', 'old', 'new', NULL),
    ('f6', 'friend_added', '2024-01-01T05:00:00Z', 'usr_b', 'Bob', '', '', '', '', '', '', '', NULL);
INSERT INTO events VALUES
    ('e1', 'instance_join', '2024-01-02T00:00:00Z', 'wrld_x', 'Home', 'wrld_x:3~nonce(N)', '', '', '', '', '', '', '', NULL),
    ('e2', 'notification', '2024-01-02T01:00:00Z', '', '', '', '', '', 'not_1', 'invite', 'usr_b', 'Bob', '', NULL),
    ('e3', 'moderation', '2024-01-02T02:00:00Z', '', '', '', 'usr_c', 'Carol', '', 'block', '', '', 'on', NULL),
    ('e4', 'video_url', '2024-01-02T03:00:00Z', '', '', '', '', '', '', '', '', '', '', NULL);
INSERT INTO event_players VALUES
    ('e1', '${SELF}', 'Me', '', '["2024-01-02T00:00:00Z"]', '[]'),
    ('e1', 'usr_a', 'Alice', '', '["2024-01-02T00:00:05Z"]', '["2024-01-02T00:30:00Z"]'),
    ('e1', 'usr_b', 'Bob', '', '', ''),
    ('e0', '${SELF}', 'Me', '', '', '');
INSERT INTO user_tracking VALUES
    ('usr_a', 'Alice', 'http://localhost:1/imgcache/Users/usr_a.png', '2024-01-03T00:00:00Z', '2024-01-03T00:00:00Z', 'new', 'she/her', 'busy', 'working',
     1, '2020-05-06', '[{"badgeId":"bdg_1","badgeName":"Supporter","badgeDescription":"Supported VRChat"},{"badgeName":"Mobile Hero"},{"nothing":1}]', '["https://example.com"]'),
    ('usr_z', 'Nobody', '', '', '', '', '', '', '', 0, '', '[]', '[]');
INSERT INTO image_versions VALUES ('Users/usr_a', 'https://api.vrchat.cloud/api/1/image/file_7a6ccc1c-a09e-4a19-b359-c2daaf1d331a/3/800');
`;

/** An in-memory VRCNext database and a `rows` function shaped like `ctx.sql.rows`. */
export function fixture(data = DATA): { db: DatabaseSync; rows: (sql: string, params: readonly SqlValue[]) => Promise<readonly SqlRow[]> } {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA + data);
  return {
    db,
    rows: (sql, params) => Promise.resolve(db.prepare(sql).all(...(params as (string | number | null)[])) as unknown as SqlRow[]),
  };
}
