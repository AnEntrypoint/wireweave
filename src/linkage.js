import { createMesh } from './mesh/node.js';
import { KIND } from './mesh/wire.js';
import { voiceStay } from './voice-seal.js';
import { createCapacity } from './capacity.js';
import { createRoutes, selectedPath, watchNetwork, mappable, mappedCandidate, nodePortMapper, directMeasures, RESEND_MS, RESENDS } from './direct.js';

export const MESH_CHANNEL = 'wireweave-mesh';
export const MESH_CHANNEL_LOSSY = 'wireweave-mesh-lossy';
export const MESH_OPTIONS = { negotiated: true, id: 20, ordered: true };
export const MESH_LOSSY_OPTIONS = { negotiated: true, id: 21, ordered: false, maxRetransmits: 0 };
const CHECK_MS = 5000;

export const createLinkage = ({ auth, servers, connections, forward = true, demand, portMapper, capacity: given, onMessage = () => {}, onPath = () => {}, onNetworkChange = () => {}, onRestartDue = () => {}, warn = (text) => console.warn(text) }) => {
  const capacity = given || createCapacity(() => connections().map(([, peer]) => peer.pc).filter(Boolean));
  let stay = null;
  let mesh = null;
  let checker = null;
  let unwatch = null;
  let mapper = portMapper;
  let forwarding = forward;
  let inMesh = true;
  const meshCapable = new Set();
  let wanted = demand;
  const meshPeers = new Set();
  const turnPeers = new Set();
  const retries = new Map();
  const shown = new Map();

  const routes = createRoutes({ servers, forwardable: (pk) => !!mesh?.canForwardTo(pk) });

  const describe = (pk, path) => ({ peerPubkey: pk, path: path.path, via: path.via, why: path.path === 'direct' ? '' : routes.why(pk) });

  const show = (pk, path) => {
    const name = path.path + ':' + (path.via || '');
    if (shown.get(pk)?.name === name) return;
    const known = describe(pk, path);
    shown.set(pk, { name, known });
    if (path.path === 'turn') warn('wireweave: WARNING, traffic with ' + pk.slice(0, 8) + ' is going through a TURN relay because no direct connection could be made' + (known.why ? ': ' + known.why : ''));
    onPath(known);
  };

  const cancelRetry = (pk) => { clearTimeout(retries.get(pk)); retries.delete(pk); };

  const retryLater = (pk) => {
    if (retries.has(pk)) return;
    const timer = setTimeout(() => { retries.delete(pk); onRestartDue(pk); }, routes.retryDelay(pk));
    timer?.unref?.();
    retries.set(pk, timer);
  };

  const settle = (pk, peer, turn) => {
    if (turn) turnPeers.add(pk); else turnPeers.delete(pk);
    mesh?.setTurn(pk, turn);
    if (!meshPeers.has(pk)) show(pk, { path: turn ? 'turn' : 'direct', via: null });
  };

  const check = async () => {
    for (const [pk, peer] of connections()) {
      if (peer.pc?.connectionState !== 'connected' || typeof peer.pc.getStats !== 'function') continue;
      const pair = await selectedPath(peer.pc).catch(() => null);
      if (!pair) continue;
      settle(pk, peer, pair.turn);
      const forwarded = mesh?.pathOf(pk).path === 'forwarded';
      if (pair.turn && forwarded && routes.turnAllowed(pk)) { routes.dropTurn(pk, peer.pc); onRestartDue(pk); }
      else if (pair.turn) retryLater(pk);
      else { cancelRetry(pk); routes.connected(pk); }
    }
  };

  const links = {
    routes,
    get stay() { return stay; },
    get mesh() { return mesh; },
    open(room, { meshed = true } = {}) {
      links.close();
      inMesh = meshed;
      stay = voiceStay(auth.NT);
      if (stay && inMesh) {
        mesh = createMesh({
          self: auth.pubkey, room, forward: forwarding, demand: wanted,
          capacity: () => capacity.read(),
          pairSecret: (pk) => stay.pairSecret(pk),
          sign: (body) => stay.sign(body),
          verify: (pk, signed) => stay.signedBy(pk, signed),
          onMessage,
          onPath: (pk, path) => show(pk, path)
        });
      }
      capacity.start?.();
      checker = setInterval(() => { check(); }, CHECK_MS);
      checker?.unref?.();
      unwatch = watchNetwork(onNetworkChange);
      if (mapper === undefined) nodePortMapper().then((found) => { if (mapper === undefined) mapper = found; }, () => {});
    },
    close() {
      if (checker) clearInterval(checker);
      checker = null;
      unwatch?.();
      unwatch = null;
      capacity.stop?.();
      for (const pk of [...retries.keys()]) cancelRetry(pk);
      mesh?.close();
      mesh = null;
      stay?.close();
      stay = null;
      meshPeers.clear();
      meshCapable.clear();
      turnPeers.clear();
      shown.clear();
      routes.clear();
      mapper?.close?.().catch?.(() => {});
    },
    presence: () => (stay ? { vk: stay.vk, ...(mesh ? { mesh: 1 } : {}) } : {}),
    learn(pk, data) {
      stay?.learn(pk, data.vk);
      if (data.mesh === 1) meshCapable.add(pk); else meshCapable.delete(pk);
    },
    admit(pk) {
      if (!mesh || !meshCapable.has(pk) || meshPeers.has(pk)) return;
      meshPeers.add(pk);
      mesh.addPeer(pk);
    },
    speaksMesh: (pk) => meshPeers.has(pk),
    forget(pk) {
      cancelRetry(pk);
      mesh?.removePeer(pk);
      meshPeers.delete(pk);
      meshCapable.delete(pk);
      turnPeers.delete(pk);
      stay?.forget(pk);
      routes.forget(pk);
      shown.delete(pk);
    },
    wire(pk, peer) {
      if (!mesh || typeof peer.pc?.createDataChannel !== 'function') return;
      let reliable;
      let lossy;
      try {
        reliable = peer.pc.createDataChannel(MESH_CHANNEL, MESH_OPTIONS);
        lossy = peer.pc.createDataChannel(MESH_CHANNEL_LOSSY, MESH_LOSSY_OPTIONS);
      } catch { return; }
      if (!reliable || !lossy) return;
      const owner = mesh;
      let attached = false;
      const open = () => {
        if (attached || owner !== mesh || reliable.readyState !== 'open' || lossy.readyState !== 'open' || !meshPeers.has(pk)) return;
        attached = true;
        mesh.attach(pk, { reliable, lossy, turn: turnPeers.has(pk) });
        check();
      };
      for (const channel of [reliable, lossy]) {
        channel.binaryType = 'arraybuffer';
        channel.onopen = open;
        channel.onclose = () => { if (attached && owner === mesh && peer.mesh?.reliable === reliable) mesh.detach(pk); };
      }
      reliable.onmessage = (e) => { open(); mesh?.receive(pk, e.data, false); };
      lossy.onmessage = (e) => { open(); mesh?.receive(pk, e.data, true); };
      peer.mesh = { reliable, lossy, open };
    },
    unwire(pk, peer) {
      if (!peer.mesh) return;
      for (const channel of [peer.mesh.reliable, peer.mesh.lossy]) { try { channel.close(); } catch {} }
      peer.mesh = null;
      mesh?.detach(pk);
    },
    escalate(pk, peer, { restart, reconnect, fail }) {
      const verdict = routes.failed(pk, peer.pc);
      if (verdict === 'restart') return restart();
      if (verdict === 'forward') { show(pk, mesh.pathOf(pk)); return retryLater(pk); }
      if (verdict === 'turn') {
        warn('wireweave: every direct attempt with ' + pk.slice(0, 8) + ' failed (' + routes.why(pk) + ') and nobody can forward; falling back to the TURN relay');
        return routes.allowTurn(pk, peer.pc) ? restart() : reconnect();
      }
      fail(routes.why(pk));
      return reconnect();
    },
    answerFailed(pk, peer) {
      if (routes.failed(pk, peer.pc) !== 'turn') return false;
      warn('wireweave: every direct attempt with ' + pk.slice(0, 8) + ' failed (' + routes.why(pk) + ') and nobody can forward; falling back to the TURN relay');
      if (!routes.allowTurn(pk, peer.pc)) peer.rebuild = true;
      return true;
    },
    connected(pk, peer) {
      peer.mesh?.open();
      check();
    },
    takeOffer(pk, peer, data) {
      if (data.turn && !routes.turnAllowed(pk)) routes.allowTurn(pk, peer.pc);
    },
    offerFlags: (pk) => (routes.turnAllowed(pk) ? { turn: true } : {}),
    localCandidate(pk, peer, candidate, publish) {
      (peer.sentCandidates ||= []).push(candidate);
      const inside = mapper && mappable(candidate.candidate);
      if (inside) {
        mapper.map(inside).then((outside) => {
          if (!outside) return;
          const extra = { ...candidate, candidate: mappedCandidate(inside, outside) };
          peer.sentCandidates.push(extra);
          publish([extra]);
        }, () => {});
      }
      if (peer.resend) return;
      let times = 0;
      peer.resend = setInterval(() => {
        times += 1;
        if (times > RESENDS || peer.pc?.connectionState === 'connected') { clearInterval(peer.resend); peer.resend = null; return; }
        publish(peer.sentCandidates.slice());
      }, RESEND_MS);
      peer.resend?.unref?.();
    },
    stopResend(peer) { if (peer.resend) clearInterval(peer.resend); peer.resend = null; },
    pathOf(pk) {
      if (meshPeers.has(pk)) return describe(pk, mesh.pathOf(pk));
      return shown.get(pk)?.known || { peerPubkey: pk, path: 'none', via: null, why: routes.why(pk) };
    },
    paths: () => [...shown.values()].map((s) => s.known),
    hosts: () => mesh?.hosts() || [],
    setForwarding(on) { forwarding = !!on; mesh?.setForwarding(forwarding); return forwarding; },
    setDemand(next) { wanted = { ...next }; mesh?.setDemand(wanted); },
    measures: directMeasures,
    check
  };
  return links;
};

export { KIND };
