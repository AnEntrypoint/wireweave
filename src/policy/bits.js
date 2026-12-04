export const BITS = Object.freeze([
  'view', 'send', 'react', 'upload', 'thread', 'mention-everyone', 'invite',
  'voice-join', 'voice-speak', 'voice-video', 'screen-share', 'page-share',
  'edit-pages', 'manage-messages', 'manage-channels', 'manage-roles', 'manage-server',
  'timeout', 'mute', 'voice-moderate', 'nicknames', 'kick', 'ban', 'view-audit', 'automod', 'revoke-shares', 'manage-channel-keys',
  'cap-host:terminal', 'cap-view:terminal', 'cap-host:forward', 'cap-view:forward', 'cap-host:bot', 'cap-host:store',
  'publish-bridge-state', 'bridge-channels', 'bridge-delete', 'bridge-flag', 'admit', 'bridge-admit'
]);

export const BRIDGE_BITS = Object.freeze(['publish-bridge-state', 'bridge-channels', 'bridge-delete', 'bridge-flag', 'bridge-admit']);
const BRIDGE_ROLE_BITS = [...BRIDGE_BITS, 'voice-join', 'voice-speak'];
const HUMAN_BITS = BITS.filter((b) => !BRIDGE_BITS.includes(b));

const EVERYONE_BITS = ['view', 'send', 'react', 'upload', 'thread', 'invite', 'voice-join', 'voice-speak', 'voice-video', 'screen-share', 'page-share', 'cap-view:terminal', 'cap-view:forward'];
const EDITOR_BITS = ['edit-pages'];
const MODERATOR_BITS = ['timeout', 'mute', 'voice-moderate', 'nicknames', 'kick', 'admit'];

export const OWNER_POSITION = 1000;
export const EVERYONE = 'everyone';
export const BRIDGE = 'bridge';

export const BUILTIN_ROLES = Object.freeze({
  everyone: Object.freeze({ id: EVERYONE, name: 'Everyone', position: 0, allow: EVERYONE_BITS }),
  bridge: Object.freeze({ id: BRIDGE, name: 'Bridge', position: 1, allow: BRIDGE_ROLE_BITS }),
  editor: Object.freeze({ id: 'editor', name: 'Editor', position: 400, allow: EDITOR_BITS }),
  moderator: Object.freeze({ id: 'moderator', name: 'Moderator', position: 600, allow: MODERATOR_BITS }),
  admin: Object.freeze({ id: 'admin', name: 'Admin', position: 800, allow: HUMAN_BITS })
});

export const MAX_ROLES = 100;
export const MAX_MEMBER_ROLES = 50;
export const MAX_CHANNEL_OVERRIDES = 500;
export const FUTURE_SKEW_S = 120;

export const MODERATION = Object.freeze({
  ban: 'ban', unban: 'ban', srvkick: 'ban', timeout: 'timeout', mute: 'mute',
  kick: 'kick', vmod: 'voice-moderate', modnick: 'nicknames'
});

const KNOWN = new Set(BITS);
export const cleanBits = (list) => (Array.isArray(list) ? [...new Set(list.filter((b) => KNOWN.has(b)))] : []);
