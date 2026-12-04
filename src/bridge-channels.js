import { dtag } from './dtag.js';
import { normalizeChannelData } from './channels-normalize.js';

export const BRIDGE_CHANNELS_MAX = 200;
export const BRIDGE_CATEGORIES_MAX = 50;
const TYPES = new Set(['text', 'voice', 'announcement', 'forum', 'threaded']);
const ID_RE = /^(?!th-)[\w.:-]{1,80}$/;
const BRIDGE_POSITION = 10000;
export const BRIDGE_TOPIC_MAX = 300;

export const bridgeChannelsDtag = (serverId) => dtag('channels-bridge', serverId);

const bare = (id) => String(id).replace(/^room-/, '');
const label = (v) => String(v ?? '').trim().slice(0, 80);
const order = (v) => BRIDGE_POSITION + (Number.isFinite(v) ? Math.max(0, Math.min(Math.floor(v), BRIDGE_POSITION)) : 0);
// A topic is plain words: anything in angle brackets, hidden or turning the text around is left out.
const topicOf = (v) => (typeof v === 'string' ? v.replace(/<[^<>]*>/g, ' ').replace(/[<>\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, BRIDGE_TOPIC_MAX) : '');
const idOf = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null);

export const parseBridgeChannels = (content) => {
  let data;
  try { data = JSON.parse(content); } catch { return null; }
  if (!data || typeof data !== 'object' || !Array.isArray(data.channels)) return null;
  const norm = normalizeChannelData({ channels: data.channels, categories: Array.isArray(data.categories) ? data.categories : [] });
  const categories = norm.categories.slice(0, BRIDGE_CATEGORIES_MAX)
    .map((c) => ({ id: idOf(c.id), name: label(c.name), position: order(c.position), bridged: true }))
    .filter((c) => c.id && c.name);
  const channels = norm.channels.slice(0, BRIDGE_CHANNELS_MAX)
    .map((c) => ({ id: idOf(c.id), name: label(c.name), type: c.type, categoryId: idOf(c.categoryId), parentChannelId: idOf(c.parentChannelId) || undefined, position: order(c.position), bridged: true, ...(topicOf(c.topic) ? { topic: topicOf(c.topic) } : {}), ...(c.nsfw === true ? { nsfw: true } : {}) }))
    .filter((c) => c.id && c.name && TYPES.has(c.type));
  return { channels, categories };
};

const voiceName = (c) => (c.type === 'voice' ? c.name.toLowerCase() : null);

export const mergeBridgeChannels = (own, lists) => {
  const categories = own.categories.slice();
  const channels = own.channels.slice();
  const categoryIds = new Set(categories.map((c) => bare(c.id)));
  const channelIds = new Set(channels.map((c) => bare(c.id)));
  const voices = new Set(channels.map(voiceName).filter(Boolean));
  for (const list of lists) {
    for (const category of list.categories) {
      if (categoryIds.has(bare(category.id))) continue;
      categoryIds.add(bare(category.id));
      categories.push(category);
    }
    for (const channel of list.channels) {
      if (channelIds.has(bare(channel.id)) || voices.has(voiceName(channel))) continue;
      channelIds.add(bare(channel.id));
      if (voiceName(channel)) voices.add(voiceName(channel));
      const category = categories.find((c) => channel.categoryId && bare(c.id) === bare(channel.categoryId));
      channels.push({ ...channel, categoryId: category ? category.id : null });
    }
  }
  const known = new Set(channels.map((c) => c.id));
  return { categories, channels: channels.map((c) => (c.bridged && c.parentChannelId && !known.has(c.parentChannelId) ? { ...c, parentChannelId: undefined } : c)) };
};
