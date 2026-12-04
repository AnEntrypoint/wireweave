import * as data from './data.js';
import * as voice from './voice.js';

const STUN = voice.getIceServers();
export const TURN_LIMIT = 4;

// One server a line: url, user name, password. The password never leaves the device except to that server.
export const parseTurnList = (text) => {
  const lines = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length > TURN_LIMIT) throw new Error('At most ' + TURN_LIMIT + ' relay servers');
  return lines.map((line, i) => {
    const [urls, username, credential, ...more] = line.split(/\s+/);
    if (!/^turns?:[^\s/?#]+(\?transport=(udp|tcp))?$/i.test(urls)) throw new Error('Line ' + (i + 1) + ': the address must look like turn:host:3478 or turns:host:5349');
    if (!username || !credential || more.length) throw new Error('Line ' + (i + 1) + ': write the address, the user name and the password, separated by spaces');
    return { urls, username, credential };
  });
};

// Applies to connections made from now on. An empty list restores the defaults.
export const useTurnServers = (turns) => {
  voice.setIceServers([...STUN, ...turns]);
  data.setIceServers([...STUN, ...turns]);
};

// The relay servers calls and transfers made now are offered.
export const turnServersInUse = () => {
  const of = (list) => list.map((s) => s.urls).filter((u) => /^turns?:/.test(u));
  return { voice: of(voice.getIceServers()), data: of(data.getIceServers()) };
};

export const probeRelay = (server, { createPeerConnection = (config) => new RTCPeerConnection(config), timeoutMs = 8000 } = {}) => new Promise((resolve) => {
  const started = Date.now();
  let pc = null;
  let refused = '';
  let done = false;
  const finish = (granted, reason) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try { pc?.close(); } catch {}
    resolve({ url: server.urls, granted, reason, ms: Date.now() - started });
  };
  const timer = setTimeout(() => finish(false, refused || 'no answer in ' + Math.round(timeoutMs / 1000) + ' s'), timeoutMs);
  try {
    pc = createPeerConnection({ iceServers: [server], iceTransportPolicy: 'relay' });
    pc.onicecandidateerror = (e) => { refused = e.errorCode === 401 ? 'the user name or password was refused' : 'error ' + e.errorCode + (e.errorText ? ': ' + e.errorText : ''); };
    pc.onicecandidate = (e) => {
      if (e.candidate && / typ relay /.test(' ' + e.candidate.candidate + ' ')) finish(true, '');
      else if (!e.candidate) finish(false, refused || 'the server could not be reached or granted nothing');
    };
    pc.createDataChannel('probe');
    pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch((error) => finish(false, error.message));
  } catch (error) { finish(false, error.message); }
});
