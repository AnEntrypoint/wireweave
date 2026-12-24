export const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' },
  { urls: 'stun:stun.nextcloud.com:443' },
  { urls: 'stun:stun.sipgate.net:3478' }
];
export const DIRECT_ROUNDS = 3;
export const ROUND_MS = 15000;
const RETRY_FIRST_MS = 30000;
const RETRY_MOST_MS = 300000;
export const RESEND_MS = 5000;
export const RESENDS = 6;

const isTurnUrl = (url) => typeof url === 'string' && /^turns?:/i.test(url);
const urlsOf = (server) => (Array.isArray(server.urls) ? server.urls : [server.urls]);
export const hasTurn = (servers) => servers.some((s) => urlsOf(s).some(isTurnUrl));
export const withoutTurn = (servers) => servers.flatMap((s) => { const urls = urlsOf(s).filter((u) => !isTurnUrl(u)); return urls.length ? [{ ...s, urls }] : []; });

export const isRelayCandidate = (line) => / typ relay( |$)/.test(String(line || ''));
export const withoutRelayCandidates = (description) => (description?.sdp && isRelayCandidate(description.sdp.replace(/\r?\n/g, ' '))
  ? { type: description.type, sdp: description.sdp.split(/\r?\n/).filter((l) => !(l.startsWith('a=candidate:') && isRelayCandidate(l))).join('\r\n') }
  : description);

export const selectedPath = async (pc) => {
  const report = await pc.getStats();
  const all = new Map();
  report.forEach((r) => all.set(r.id, r));
  let pair = null;
  for (const r of all.values()) {
    if (r.type === 'transport' && r.selectedCandidatePairId) pair = all.get(r.selectedCandidatePairId) || pair;
    else if (!pair && r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
  }
  if (!pair) return null;
  const local = all.get(pair.localCandidateId)?.candidateType;
  const remote = all.get(pair.remoteCandidateId)?.candidateType;
  return { local, remote, turn: local === 'relay' || remote === 'relay' };
};

export const whyNoDirect = (pc) => {
  const kinds = (sdp) => new Set(String(sdp || '').split(/\r?\n/).flatMap((l) => (l.startsWith('a=candidate:') ? [/ typ (\w+)/.exec(l)?.[1]] : [])));
  const here = kinds(pc?.localDescription?.sdp);
  const there = kinds(pc?.remoteDescription?.sdp);
  if (!pc?.remoteDescription) return 'the other side has not answered';
  if (there.size === 0) return 'no address of the other side arrived';
  if (!here.has('srflx')) return 'this network gave no public address: UDP to the STUN servers may be blocked here';
  if (!there.has('srflx')) return 'the other side found no public address: its network may block UDP';
  return 'both sides have public addresses but no check got through: a NAT that changes ports per destination, or a firewall, is in the way';
};

const copyOf = (servers) => servers.map((s) => ({ ...s, urls: Array.isArray(s.urls) ? [...s.urls] : s.urls }));

export const createRoutes = ({ servers, forwardable = () => false }) => {
  const entries = new Map();
  const entry = (pk) => entries.get(pk) || entries.set(pk, { rounds: 0, turn: false, why: '' }).get(pk);
  return {
    turnAllowed: (pk) => !!entries.get(pk)?.turn,
    iceServers: (pk) => (entries.get(pk)?.turn ? copyOf(servers()) : withoutTurn(servers())),
    why: (pk) => entries.get(pk)?.why || '',
    rounds: (pk) => entries.get(pk)?.rounds || 0,
    admits: (pk, line) => !!entries.get(pk)?.turn || !isRelayCandidate(line),
    description: (pk, description) => (entries.get(pk)?.turn ? description : withoutRelayCandidates(description)),
    allowTurn(pk, pc) {
      entry(pk).turn = true;
      if (typeof pc?.setConfiguration !== 'function') return false;
      pc.setConfiguration({ ...(pc.getConfiguration?.() || {}), iceServers: copyOf(servers()) });
      return true;
    },
    dropTurn(pk, pc) {
      entry(pk).turn = false;
      pc?.setConfiguration?.({ ...(pc.getConfiguration?.() || {}), iceServers: withoutTurn(servers()) });
    },
    failed(pk, pc) {
      const e = entry(pk);
      e.rounds += 1;
      e.why = whyNoDirect(pc);
      if (e.rounds < DIRECT_ROUNDS) return 'restart';
      if (forwardable(pk)) return 'forward';
      if (!e.turn && hasTurn(servers())) return 'turn';
      return 'none';
    },
    retryDelay: (pk) => Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, (entries.get(pk)?.rounds || 0) - DIRECT_ROUNDS), RETRY_MOST_MS),
    connected(pk) { const e = entries.get(pk); if (e && !e.turn) entries.delete(pk); else if (e) e.rounds = DIRECT_ROUNDS; },
    forget(pk) { entries.delete(pk); },
    clear() { entries.clear(); }
  };
};

export const watchNetwork = (changed, host = globalThis) => {
  const connection = host.navigator?.connection;
  const listeners = [[host, 'online'], [connection, 'change']].filter(([target]) => typeof target?.addEventListener === 'function');
  for (const [target, name] of listeners) target.addEventListener(name, changed);
  return () => { for (const [target, name] of listeners) target.removeEventListener(name, changed); };
};

const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
export const mappable = (line) => {
  const m = /^(?:a=)?candidate:\S+ (\d+) udp \d+ (\S+) (\d+) typ host/i.exec(String(line || ''));
  return m && PRIVATE_V4.test(m[2]) ? { component: m[1], address: m[2], port: Number(m[3]) } : null;
};
export const mappedCandidate = ({ component, address, port }, outside) => 'candidate:8' + port + ' ' + component + ' udp 1686052000 ' + outside.ip + ' ' + outside.port + ' typ srflx raddr ' + address + ' rport ' + port;

export const nodePortMapper = async () => {
  if (!globalThis.process?.versions?.node) return null;
  const name = './port-map.js';
  return (await import(name)).createPortMapper();
};

export const directMeasures = () => {
  const node = !!globalThis.process?.versions?.node;
  return [
    ['several independent STUN servers', 'used'],
    ['IPv4 and IPv6 candidates', 'used: the WebRTC stack gathers both'],
    ['host, mDNS and server-reflexive candidates', 'used'],
    ['ICE over UDP', 'used'],
    ['ICE over TCP', node ? 'used where the WebRTC library offers it' : 'impossible between two browsers: neither can listen for TCP'],
    ['trickle and complete gathering', 'used'],
    ['candidates re-sent, over every signalling relay', 'used'],
    ['patient check time and repeated ICE restarts', 'used'],
    ['simultaneous open', 'used: ICE checks from both ends'],
    ['port prediction for symmetric NAT', 'used'],
    ['retry after a network change', node ? 'call networkChanged(): no network events here' : 'used'],
    ['router port mapping (PCP, NAT-PMP, UPnP)', node ? 'used' : 'impossible in a browser: it has no UDP sockets']
  ];
};
