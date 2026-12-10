// How connection attempts end, by candidate kind only: no address, port or key is kept in what is read out.
const SETTLE_MS = 8000;
const PAIRS_MAX = 1000;
const KINDS = ['host', 'srflx', 'prflx', 'relay'];
const kindOf = (text) => KINDS.find((k) => String(text || '').includes(' typ ' + k)) || '';
const linesIn = (sdp) => String(sdp || '').split('\n').filter((l) => l.includes('a=candidate:'));
const note = (set, line) => { const kind = kindOf(line); if (kind) set.add(kind); if (isV6(line)) set.add('ipv6'); };
const isV6 = (text) => /candidate:\S+ \d+ \S+ \d+ [0-9a-f]*:/i.test(String(text || ''));
const named = (set) => [...KINDS, 'ipv6'].filter((k) => set.has(k)).join('+') || 'nothing';
// A pair is as indirect as its more indirect end.
const widest = (a, b) => KINDS[Math.max(KINDS.indexOf(a), KINDS.indexOf(b))] || 'unknown';

const selectedKind = async (pc) => {
  const report = await pc.getStats();
  const all = new Map();
  report.forEach((r) => all.set(r.id, r));
  let pair = null;
  for (const r of all.values()) {
    if (r.type === 'transport' && r.selectedCandidatePairId) pair = all.get(r.selectedCandidatePairId) || pair;
    else if (!pair && r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
  }
  return pair ? widest(all.get(pair.localCandidateId)?.candidateType, all.get(pair.remoteCandidateId)?.candidateType) : 'unknown';
};

export const createLinkOutcomes = ({ also = null, now = () => Date.now() } = {}) => {
  const pairs = new Map();
  let attempts;
  let noPath;
  const reset = () => { attempts = { started: 0, direct: {}, none: 0, abandoned: 0 }; noPath = {}; pairs.clear(); };
  reset();
  const bump = (table, key, by) => { table[key] = (table[key] || 0) + by; if (!table[key]) delete table[key]; };

  const book = {
    start(key) {
      attempts.started += 1;
      if (!pairs.has(key) && pairs.size >= PAIRS_MAX) pairs.delete(pairs.keys().next().value);
      if (!pairs.has(key)) pairs.set(key, { direct: false, none: false });
    },
    none(key, shape) { attempts.none += 1; bump(noPath, shape, 1); const pair = pairs.get(key); if (pair) pair.none = true; },
    // An ICE restart can still get an attempt through that was counted as having no path.
    recovered(shape) { attempts.none -= 1; bump(noPath, shape, -1); },
    direct(key, kind) { bump(attempts.direct, kind, 1); const pair = pairs.get(key); if (pair) pair.direct = true; },
    abandoned() { attempts.abandoned += 1; },
  };

  return {
    attempt(key, pc) {
      const books = also ? [book, also.book] : [book];
      const tell = (what, ...args) => { for (const b of books) b[what](...args); };
      const local = new Set();
      const remote = new Set();
      const began = now();
      let connected = false;
      let shape = '';
      let closed = false;
      tell('start', key);
      const add = pc.addIceCandidate?.bind(pc);
      if (add) pc.addIceCandidate = (c) => { note(remote, c?.candidate); return add(c); };
      const describe = () => {
        for (const line of linesIn(pc.localDescription?.sdp)) note(local, line);
        for (const line of linesIn(pc.remoteDescription?.sdp)) note(remote, line);
        return 'here ' + named(local) + ', there ' + named(remote);
      };
      const failed = () => { shape = describe(); tell('none', key, shape); };
      return {
        local(candidate) { note(local, candidate); },
        state() {
          if (closed) return;
          if (pc.connectionState === 'connected' && !connected) {
            connected = true;
            if (shape) tell('recovered', shape);
            selectedKind(pc).catch(() => 'unknown').then((kind) => tell('direct', key, kind));
          } else if (pc.connectionState === 'failed' && !connected && !shape) failed();
        },
        // Called before the connection is closed. One given up early, or one the other side never answered, says
        // nothing about the route.
        closing() {
          if (closed) return;
          closed = true;
          if (connected || shape) return;
          describe();
          if (now() - began >= SETTLE_MS && remote.size) failed();
          else tell('abandoned');
        },
      };
    },
    book,
    reset,
    snapshot() {
      const all = [...pairs.values()];
      return {
        pairs: { tried: all.length, direct: all.filter((p) => p.direct).length, none: all.filter((p) => !p.direct && p.none).length },
        attempts: { ...attempts, direct: { ...attempts.direct } },
        noPath: { ...noPath },
      };
    },
  };
};

// Every session in this program adds to it; each session also keeps its own.
export const allLinkOutcomes = createLinkOutcomes();
