import { bitsOf, rolesOf } from './resolve.js';

const entryOf = (channels, id) => (channels || []).find((c) => c && c.id === id) || null;

const lineFor = (channels, id) => {
  const entry = entryOf(channels, id);
  if (!entry) return null;
  if (!entry.parentChannelId) return [entry];
  const parent = entryOf(channels, entry.parentChannelId);
  return parent ? [parent, entry] : null;
};

export const isPublic = (channels, channelId) => {
  const line = lineFor(channels, channelId);
  return !!line && line.every((c) => !c.restricted);
};

const invited = (state, subject, id) => ['everyone', ...rolesOf(state, subject).map((r) => r.id), subject]
  .some((who) => state.overrides.get(id + ':' + who)?.allow.includes('view'));

export const mayList = ({ channels, channelId, subject, owner, state = null }) => {
  const line = lineFor(channels, channelId);
  if (!line) return false;
  const hidden = line.filter((c) => c.restricted);
  if (!hidden.length || (!!subject && subject === owner)) return true;
  if (!subject || !state || state.banned.has(subject)) return false;
  return bitsOf(state, subject).has('manage-channels') || hidden.every((c) => invited(state, subject, c.id));
};
