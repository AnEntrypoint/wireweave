import { hexChannelId } from './channel-hex.js';
import { sealedLine } from './private-session.js';

// What Chat does in a private channel: the texts come opened from the channel's room and leave sealed through it.
// Nothing of them goes into an event tag, a kind 42 post or a typing notice.
export const loadSealed = async (chat, { scope, room, serverId, channelId, applyEdits }) => {
  const chanHex = await hexChannelId(channelId, serverId);
  if (chat.activeScope !== scope) return;
  chat.history = { ...chat.history, complete: true };
  if (!room) { chat._setHistory({ loading: false }); return; }
  const checked = new Set();
  const show = () => {
    if (chat.activeScope !== scope) return;
    const byId = new Map(room.messages.map((m) => [m.event.id, m]));
    const sent = new Map(chat.messages.filter((m) => m.send).map((m) => [m.id, m.send]));
    const list = room.messages.filter((m) => sealedLine(m) !== null && !chat._refuses(serverId, channelId, m.event)).map((m) => {
      const { event } = m;
      chat._fetchProfile(event.pubkey);
      const answered = m.reply ? byId.get(m.reply) : null;
      const original = m.edit ? byId.get(m.edit) : null;
      return {
        id: event.id, type: 'text', userId: event.pubkey, content: sealedLine(m), channelRefs: [chanHex], sealed: true,
        timestamp: (original && original.event.pubkey === event.pubkey ? original.event.created_at : event.created_at) * 1000,
        replyTo: m.reply ? (answered ? { id: m.reply, userId: answered.event.pubkey, content: sealedLine(answered) ?? '' } : { id: m.reply }) : null,
        ...(m.edit ? { edited: true, editOf: m.edit, editedAt: event.created_at * 1000 } : {}),
        ...(sent.has(event.id) ? { send: sent.get(event.id) } : {}),
      };
    });
    chat.messages = applyEdits(list.filter((m) => !chat._isGone(m, serverId)).sort((a, b) => a.timestamp - b.timestamp));
    chat._emit('messages', { list: chat.messages });
    const unchecked = chat.messages.filter((m) => !checked.has(m.id));
    for (const m of unchecked) checked.add(m.id);
    if (unchecked.length) chat._checkDeleted(unchecked);
    if (room.postsLoaded && chat.history.loading) chat._setHistory({ loading: false });
  };
  room.addEventListener('changed', show);
  chat._unwatchSealed = () => room.removeEventListener('changed', show);
  chat.pool.subscribe('chat-live-' + scope, [{ kinds: [5], since: chat._historyStartSec }], (event) => { if (chat.deletions.claim(event)) chat.pruneDeleted(); });
  show();
};

export const sendSealed = async (chat, { room, serverId, channelId, text, reply = null, edit = null }) => {
  const sent = room ? await room.send(text, { reply, edit, sign: (template) => chat._signPost(serverId, channelId, template) }) : { ok: false, why: 'no-cipher' };
  if (!sent.ok) { chat._emit('send-blocked', { reason: 'private-' + sent.why }); return false; }
  if (chat.activeChannelId === channelId) {
    chat.messages = chat.messages.map((m) => (m.id === sent.event.id && !m.send ? { ...m, send: { state: 'pending', ok: 0, failed: 0, total: 0, failures: [] } } : m));
    chat._emit('messages', { list: chat.messages });
  }
  return sent.event.id;
};
