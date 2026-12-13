import { createRelayPool } from './relay-pool.js';
import * as dmFile from './dm-file.js';
import * as voiceSettings from './voice-settings.js';
import * as voiceVideo from './voice-video.js';
import * as voiceQuality from './voice-quality.js';
import * as mentions from './mentions.js';
import { createAuth } from './auth.js';
import { createFSM } from './fsm.js';
import { createVoiceSession } from './voice.js';
import { createChat } from './chat.js';
import { createChannels } from './channels.js';
import { createServers } from './servers.js';
import { createMessageBus } from './message.js';
import { createBans } from './bans.js';
import { createAudit } from './audit.js';
import { createAppeals } from './appeals.js';
import { allLinkOutcomes } from './link-outcomes.js';
import { createAutoMod } from './automod.js';
import { parseTurnList, useTurnServers, turnServersInUse, probeRelay } from './ice.js';
import { createRoles } from './roles.js';
import { createPolicyStore } from './policy/store.js';
import { createPins } from './pins.js';
import { createSelfRoles } from './selfroles.js';
import { createPresence } from './presence.js';
import * as membership from './membership.js';
import { createEvents } from './events.js';
import { createPolls } from './polls.js';
import { createSettings } from './settings.js';
import { createMedia } from './media.js';
import { createFiles } from './files.js';
import { createPages } from './pages.js';
import { createDM } from './dm.js';
import { createDataSession } from './data.js';
import { createReactions } from './reactions.js';
import { createInvites } from './invites.js';
import { createMutes } from './mutes.js';
import { createUnread } from './unread.js';
import { createForum } from './forum.js';
import { register } from './debug.js';
import { createFeedback } from './feedback.js';
import { createAccount } from './account.js';
import { createRemoteSigner } from './remote-signer.js';
import { createSoundboard } from './soundboard.js';
import * as modules from './modules/index.js';
import { CHANNEL_ID, PRIVATE_TYPE, createPrivateSessions } from './private-session.js';
import { mayHold } from './private.js';
import { hexChannelId } from './channel-hex.js';
import { createProfile } from './profile.js';
import { createServerExport } from './server-export.js';

export const createWireweave = ({
  nostrTools,
  xstate,
  storage = (typeof localStorage !== 'undefined' ? localStorage : null),
  extension = (typeof window !== 'undefined' ? window.nostr : null),
  relays,
  prefsIO = null,
  nip46 = null,
  nip49 = null,
  mediaDevices = (typeof navigator !== 'undefined' ? navigator.mediaDevices : null),
  WebSocketImpl = (typeof WebSocket !== 'undefined' ? WebSocket : null)
} = {}) => {
  if (!nostrTools) throw new Error('wireweave: nostrTools required');
  if (!xstate) throw new Error('wireweave: xstate required');
  if (!storage) throw new Error('wireweave: storage required (no localStorage in this env — pass a {getItem,setItem,removeItem} adapter)');

  const fsm = createFSM(xstate);
  const pool = createRelayPool({ relays, verifyEvent: nostrTools.verifyEvent, WebSocketImpl, outboxStorage: storage, negentropy: nostrTools.nip77 || null });
  const auth = createAuth({ nostrTools, storage, extension, nip49 });
  pool.setAuthSigner((template) => auth.sign(template));
  const message = createMessageBus();
  const policy = createPolicyStore({ relayPool: pool, auth, storage });
  const profile = createProfile({ relayPool: pool, auth });
  const roles = createRoles({ relayPool: pool, auth, policy });
  const bans = createBans({ relayPool: pool, auth, roles, policy });
  const settings = createSettings({ relayPool: pool, auth, roles });
  const pages = createPages({ relayPool: pool, auth, roles });
  const media = createMedia({ relayPool: pool, auth });
  const channels = createChannels({ relayPool: pool, auth, roles, bans });
  const mayRemove = (sid, pk, msg) => {
    const bridged = channels.bridgedChannelOf(sid, msg.channelRefs);
    if (bridged && policy.decide(sid, pk, 'bridge-delete', { channel: bridged }).allow) return true;
    const channel = channels.channelOf(sid, msg.channelRefs);
    return !!channel && policy.decide(sid, pk, 'manage-messages', { channel, target: msg.userId }).allow;
  };
  roles.addEventListener('updated', () => channels.refresh());
  bans.addEventListener('updated', () => channels.refresh());
  channels.addEventListener('bridged', () => chat.pruneDeleted());
  const reactions = createReactions({ relayPool: pool, auth });
  const mutes = createMutes({ relayPool: pool, auth });
  mutes.load();
  const unread = createUnread({ relayPool: pool, auth, storage });
  const forum = createForum({ relayPool: pool, auth, isRoleOf: (sid, pk) => roles.getRole(sid, pk), mayRemove });
  const invites = createInvites({ relayPool: pool, auth, policy });
  // Events and votes follow the rules messages do (zellous docs/notes/polls-and-events.md).
  const unwelcome = (sid, cid, event) => !!bans.botOf(sid, event.pubkey) || bans.refuses(sid, cid, event.pubkey, 'view', event.created_at);
  const events = createEvents({
    relayPool: pool, auth,
    rules: (sid) => ({
      refused: (cid, event) => !!bans.botOf(sid, event.pubkey) || chat._isBlocked(sid, event.pubkey, cid, event.created_at),
      unwelcome: (cid, event) => unwelcome(sid, cid, event),
      mayCancel: (cid, pubkey, author) => policy.decide(sid, pubkey, 'manage-messages', { channel: cid, target: author }).allow,
    }),
  });
  const polls = createPolls({ relayPool: pool, auth, nostrTools });
  const pins = createPins({ relayPool: pool, auth });
  const selfRoles = createSelfRoles({ relayPool: pool, auth });
  const presence = createPresence({ relayPool: pool, auth });
  const soundboard = createSoundboard({ relayPool: pool, auth, roles, media });

  let currentChannelId = null;
  let awaitingFirstOf = null;
  const chat = createChat({
    relayPool: pool, auth,
    getChannelContext: () => ({
      channelId: channels.serverId === servers.currentServerId ? currentChannelId : null, serverId: servers.currentServerId || '',
      channelType: channels.channels.find((c) => c.id === currentChannelId)?.type || null
    }),
    isAdmin: (sid) => roles.isAdmin(sid),
    isRoleOf: (sid, pk) => roles.getRole(sid, pk),
    mayRemove,
    bans, mutes,
    getEventHash: nostrTools.getEventHash,
    getNick: (pk) => (account && servers ? account.nickFor(pk, servers.currentServerId || '') : ''),
    isServerDeleted: (sid) => !!servers && servers.isDeleted(sid)
  });
  const entryOf = (sid, cid) => (channels.serverId === sid ? channels.channels.find((c) => c.id === cid) || null : null);
  const privateSessions = createPrivateSessions({ relayPool: pool, auth, policy, nostrTools, healthy: () => bans.goodAsOf() === null, channelEntry: entryOf, keeps: (sid) => channels.serverId === sid });
  // A channel whose entry has not arrived is treated as private if its id is shaped like one: nothing leaves in the clear by being early.
  const isPrivate = (sid, cid) => { const entry = entryOf(sid, cid); return entry ? entry.type === PRIVATE_TYPE : CHANNEL_ID.test(cid || ''); };
  chat.sealed = (sid, cid) => (isPrivate(sid, cid) ? (CHANNEL_ID.test(cid) && privateSessions.open(sid, cid)) || false : null);
  channels.sealedName = (sid, cid) => privateSessions.rooms.get(sid + '|' + cid)?.name || '';
  // Unread marks and pings of a private channel come from what its room opened: no relay can count what only a key reads.
  const gonePrivate = (sid, event) => chat._isGone({ id: event.id, userId: event.pubkey, timestamp: event.created_at * 1000 }, sid);
  privateSessions.addEventListener('changed', (e) => {
    channels.refresh();
    const { serverId, channelId } = e.detail;
    if (!serverId) return unread.clearSealed();
    const room = privateSessions.rooms.get(serverId + '|' + channelId);
    if (room) unread.setSealed(serverId, channelId, room.messages.filter((m) => !m.edit && privateSessions.lineOf(m) !== null && !gonePrivate(serverId, m.event)).map((m) => ({ id: m.event.id, pubkey: m.event.pubkey, created_at: m.event.created_at, kind: 42, tags: [], content: privateSessions.lineOf(m), sealed: true })));
  });
  // The private channels of the other joined servers are opened too, so their marks show before one goes there.
  const elsewhere = new Map();
  const OTHER_ROOMS = 20;
  const openElsewhere = (sid) => {
    for (const cid of elsewhere.get(sid) || []) if (auth.pubkey && mayHold(policy.state(sid), auth.pubkey, cid)) privateSessions.open(sid, cid);
  };
  unread.addEventListener('listed', (e) => {
    const { serverId: sid, channels: list } = e.detail;
    const room = OTHER_ROOMS - [...elsewhere].filter(([other]) => other !== sid).reduce((n, [, ids]) => n + ids.length, 0);
    const ids = list.filter((c) => c.type === PRIVATE_TYPE && CHANNEL_ID.test(c.id)).map((c) => c.id).slice(0, Math.max(0, room));
    if (!ids.length) return;
    elsewhere.set(sid, ids);
    policy.subscribe(sid, 'private-elsewhere');
    openElsewhere(sid);
  });
  policy.addEventListener('updated', (e) => openElsewhere(e.detail.serverId));
  const forgetElsewhere = (joined) => {
    for (const sid of [...elsewhere.keys()]) {
      if (joined.includes(sid)) continue;
      elsewhere.delete(sid);
      policy.unsubscribe(sid, 'private-elsewhere');
      privateSessions.drop(sid);
    }
  };
  // Every private channel one is let into is opened, for its name and for the key duty of whoever hands keys out.
  channels.addEventListener('updated', () => {
    const sid = channels.serverId;
    for (const c of channels.channels) if (c.type === PRIVATE_TYPE && CHANNEL_ID.test(c.id) && auth.pubkey && mayHold(policy.state(sid), auth.pubkey, c.id)) privateSessions.open(sid, c.id);
  });
  reactions.gate = (targetId, pubkey, atSec) => {
    const { serverId, channelId } = chat.getChannelContext();
    return !!channelId && chat.messages.some((m) => m.id === targetId) && bans.refuses(serverId, channelId, pubkey, 'react', atSec);
  };
  media.gate = (serverId, channelId) => !!serverId && ['send', 'upload'].some((bit) => bans.refuses(serverId, channelId, auth.pubkey, bit));
  media.pace = (serverId, channelId) => chat.slowmodeWaitMs(serverId, channelId);
  media.sealed = (serverId, channelId) => !!serverId && isPrivate(serverId, channelId);
  media.posted = (serverId, channelId) => chat.notePost(serverId, channelId);
  media.signPost = (serverId, channelId, template) => chat._signPost(serverId, channelId, template);
  forum.gate = (serverId, channelId, pubkey, atSec) => bans.refuses(serverId, channelId, pubkey, 'send', atSec) || bans.botRefuses(serverId, channelId, pubkey, atSec);
  unread.gate = (serverId, channelId, event) => chat._refuses(serverId, channelId, event) || bans.botRefuses(serverId, channelId, event.pubkey, event.created_at);
  policy.addEventListener('updated', () => { chat.pruneRefused(); chat.repace(); reactions.refresh(); forum.refresh(); });
  policy.addEventListener('updated', (e) => { events.rulesChanged(e.detail.serverId); polls.rulesChanged(); });
  // A vote counts from someone who could post in the poll's channel when voting. A poll without a message to say
  // where it is, is taken to be where the reader is.
  const pollPlace = (meta) => (meta?.serverId ? meta : chat.getChannelContext());
  polls.rules = {
    refused: (meta, pubkey, atSec) => {
      const { serverId, channelId } = pollPlace(meta);
      return !!serverId && !!channelId && (unwelcome(serverId, channelId, { pubkey, created_at: atSec }) || bans.refuses(serverId, channelId, pubkey, 'send', atSec));
    },
    mayClose: (meta, pubkey) => policy.decide(meta.serverId, pubkey, 'manage-messages', { channel: meta.channelId, target: meta.author }).allow,
    holds: (serverId, pubkey, roles) => (policy.state(serverId).members.get(pubkey) || []).some((id) => roles.includes(id)),
  };
  const audit = createAudit({ relayPool: pool, auth, policy, nostrTools });
  events.audit = audit;
  polls.audit = audit;
  events.sealed = (sid, cid) => isPrivate(sid, cid);
  const files = createFiles({
    relayPool: pool, auth, policy, bans, media, audit, nostrTools, refused: (sid, cid, event) => chat._refuses(sid, cid, event),
    room: (sid, cid) => (isPrivate(sid, cid) && CHANNEL_ID.test(cid) ? privateSessions.open(sid, cid) : null),
    gone: async (sid, cid, events) => {
      const refs = [await hexChannelId(cid, sid)];
      const message = (event) => ({ id: event.id, userId: event.pubkey, timestamp: event.created_at * 1000, channelRefs: refs });
      await chat._checkDeleted(events.map(message));
      return (event) => chat._isGone(message(event), sid);
    },
  });
  for (const [source, said] of [[policy, 'updated'], [bans, 'health']]) source.addEventListener(said, () => files.dispatchEvent(new CustomEvent('changed', { detail: {} })));
  const appeals = createAppeals({ relayPool: pool, auth, policy, bans, audit, nostrTools });
  bans.audit = audit; roles.audit = audit; invites.audit = audit; chat.audit = audit;
  const automod = createAutoMod({ relayPool: pool, auth, policy, bans, invites, audit });
  const remote = nip46 ? createRemoteSigner({ auth, nostrTools, nip46, storage }) : null;
  const account = createAccount({ relayPool: pool, auth, presence, mutes, bans, chat, nostrTools, storage, prefsIO });
  roles.addEventListener('updated', () => chat.pruneDeleted());
  bans.addEventListener('updated', (e) => servers?.obeyKick(e.detail.serverId, bans.kickedFromServerAt(e.detail.serverId, auth.pubkey)));

  let previousServerId = null;
  const watchJoined = () => { const joined = (servers.servers || []).map((s) => s.id); forgetElsewhere(joined); unread.watchServers(joined); };
  const servers = createServers({
    relayPool: pool, auth, storage,
    onSwitch: async (serverId) => {
      const left = previousServerId;
      previousServerId = serverId;
      if (left && left !== serverId) {
        roles.unsubscribe(left);
        settings.unsubscribe(left);
        bans.unsubscribe(left);
        pages.unsubscribe(left);
        selfRoles.unsubscribe(left);
        account.unwatchServerNicks(left);
      }
      currentChannelId = null;
      awaitingFirstOf = null;
      unread.setActive(null);
      chat.loadHistory(null);
      roles.subscribe(serverId);
      account.watchServerNicks(serverId);
      settings.subscribe(serverId);
      bans.subscribe(serverId);
      pages.subscribe(serverId);
      if (serverId) {
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (done) return; done = true; resolve(); };
          channels.load(serverId, finish);
          setTimeout(finish, 3000);
        });
      }
      if (servers.currentServerId !== serverId) return;
      unread.start(serverId, channels.channels);
      awaitingFirstOf = serverId;
      selectFirstChannel();
    }
  });
  account.joinedSource = () => servers.joinedIds();
  account.addEventListener('joined', (e) => servers.adoptJoined(e.detail.ids));
  servers.addEventListener('membership', (e) => { if (e.detail.joined) account.noteJoined(e.detail.serverId); else account.forgetJoined(e.detail.serverId); });

  const selectFirstChannel = () => {
    if (!awaitingFirstOf || awaitingFirstOf !== servers.currentServerId || channels.serverId !== awaitingFirstOf) return;
    const first = channels.channels.find((c) => c.type === 'text');
    if (!first) return;
    awaitingFirstOf = null;
    currentChannelId = first.id;
    unread.setActive(first.id);
    chat.loadHistory(first.id);
  };

  servers.addEventListener('updated', watchJoined);
  channels.addEventListener('updated', (e) => {
    queueMicrotask(selectFirstChannel);
    if (e.detail?.provisional || !unread.serverId || channels.serverId !== unread.serverId) return;
    unread.start(channels.serverId, channels.channels).then(() => unread.setActive(currentChannelId));
  });

  let voice = null;
  const ensureVoice = ({ serverId, displayName, onAudioTrack, onVideoTrack, stableRelay = false, bridge = false }) => {
    const channelIdOf = (name) => channels.channels.find((c) => c.name === name && String(c.type).startsWith('voice'))?.id || name;
    if (!voice) voice = createVoiceSession({ fsm, xstate, relayPool: pool, auth, mediaDevices, bans, channelIdOf, serverId, onAudioTrack, onVideoTrack, stableRelay, bridge });
    else voice.serverId = serverId;
    return voice;
  };

  const setCurrentChannel = (id) => { awaitingFirstOf = null; currentChannelId = id; unread.setActive(id); return id ? chat.loadHistory(id) : Promise.resolve(); };



  let dm = null;
  const ensureDM = () => {
    if (!dm) dm = createDM({ relayPool: pool, auth, nostrTools });
    return dm;
  };




  let data = null;
  const ensureData = ({ room = '', displayName = 'Guest', namespace = '' } = {}) => {
    if (!data) data = createDataSession({ fsm, xstate, relayPool: pool, auth, namespace });
    return data;
  };

  const feedbackInboxes = new Map();
  const ensureFeedback = ({ serverId = servers.currentServerId, timeoutMs = 8000, maxEvents = 2000 } = {}) => {
    if (!serverId) throw new Error('Feedback serverId required');
    if (!feedbackInboxes.has(serverId)) feedbackInboxes.set(serverId, createFeedback({ relayPool: pool, auth, roles, serverId, timeoutMs, maxEvents }));
    return feedbackInboxes.get(serverId);
  };

  const serverExport = createServerExport({ pool, auth, policy, servers, channels, roles, invites, pages });
  const api = {
    serverExport, files, dmFile, voiceSettings, voiceVideo, voiceQuality, mentions, privateSessions, pool, auth, fsm, message, profile, bans, roles, policy, invites, audit, appeals, linkOutcomes: () => allLinkOutcomes.snapshot(), automod, ice: { parseTurnList, useTurnServers, turnServersInUse, probeRelay }, settings, pages, media, channels, servers, chat, reactions, mutes, unread, forum, pins, selfRoles, presence, soundboard, membership, events, polls, account, remote, modules,
    get voice() { return voice; },
    ensureVoice,
    get dm() { return dm; },
    ensureDM,
    get data() { return data; },
    ensureData,
    ensureFeedback,
    setCurrentChannel,
    get currentChannelId() { return currentChannelId; },
    get currentServerId() { return servers.currentServerId; }
  };

  register('wireweave', api);
  return api;
};
