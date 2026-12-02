import { hexChannelId } from './channel-hex.js';

const SEARCH_LIMIT = 500;
const SEARCH_WAIT_MS = 6000;
const DELETION_CHUNK = 200;
const EMIT_GAP_MS = 120;

export function watchServer(chat, { serverId, channelIds, applyEdits, onChange }) {
  const subId = 'chat-search-' + serverId;
  const found = new Map();
  const gone = new Set();
  const deletions = [];
  let loading = true;
  let stopped = false;
  let timer = null;
  const list = () => applyEdits([...found.values()].filter((m) => !gone.has(m.id) && !chat.deletedIds?.has(m.id))).sort((a, b) => b.timestamp - a.timestamp);
  const emit = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; if (!stopped) onChange({ list: list(), loading }); }, EMIT_GAP_MS);
  };
  const watchDeletions = () => {
    const ids = [...found.keys()];
    for (let i = 0; i < ids.length; i += DELETION_CHUNK) {
      const id = subId + '-del-' + i;
      deletions.push(id);
      chat.pool.subscribe(id, [{ kinds: [5], '#e': ids.slice(i, i + DELETION_CHUNK) }], (event) => {
        for (const tag of event.tags || []) {
          const target = tag[0] === 'e' && found.get(tag[1]);
          if (!target) continue;
          if (target.userId !== event.pubkey && !['owner', 'admin', 'moderator'].includes(chat.isRoleOf(serverId, event.pubkey))) continue;
          gone.add(target.id);
          emit();
        }
      });
    }
  };
  const settle = () => { if (stopped || !loading) return; loading = false; watchDeletions(); emit(); };
  Promise.all(channelIds.map(async (id) => [await hexChannelId(id, serverId), id])).then((pairs) => {
    if (stopped) return;
    const channels = new Map(pairs);
    if (!channels.size) { settle(); return; }
    chat.pool.subscribe(subId, [{ kinds: [42], '#e': [...channels.keys()], limit: SEARCH_LIMIT }], (event) => {
      const root = (event.tags || []).find((t) => t[0] === 'e' && channels.has(t[1]));
      if (!root || found.has(event.id) || chat._isBlocked(serverId, event.pubkey)) return;
      found.set(event.id, { ...chat._eventToMsg(event), channelId: channels.get(root[1]) });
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
