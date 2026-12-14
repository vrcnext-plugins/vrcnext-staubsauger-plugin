/**
 * A looked-up profile as a seenbook event.
 *
 * The same fields and clipping as a cached profile in `snapshot` (`src/sources.ts`), from the
 * profile VRCNext fetched just now instead of its `user_tracking` row. VRCNext's profile carries
 * no badges or bio links, so those are left out rather than sent empty.
 */

import type { VrcUser } from '@vrcnext/plugin-api';

import type { SeenbookEvent } from './seenbook.js';
import { clip, vrchatAvatar } from './vrchat.js';

/**
 * `picture` is the profile picture's VRChat address, `''` when there is none to send; `at` is
 * when it was looked up, which also makes the event id unique per lookup.
 */
export function lookupEvent(user: VrcUser, picture: string, at: number): SeenbookEvent {
  const avatar = vrchatAvatar(picture);
  return {
    id: `vn:lk:${user.id}:${String(at)}`, type: 'account_seen', at, sighting: false,
    account: {
      id: user.id,
      ...(user.displayName ? { displayName: clip(user.displayName) } : {}),
      bio: user.bio ? clip(user.bio, 8000) : null,
      pronouns: user.pronouns ? clip(user.pronouns) : null,
      ...(user.status ? { status: clip(user.status) } : {}),
      activity: user.statusDescription ? clip(user.statusDescription, 8000) : null,
      ...(/^\d{4}-\d{2}-\d{2}$/.test(user.dateJoined) ? { createdAt: `${user.dateJoined}T00:00:00Z` } : {}),
      ...(avatar !== null ? { avatar } : {}),
      ...(user.isFriend ? { relationship: 'friend' as const } : {}),
    },
  };
}
