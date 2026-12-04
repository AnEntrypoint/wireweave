import { decide } from './decide.js';

export const AUTOMOD_ACTIONS = ['flag', 'delete', 'timeout'];
export const AUTOMOD_WORDS = 100;
export const AUTOMOD_TIMEOUT_MIN = 10;
export const RAID_LEVEL = 2;
const WORD_MAX = 60;
const within = (v, low, high) => { const n = Math.floor(Number(v) || 0); return n >= low ? Math.min(n, high) : 0; };

export const automodFrom = (rules, writtenAt) => {
  const set = rules.automod;
  if (!set || typeof set !== 'object') return null;
  const words = (Array.isArray(set.words) ? set.words : []).map((w) => String(w).normalize('NFKC').toLowerCase().trim().slice(0, WORD_MAX)).filter(Boolean).slice(0, AUTOMOD_WORDS);
  const burst = within(set.burst?.count, 2, 100) && within(set.burst?.seconds, 1, 600) ? { count: within(set.burst.count, 2, 100), seconds: within(set.burst.seconds, 1, 600) } : null;
  const raid = within(set.raid?.joins, 2, 500) && within(set.raid?.seconds, 10, 3600) ? { joins: within(set.raid.joins, 2, 500), seconds: within(set.raid.seconds, 10, 3600) } : null;
  const links = set.links === true;
  if (!words.length && !links && !burst && !raid) return null;
  return { words, links, burst, raid, action: AUTOMOD_ACTIONS.includes(set.action) ? set.action : 'flag', since: Math.max(0, Math.floor(Number(set.since) || 0)) || writtenAt };
};

const plain = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '');
const LINK = /(?:https?:\/\/|www\.)\S+/i;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A word matches only on its own; letters and digits of any script count as part of a word.
const holdsWord = (text, word) => !!word && new RegExp('(?<![\\p{L}\\p{N}])' + escape(word) + '(?![\\p{L}\\p{N}])', 'u').test(text);

export const automodExempt = (state, subject, channel) => subject === state.owner || !!(state.members.get(subject) || []).length || decide({ state, subject, permission: 'manage-messages', channel }).allow;

export const holdsAnyWord = (content, words) => {
  const text = plain(content);
  return !!words?.length && words.some((word) => holdsWord(text, plain(word).trim()));
};

// recent: the created_at of this author's other messages in the channel.
export const automodRule = (state, { pubkey, content, at, channel = null, recent = [] }) => {
  const set = state.rules.automod;
  if (!set || at < set.since || automodExempt(state, pubkey, channel)) return '';
  const text = plain(content);
  if (set.words.some((word) => holdsWord(text, word))) return 'word';
  if (set.links && LINK.test(text)) return 'link';
  if (set.burst && recent.filter((t) => t <= at && at - t < set.burst.seconds).length + 1 > set.burst.count) return 'burst';
  return '';
};
