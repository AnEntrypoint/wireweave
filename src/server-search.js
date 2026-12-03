import { hexChannelId } from './channel-hex.js';

const SEARCH_LIMIT = 500;
const SEARCH_WAIT_MS = 6000;
const DELETION_CHUNK = 100;
const EMIT_GAP_MS = 120;

export function watchServer(chat, { serverId, channelIds, applyEdits, onChange }) {
  const subId = 'chat-search-' + serverId;
  const found = new Map();
  const watched = new Set();
  const deletions = [];
  let loading = true;
  let stopped = false;
  let timer = null;
  const list = () => applyEdits([...found.values()].filter((m) => !chat._isGone(m, serverId))).sort((a, b) => b.timestamp - a.timestamp);
  const emit = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; if (!stopped) onChange({ list: list(), loading }); }, EMIT_GAP_MS);
  };
  const watchDeletions = () => {
    const ids = [...found.keys()].filter((id) => !watched.has(id));
    for (let i = 0; i < ids.length; i += DELETION_CHUNK) {
      const id = subId + '-del-' + deletions.length;
      const chunk = ids.slice(i, i + DELETION_CHUNK);
      for (const target of chunk) watched.add(target);
      deletions.push(id);
      chat.pool.subscribe(id, [{ kinds: [5], '#e': chunk }], (event) => { if (chat.deletions.claim(event)) emit(); });
    }
  };
  const settle = () => { if (stopped || !loading) return; loading = false; watchDeletions(); emit(); };
  Promise.all(channelIds.map(async (id) => [await hexChannelId(id, serverId), id])).then((pairs) => {
    if (stopped) return;
    const channels = new Map(pairs);
    if (!channels.size) { settle(); return; }
    chat.pool.subscribe(subId, [{ kinds: [42], '#e': [...channels.keys()], limit: SEARCH_LIMIT }], (event) => {
      const root = (event.tags || []).find((t) => t[0] === 'e' && channels.has(t[1]));
      if (!root || found.has(event.id) || chat._isBlocked(serverId, event.pubkey, channels.get(root[1]), event.created_at)) return;
      found.set(event.id, { ...chat._eventToMsg(event), channelId: channels.get(root[1]) });
      if (!loading) watchDeletions();
      emit();
    }, chat.pool.eoseFromAll(settle, SEARCH_WAIT_MS));
  });
  return {
    snapshot: () => ({ list: list(), loading }),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      chat.pool.unsubscribe(subId);
      for (const id of deletions) chat.pool.unsubscribe(id);
    },
  };
}
