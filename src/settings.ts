/**
 * Settings schema.
 *
 * The visible rows are the connection and what to send. `marks` and `status` are hidden: the
 * plugin keeps its high-water marks and its last result there, so they survive reloads and
 * updates through the bridge's state store like any other setting.
 */

import type { SettingsSchema, SettingsValues } from '@vrcnext/plugin-api';

export const settings = {
  enabled: {
    kind: 'boolean',
    label: 'Send to seenbook',
    description: 'Off stops sending; nothing is lost, the next sync picks up where the last one ended.',
    default: true,
  },
  serverUrl: {
    kind: 'string',
    format: 'url',
    label: 'Server URL',
    description: 'Where seenbook runs, e.g. https://seenbook.example.com. Events go to /api/v1/events under it.',
    default: '',
    placeholder: 'https://seenbook.example.com',
  },
  token: {
    kind: 'string',
    format: 'password',
    label: 'Token',
    description:
      "A seenbook client token (sb_…), made under Settings › Observers & tokens with platform vrchat. Masked here, but stored in plain text in the bridge's state.json.",
    default: '',
    placeholder: 'sb_…',
  },
  startFrom: {
    kind: 'select',
    label: 'Start from',
    description: 'Where the first sync begins. Changing it later has no effect until you press "Start over".',
    default: 'now',
    options: [
      { value: 'now', label: 'Now', description: 'Only what happens from here on; for a history you already imported.' },
      { value: 'everything', label: 'Everything', description: "All of VRCNext's history, then everything new." },
    ],
  },
  sendFriendLog: { kind: 'boolean', label: 'Friend log', description: 'Status, world, bio and friendship changes of your friends.', default: true },
  sendInstancePlayers: { kind: 'boolean', label: 'Instance players', description: 'Who joined and left your instances, and meetings.', default: true },
  sendNotifications: { kind: 'boolean', label: 'Notifications', description: 'Who sent you a notification, and who you blocked.', default: true },
  sendProfiles: { kind: 'boolean', label: 'Profiles', description: 'The profiles VRCNext cached: bio, pronouns, badges, links, picture.', default: true },
  answerLookups: {
    kind: 'boolean',
    label: 'Answer lookups',
    description: "When you open someone's page, seenbook asks for their current VRChat profile; this checks for such requests every 30 seconds.",
    default: true,
  },
  marks: { kind: 'string', label: 'Sync position', default: '', hidden: true },
  status: { kind: 'string', label: 'Last result', default: '', hidden: true },
} as const satisfies SettingsSchema;

export type Settings = SettingsValues<typeof settings>;

/** The settings a sync depends on; a change to any of them is a reason to sync again. */
export const CONNECTION_KEYS = ['enabled', 'serverUrl', 'token', 'sendFriendLog', 'sendInstancePlayers', 'sendNotifications', 'sendProfiles'] as const;
