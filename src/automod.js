import { hexChannelId } from './channel-hex.js';
import { automodRule, automodExempt, AUTOMOD_TIMEOUT_MIN, RAID_LEVEL } from './policy/automod.js';
import { dtag, replaceableTs } from './dtag.js';
import { POLICY_KIND, ownerOf } from './policy/resolve.js';
import { parseJoin } from './membership.js';

const SPREAD_MS = 1500;
const LOOKBACK_S = 30;
const REMEMBERED = 4000;

// There is no server to run rules on: any client online that holds the automod permission runs them, and
// what it does is what that person could do by hand. The record's d tag names message and rule, so repeats collapse.
export class AutoMod extends EventTarget {
  constructor({ relayPool, auth, policy, bans, invites = null, audit = null, spreadMs = SPREAD_MS }) {
    super();
    if (!relayPool || !auth || !policy || !bans) throw new Error('AutoMod: deps required');
    this.pool = relayPool; this.auth = auth; this.policy = policy; this.bans = bans;
    this.invites = invites; this.audit = audit; this.spreadMs = spreadMs;
    this.watching = '';
    this.seen = new Map();
    this.joins = new Map();
  }

  runs(serverId) {
    return !!serverId && !!this.auth.pubkey && !!this.policy.state(serverId).rules.automod && this.policy.decide(serverId, this.auth.pubkey, 'automod').allow;
  }

  async watch(serverId, channelIds) {
    const run = this.runs(serverId) && channelIds.length > 0;
    const key = run ? serverId + ' ' + this.auth.pubkey + ' ' + [...channelIds].sort().join(' ') : '';
    if (key === this.watching) return;
    this.watching = key;
    this.pool.unsubscribe('automod');
    this.seen.clear(); this.joins.clear();
    if (!run) return;
    const channels = new Map(await Promise.all(channelIds.map(async (id) => [await hexChannelId(id, serverId), id])));
    if (this.watching !== key) return;
    const since = Math.floor(Date.now() / 1000) - LOOKBACK_S;
    this.pool.subscribe('automod', [{ kinds: [42], '#e': [...channels.keys()], since }], (event) => {
      const channel = channels.get((event.tags || []).find((t) => t[0] === 'e' && channels.has(t[1]))?.[1]);
      if (channel) this._judge(serverId, channel, event);
    });
  }

  stop() { this.watching = ''; this.pool.unsubscribe('automod'); }

  async _judge(serverId, channel, event) {
    const key = serverId + ' ' + channel + ' ' + event.pubkey;
    const mine = this.seen.get(key) || this.seen.set(key, new Map()).get(key);
    if (mine.has(event.id)) return;
    const recent = [...mine.values()];
    mine.set(event.id, event.created_at);
    if (mine.size > 100) mine.delete(mine.keys().next().value);
    if (this.seen.size > REMEMBERED) this.seen.delete(this.seen.keys().next().value);
    const state = this.policy.state(serverId);
    this._raid(serverId, state, event, channel);
    const rule = automodRule(state, { pubkey: event.pubkey, content: event.content, at: event.created_at, channel, recent });
    if (!rule) return;
    // Several moderators may be online: wait a random moment, and stand back if another has already recorded it.
    await new Promise((r) => setTimeout(r, Math.random() * this.spreadMs));
    const d = dtag('automod', serverId, event.id, rule);
    if (await this._recorded(d, serverId)) return;
    let did = state.rules.automod.action;
    const may = (bit) => this.policy.decide(serverId, this.auth.pubkey, bit, { channel, target: event.pubkey }).allow;
    if (did === 'delete' && !may('manage-messages')) did = 'flag';
    if (did === 'timeout' && !may('timeout')) did = 'flag';
    try {
      const record = await this.auth.sign({ kind: POLICY_KIND, created_at: replaceableTs(), tags: [['d', d], ['t', 'zellous-automod:' + serverId]], content: JSON.stringify({ rule, action: did }) });
      this.pool.publish(record);
      if (did === 'flag') this.pool.publish(await this.auth.sign({ kind: 1984, created_at: Math.floor(Date.now() / 1000), tags: [['p', event.pubkey], ['e', event.id, 'spam'], ['s', serverId]], content: 'automod: ' + rule }));
      else {
        this.pool.publish(await this.auth.sign({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [['e', event.id]], content: 'automod: ' + rule }));
        if (did === 'timeout' && !this.bans.isTimedOut(serverId, event.pubkey)) await this.bans.timeout(serverId, event.pubkey, AUTOMOD_TIMEOUT_MIN);
        this.audit?.record(serverId, 'message-deleted', { subject: event.pubkey, channel, detail: 'automod: ' + rule });
      }
      this.dispatchEvent(new CustomEvent('acted', { detail: { serverId, channel, rule, action: did, pubkey: event.pubkey, id: event.id } }));
    } catch (error) {
      this.dispatchEvent(new CustomEvent('failed', { detail: { serverId, rule, error } }));
    }
  }

  _recorded(d, serverId) {
    return new Promise((resolve) => {
      const id = 'automod-record-' + Math.random().toString(36).slice(2);
      let found = false;
      const done = this.pool.eoseFromAll(() => { this.pool.unsubscribe(id); resolve(found); }, 2500);
      this.pool.subscribe(id, [{ kinds: [POLICY_KIND], '#d': [d] }], (event) => { if (this.policy.decide(serverId, event.pubkey, 'automod').allow) found = true; }, done);
    });
  }

  // A raid can only be answered by the owner, whose key alone changes who may take part.
  async _raid(serverId, state, event, channel) {
    const raid = state.rules.automod?.raid;
    if (!raid || event.created_at < state.rules.automod.since || parseJoin(event.content) === null || automodExempt(state, event.pubkey, channel)) return;
    const list = this.joins.get(serverId) || this.joins.set(serverId, new Map()).get(serverId);
    list.set(event.pubkey, event.created_at);
    const count = [...list.values()].filter((at) => event.created_at - at < raid.seconds && at <= event.created_at).length;
    if (count < raid.joins || (state.rules.verification || 0) >= RAID_LEVEL || this.raiding) return;
    const owner = this.auth.pubkey === ownerOf(serverId);
    this.raiding = true;
    try {
      // Proof of work slows a flood without silencing people who are already here, as join screening would.
      if (owner && this.invites) await this.invites.setVerification(serverId, RAID_LEVEL);
      this.dispatchEvent(new CustomEvent('raid', { detail: { serverId, count, raised: owner } }));
    } catch (error) {
      this.dispatchEvent(new CustomEvent('failed', { detail: { serverId, rule: 'raid', error } }));
    }
    this.raiding = false;
  }
}

export const createAutoMod = (opts) => new AutoMod(opts);
