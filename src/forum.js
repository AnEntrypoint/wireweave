import { hexChannelId, requireScope } from './channel-hex.js';

const FORUM_TAG_PREFIX = 'zellous-forum:';

const forumAddress = (channelId, serverId) => { requireScope(serverId, channelId, 'forumAddress'); return FORUM_TAG_PREFIX + serverId + ':' + channelId; };

export class Forum extends EventTarget {
  constructor({ relayPool, auth }) {
    super();
    if (!relayPool || !auth) throw new Error('Forum: relayPool + auth required');
    this.pool = relayPool; this.auth = auth;
    this.posts = new Map();
    this.replies = new Map();
    this.scopes = new Map();
    this.activeChannelId = null;
    this.activePostId = null;
    this.gate = null;
  }

  _assertMayPost(serverId, channelId) {
    if (this.gate?.(serverId, channelId, this.auth.pubkey)) throw new Error('you do not have permission to post in this channel');
  }

  _shown(channelId, author, ms) {
    const addr = this.scopes.get(channelId)?.addr;
    const serverId = addr ? addr.slice(FORUM_TAG_PREFIX.length, -(channelId.length + 1)) : '';
    return !serverId || !this.gate?.(serverId, channelId, author, Math.floor(ms / 1000));
  }

  refresh() {
    if (this.activeChannelId) this._emitList(this.activeChannelId);
    if (this.activePostId) this._emit('replies', { postId: this.activePostId, replies: this.repliesFor(this.activePostId) });
  }

  async _scope(channelId, serverId) {
    const s = { hex: await hexChannelId(channelId, serverId), addr: forumAddress(channelId, serverId) };
    this.scopes.set(channelId, s);
    return s;
  }

  _matchesScope(event, scope) {
    const tags = event.tags || [];
    const addr = tags.find((t) => t[0] === 'a' && typeof t[1] === 'string' && t[1].startsWith(FORUM_TAG_PREFIX));
    if (addr) return addr[1] === scope.addr;
    return tags.some((t) => t[0] === 'e' && t[1] === scope.hex);
  }

  async createPost(channelId, serverId, title, content) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    const trimmedTitle = (title || '').trim();
    if (!trimmedTitle) throw new Error('Post title cannot be empty');
    this._assertMayPost(serverId, channelId);
    const scope = await this._scope(channelId, serverId);
    const signed = await this.auth.sign({
      kind: 11, created_at: Math.floor(Date.now() / 1000),
      tags: [['e', scope.hex, '', 'root'], ['a', scope.addr], ['t', 'zellous'], ['title', trimmedTitle]],
      content: (content || '').trim()
    });
    this.pool.publish(signed);
    this._applyPost(channelId, signed);
    return signed;
  }

  async reply(postId, postAuthorPubkey, content) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    const trimmed = (content || '').trim();
    if (!trimmed) throw new Error('Reply cannot be empty');
    const scope = this.scopes.get(this.activeChannelId);
    if (scope) this._assertMayPost(scope.addr.slice(FORUM_TAG_PREFIX.length, -(this.activeChannelId.length + 1)), this.activeChannelId);
    const signed = await this.auth.sign({
      kind: 1111, created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['E', postId], ['K', '11'], ['P', postAuthorPubkey],
        ['e', postId], ['k', '11']
      ],
      content: trimmed
    });
    this.pool.publish(signed);
    this._applyReply(signed);
    return signed;
  }

  listFor(channelId) {
    const m = this.posts.get(channelId);
    if (!m) return [];
    return Array.from(m.values())
      .filter((p) => this._shown(channelId, p.author, p.time))
      .map((p) => ({ ...p, replyCount: (this.replies.get(p.id) || []).length }))
      .sort((a, b) => b.time - a.time);
  }

  repliesFor(postId) {
    return (this.replies.get(postId) || []).filter((r) => this._shown(this.activeChannelId, r.author, r.timestamp)).sort((a, b) => a.timestamp - b.timestamp);
  }

  async loadChannel(channelId, serverId) {
    if (this.activeScopeKey) this.pool.unsubscribe('forum-' + this.activeScopeKey);
    this.activeChannelId = channelId;
    const previous = this.scopes.get(channelId);
    const scope = await this._scope(channelId, serverId);
    this.activeScopeKey = scope.addr;
    if (!this.posts.has(channelId) || (previous && previous.addr !== scope.addr)) this.posts.set(channelId, new Map());
    this.pool.subscribe('forum-' + scope.addr,
      [
        { kinds: [11], '#e': [scope.hex], limit: 100 },
        { kinds: [11], '#a': [scope.addr], limit: 100 }
      ],
      (ev) => this._applyPost(channelId, ev),
      () => this._emitList(channelId));
  }

  loadReplies(postId) {
    if (this.activePostId) this.pool.unsubscribe('forum-replies-' + this.activePostId);
    this.activePostId = postId;
    this.pool.subscribe('forum-replies-' + postId,
      [{ kinds: [1111], '#e': [postId] }],
      (ev) => this._applyReply(ev),
      () => this._emit('replies', { postId, replies: this.repliesFor(postId) }));
  }

  _applyPost(channelId, event) {
    if (!this.posts.has(channelId)) this.posts.set(channelId, new Map());
    const scope = this.scopes.get(channelId);
    if (scope && !this._matchesScope(event, scope)) return;
    const m = this.posts.get(channelId);
    const titleTag = (event.tags || []).find((t) => t[0] === 'title');
    m.set(event.id, {
      id: event.id, title: titleTag?.[1] || '(untitled)', snippet: (event.content || '').slice(0, 140),
      author: event.pubkey, time: event.created_at * 1000
    });
    this._emitList(channelId);
  }

  _applyReply(event) {
    const rootTag = (event.tags || []).find((t) => t[0] === 'E') || (event.tags || []).find((t) => t[0] === 'e');
    if (!rootTag?.[1]) return;
    const postId = rootTag[1];
    if (!this.replies.has(postId)) this.replies.set(postId, []);
    const list = this.replies.get(postId);
    if (list.some((r) => r.id === event.id)) return;
    list.push({ id: event.id, author: event.pubkey, content: event.content, timestamp: event.created_at * 1000 });
    this._emit('replies', { postId, replies: this.repliesFor(postId) });
  }

  _emitList(channelId) { this.dispatchEvent(new CustomEvent('posts', { detail: { channelId, posts: this.listFor(channelId) } })); }
  _emit(t, d) { this.dispatchEvent(new CustomEvent(t, { detail: d })); }
}

export const createForum = (opts) => new Forum(opts);
