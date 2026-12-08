import { bitsOf, positionOf, ownerOf } from './policy/resolve.js';

export const APPEAL_KIND = 30078;
export const APPEAL_TEXT_MAX = 600;
export const APPEAL_NOTE_MAX = 300;
export const APPEAL_READERS = 8;
export const APPEAL_QUEUE_MAX = 100;
const HEX64 = /^[0-9a-f]{64}$/;
const BIT = { ban: 'ban', timeout: 'timeout' };

export const appealTag = (serverId) => 'zellous-appeal:' + serverId;
const addressOf = (head, serverId, actionId) => head + ':' + serverId + ':' + actionId;
export const appealFilters = (serverId) => [{ kinds: [APPEAL_KIND], '#s': [serverId], '#t': [appealTag(serverId)], limit: 500 }];

const tagged = (event, name) => (event.tags || []).find((t) => t[0] === name)?.[1] || '';
const newer = (a, b) => !b || a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

export const mayAnswer = (state, pubkey, action) => pubkey !== action.target && (pubkey === state.owner
  || (!state.banned.has(pubkey) && bitsOf(state, pubkey).has(BIT[action.type]) && positionOf(state, pubkey) > positionOf(state, action.target)));

// The ban or timeout that holds a person now. A timeout under a ban is not offered: lifting it would change nothing.
export const actionInForce = (state, target) => {
  const type = state.banned.has(target) ? 'ban' : state.timeouts.has(target) ? 'timeout' : '';
  return type ? state.actions.find((a) => a.target === target && a.type === type) || null : null;
};

export const appealReaders = (state, action) => {
  const others = [...state.members.keys()].filter((p) => mayAnswer(state, p, action))
    .sort((a, b) => positionOf(state, b) - positionOf(state, a) || (a < b ? -1 : 1));
  return [...new Set([action.by, state.owner, ...others])].filter((p) => mayAnswer(state, p, action)).slice(0, APPEAL_READERS);
};

export const answerOf = ({ events, serverId, state, action }) => {
  const address = addressOf('zellous-appeal-answer', serverId, action.id);
  let best = null;
  let body = null;
  for (const event of events) {
    if (event.kind !== APPEAL_KIND || tagged(event, 'd') !== address || !mayAnswer(state, event.pubkey, action) || !newer(event, best)) continue;
    let read = null;
    try { read = JSON.parse(event.content); } catch { continue; }
    if (read?.v !== 1 || (read.answer !== 'accepted' && read.answer !== 'declined')) continue;
    best = event;
    body = read;
  }
  return best ? { answer: body.answer, by: best.pubkey, at: best.created_at, box: typeof body.box === 'string' ? body.box : '' } : null;
};

export const appealOf = ({ events, serverId, action }) => {
  const address = addressOf('zellous-appeal', serverId, action.id);
  let best = null;
  let boxes = null;
  for (const event of events) {
    if (event.kind !== APPEAL_KIND || event.pubkey !== action.target || tagged(event, 'd') !== address || !newer(event, best)) continue;
    try {
      const read = JSON.parse(event.content);
      if (read?.v !== 1 || !read.boxes || typeof read.boxes !== 'object') continue;
      boxes = read.boxes;
      best = event;
    } catch { continue; }
  }
  return best ? { by: best.pubkey, at: best.created_at, boxes } : null;
};

export const appealQueue = ({ events, serverId, state }) => {
  const out = [];
  const people = new Set(events.map((e) => e.pubkey).filter((p) => HEX64.test(p)));
  for (const person of people) {
    const action = actionInForce(state, person);
    if (!action) continue;
    const appeal = appealOf({ events, serverId, action });
    if (appeal && !answerOf({ events, serverId, state, action })) out.push({ action, appeal });
  }
  return out.sort((a, b) => a.appeal.at - b.appeal.at || (a.action.id < b.action.id ? -1 : 1)).slice(0, APPEAL_QUEUE_MAX);
};

export class Appeals extends EventTarget {
  constructor({ relayPool, auth, policy, bans, audit, nostrTools }) {
    super();
    if (!relayPool || !auth || !policy || !bans || !audit || !nostrTools) throw new Error('Appeals: deps required');
    Object.assign(this, { pool: relayPool, auth, policy, bans, audit, NT: nostrTools });
    this.servers = new Map();
    policy.addEventListener('updated', (e) => { if (this.servers.has(e.detail.serverId)) this._changed(e.detail.serverId); });
  }

  _changed(serverId) { this.dispatchEvent(new CustomEvent('updated', { detail: { serverId } })); }

  subscribe(serverId) {
    if (!HEX64.test(ownerOf(serverId)) || this.servers.has(serverId)) return;
    this.servers.set(serverId, new Map());
    this.pool.subscribe('appeals-' + serverId, appealFilters(serverId), (event) => this._add(serverId, event));
  }

  unsubscribe(serverId) {
    if (this.servers.delete(serverId)) this.pool.unsubscribe('appeals-' + serverId);
  }

  _add(serverId, event) {
    const held = this.servers.get(serverId);
    if (!held || held.has(event.id) || tagged(event, 's') !== serverId) return;
    held.set(event.id, event);
    this._changed(serverId);
  }

  _events(serverId) { return [...(this.servers.get(serverId)?.values() || [])]; }

  _own(serverId, state) {
    const me = this.auth.pubkey;
    return actionInForce(state, me) || state.actions.find((a) => a.target === me && BIT[a.type] && appealOf({ events: this._events(serverId), serverId, action: a })) || null;
  }

  // What the person signed in has to appeal here, and what became of it.
  mine(serverId) {
    const state = this.policy.state(serverId);
    const action = this._own(serverId, state);
    if (!action) return null;
    const events = this._events(serverId);
    return { action, inForce: actionInForce(state, action.target)?.id === action.id, appeal: appealOf({ events, serverId, action }), answer: answerOf({ events, serverId, state, action }), readers: appealReaders(state, action) };
  }

  queue(serverId) {
    const state = this.policy.state(serverId);
    return appealQueue({ events: this._events(serverId), serverId, state }).filter((item) => mayAnswer(state, this.auth.pubkey, item.action));
  }

  async _seal(to, text) {
    if (this.auth.privkey) return this.NT.nip44.v2.encrypt(text, this.NT.nip44.v2.utils.getConversationKey(this.auth.privkey, to));
    const ext = this.auth.getExtension?.();
    if (typeof ext?.nip44?.encrypt !== 'function') throw new Error('this signer cannot encrypt (NIP-44)');
    return ext.nip44.encrypt(to, text);
  }

  async open(from, box) {
    if (this.auth.privkey) return this.NT.nip44.v2.decrypt(box, this.NT.nip44.v2.utils.getConversationKey(this.auth.privkey, from));
    return this.auth.getExtension().nip44.decrypt(from, box);
  }

  async _publish(serverId, head, actionId, body, previousAt = 0) {
    const signed = await this.auth.sign({
      kind: APPEAL_KIND, created_at: Math.max(Math.floor(Date.now() / 1000), previousAt + 1),
      tags: [['d', addressOf(head, serverId, actionId)], ['s', serverId], ['t', appealTag(serverId)]],
      content: JSON.stringify(body)
    });
    this.pool.publish(signed);
    this._add(serverId, signed);
    return signed;
  }

  async send(serverId, text) {
    const mine = this.mine(serverId);
    const words = String(text || '').trim().slice(0, APPEAL_TEXT_MAX);
    if (!mine?.inForce) throw new Error('nothing holds you here that can be appealed');
    if (mine.answer) throw new Error('this appeal has been answered');
    if (!words) throw new Error('write something first');
    const boxes = {};
    for (const reader of mine.readers) boxes[reader] = await this._seal(reader, words);
    return this._publish(serverId, 'zellous-appeal', mine.action.id, { v: 1, boxes }, mine.appeal?.at);
  }

  async answer(serverId, item, accept, note = '') {
    const state = this.policy.state(serverId);
    const { action, appeal } = item;
    if (!mayAnswer(state, this.auth.pubkey, action)) throw new Error('you may not answer this appeal');
    if (accept && actionInForce(state, action.target)?.id === action.id) {
      if (action.type === 'ban') await this.bans.unban(serverId, action.target);
      else await this.bans.clearTimeout(serverId, action.target);
    }
    const words = String(note || '').trim().slice(0, APPEAL_NOTE_MAX);
    const answer = accept ? 'accepted' : 'declined';
    await this._publish(serverId, 'zellous-appeal-answer', action.id, { v: 1, answer, upTo: appeal.at, ...(words ? { box: await this._seal(action.target, words) } : {}) });
    await this.audit.record(serverId, 'appeal-answered', { subject: action.target, detail: action.type + ' ' + answer });
  }
}

export const createAppeals = (opts) => new Appeals(opts);
