/**
 * The parts of seenbook's ingestion schema this plugin sends.
 *
 * The authoritative schema is `packages/shared/src/events.ts` in the seenbook repository (zod);
 * these are hand-written types for the subset VRChat sources produce, because nothing outside
 * this repository can be imported into a plugin.
 */

export const EVENT_SCHEMA_VERSION = 1;

/** The server takes at most this many events per batch. */
export const MAX_BATCH_EVENTS = 5000;

export type ContextType = 'world' | 'instance';

export interface ContextInput {
  readonly type: ContextType;
  readonly id: string;
  readonly name?: string;
  readonly parent?: { readonly type: ContextType; readonly id: string; readonly name?: string };
}

export interface AvatarInput {
  readonly key: string;
  readonly url: string;
}

/** A presence event's direction (a named type, so the protocol check does not read it as a VRCNext action). */
export type PresenceAction = 'join' | 'leave';

export type Relationship = 'none' | 'friend' | 'blocked';

export interface AccountInput {
  readonly id: string;
  readonly displayName?: string;
  readonly avatar?: AvatarInput;
  readonly bio?: string | null;
  readonly pronouns?: string | null;
  readonly status?: string;
  readonly activity?: string | null;
  readonly createdAt?: string;
  readonly badges?: readonly ProfileBadge[];
  readonly connections?: readonly { readonly type: string; readonly name: string }[];
  readonly relationship?: Relationship;
}

/** A profile badge: the label people see, the platform's id, and a longer description if there is one. */
export interface ProfileBadge {
  readonly id?: string;
  readonly label: string;
  readonly detail?: string;
}

interface EventBase {
  readonly id: string;
  /** Epoch milliseconds. */
  readonly at: number;
  readonly account: AccountInput;
}

export type SeenbookEvent =
  | (EventBase & { readonly type: 'account_seen'; readonly context?: ContextInput; readonly occurrenceId?: string; readonly sighting?: false })
  | (EventBase & { readonly type: 'presence'; readonly context: ContextInput; readonly action: PresenceAction })
  | (EventBase & {
      readonly type: 'attribute_change';
      readonly field: string;
      readonly value: string | null;
      readonly previous?: string | null;
      readonly context?: ContextInput;
    })
  | (EventBase & { readonly type: 'avatar'; readonly avatar: AvatarInput; readonly current: false });

export interface ObserverInput {
  readonly accountId: string;
  readonly accountName?: string;
}

/** What the server answers for an accepted batch. */
export interface IngestResult {
  readonly accepted: number;
  readonly duplicates: number;
  readonly rejected: readonly { readonly index: number; readonly error: string }[];
}
