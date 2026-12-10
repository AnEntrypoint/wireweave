// A router that gives every destination its own public port shows that in the candidates it is gathered with: one
// address, several ports. Where the ports go up in small steps, the next ones can be named before they are used,
// and a check sent to them opens the way for the check that comes from one. Where they are random nothing is added.
const STEP_MAX = 32;
const AHEAD = 16;
const ADDED_MAX = 48;
const SRFLX = /^(?:a=)?candidate:(\S+) (\d+) (udp) (\d+) (\S+) (\d+) typ srflx/i;

export const createPortPrediction = () => {
  const seen = new Map();
  const named = new Set();
  let added = 0;
  return {
    // The candidates to try as well as this one.
    note(line) {
      const m = SRFLX.exec(String(line || ''));
      // Foundation 0 is a candidate repeated from an earlier connection: its port belongs to another socket.
      if (!m || m[1] === '0') return [];
      const [, , component, , , ip, text] = m;
      const port = Number(text);
      const key = component + ' ' + ip;
      const ports = seen.get(key) || new Set();
      seen.set(key, ports);
      if (ports.has(port)) return [];
      ports.add(port);
      if (ports.size < 2) return [];
      const sorted = [...ports].sort((a, b) => a - b);
      const step = Math.min(...sorted.slice(1).map((p, i) => p - sorted[i]));
      if (step > STEP_MAX) return [];
      const out = [];
      for (let i = 1; i <= AHEAD && added < ADDED_MAX; i += 1) {
        const next = sorted[sorted.length - 1] + step * i;
        if (next > 65535 || ports.has(next) || named.has(key + ' ' + next)) continue;
        named.add(key + ' ' + next);
        added += 1;
        out.push('candidate:9' + component + added + ' ' + component + ' udp ' + (1000000 - added) + ' ' + ip + ' ' + next + ' typ srflx raddr 0.0.0.0 rport 0');
      }
      return out;
    },
    get added() { return added; },
  };
};

export const predictPorts = (pc, onAdded = () => {}) => {
  const add = pc.addIceCandidate?.bind(pc);
  if (!add) return;
  const prediction = createPortPrediction();
  pc.addIceCandidate = (candidate) => {
    const result = add(candidate);
    const more = prediction.note(candidate?.candidate);
    for (const line of more) Promise.resolve(add({ candidate: line, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex, usernameFragment: candidate.usernameFragment })).catch(() => {});
    if (more.length) onAdded(more.length);
    return result;
  };
};
