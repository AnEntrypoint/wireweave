const NAMESPACES = new Set(['ban', 'timeout', 'kick', 'vmod', 'srvkick', 'modnick', 'page', 'channels', 'roles', 'settings', 'unban', 'mute', 'pins', 'polls', 'selfroles', 'presence', 'account', 'nick', 'pageshare', 'discover', 'sound', 'radio', 'soundboard', 'soundboard-hide', 'soundboard-mute', 'voice-guests', 'voice-bridge-limits', 'thread', 'thread-mod', 'role', 'member', 'override', 'rules', 'channels-bridge', 'invite', 'invite-revoke', 'invite-use', 'admit', 'automod', 'epoch', 'key', 'bot', 'store', 'file', 'file-remove']);

const PREFIX = 'zellous-';

export const dtag = (ns, ...parts) => {
  if (!NAMESPACES.has(ns)) throw new Error('dtag: unknown namespace ' + ns);
  return [PREFIX + ns, ...parts].join(':');
};

export const parseDtag = (s) => {
  if (typeof s !== 'string' || !s.startsWith(PREFIX)) return null;
  const parts = s.slice(PREFIX.length).split(':');
  const ns = parts.shift();
  if (!NAMESPACES.has(ns)) return null;
  return { ns, parts };
};

// A newer version of one address needs a later second than the last. Addresses do not push each other:
// one shared counter let a burst of signals date a presence event half a minute ahead, which relays then
// held against the same person after a reload.
const STAMPS_KEPT = 2000;
const stamps = new Map();
export const replaceableTs = (address = '') => {
  const ts = Math.max(Math.floor(Date.now() / 1000), (stamps.get(address) || 0) + 1);
  stamps.delete(address);
  stamps.set(address, ts);
  if (stamps.size > STAMPS_KEPT) stamps.delete(stamps.keys().next().value);
  return ts;
};
export const replaceableLead = (address = '') => Math.max(0, (stamps.get(address) || 0) + 1 - Math.floor(Date.now() / 1000));
