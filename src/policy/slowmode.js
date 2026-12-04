import { lineOf, decide } from './decide.js';

export const SLOWMODE_MAX_S = 21600;
export const SLOWMODE_CHANNELS = 200;

export const slowmodeFrom = (rules, writtenAt) => {
  const set = rules.slowmode && typeof rules.slowmode === 'object' && !Array.isArray(rules.slowmode) ? rules.slowmode : {};
  const out = new Map();
  for (const [channel, value] of Object.entries(set).slice(0, SLOWMODE_CHANNELS)) {
    const seconds = Math.min(SLOWMODE_MAX_S, Math.floor(Number(value) || 0));
    if (seconds > 0) out.set(channel, { seconds, since: Math.max(0, Math.floor(Number(rules.slowmodeSince?.[channel]) || 0)) || writtenAt });
  }
  return out;
};

// A thread without its own setting takes its parent's; each is still counted on its own.
export const slowmodeOf = (state, channel) => {
  for (const id of lineOf(state, channel).reverse()) { const set = state.rules.slowmode?.get(id); if (set) return set; }
  return null;
};

export const slowmodeFor = (state, subject, channel) => {
  const set = slowmodeOf(state, channel);
  return set && !decide({ state, subject, permission: 'manage-messages', channel }).allow ? set.seconds : 0;
};

// Judged against the author's previous message whether or not that one was shown, so the answer for a message
// depends only on it and the one before it, and every reader holding both agrees. The clock is created_at.
export const slowmodeHidden = (state, channel, messages) => {
  const set = slowmodeOf(state, channel);
  const hidden = new Set();
  if (!set) return hidden;
  const last = new Map();
  const paced = new Map();
  const ordered = [...messages].filter((m) => m.userId && m.type !== 'system').sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : 1));
  for (const m of ordered) {
    const at = Math.floor(m.timestamp / 1000);
    const before = last.get(m.userId);
    last.set(m.userId, at);
    if (before === undefined || before < set.since || at - before >= set.seconds) continue;
    if (!paced.has(m.userId)) paced.set(m.userId, slowmodeFor(state, m.userId, channel) > 0);
    if (paced.get(m.userId)) hidden.add(m.id);
  }
  return hidden;
};
