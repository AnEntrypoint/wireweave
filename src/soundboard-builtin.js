import { BUILTIN_AUTHOR } from './soundboard-schema.js';

const RATE = 48000;

const DEFS = [
  { id: 'airhorn', e: '📯', name: 'airhorn', notes: [[350, 0.35, 'sawtooth'], [440, 0.45, 'sawtooth']] },
  { id: 'rimshot', e: '🥁', name: 'ba dum tss', notes: [[200, 0.12, 'square'], [200, 0.12, 'square'], [150, 0.4, 'square']] },
  { id: 'applause', e: '👏', name: 'applause', notes: [[900, 0.05, 'square'], [1100, 0.05, 'square'], [800, 0.05, 'square'], [1000, 0.05, 'square'], [950, 0.08, 'square']] },
  { id: 'crickets', e: '🦗', name: 'crickets', notes: [[3800, 0.04, 'sine'], [0, 0.1, 'sine'], [3800, 0.04, 'sine'], [0, 0.1, 'sine'], [3800, 0.04, 'sine']] },
  { id: 'trombone', e: '🎺', name: 'sad trombone', notes: [[311, 0.3, 'sawtooth'], [293, 0.3, 'sawtooth'], [277, 0.3, 'sawtooth'], [261, 0.7, 'sawtooth']] },
  { id: 'boom', e: '💥', name: 'boom', notes: [[90, 0.6, 'sine']] },
];

const wave = (type, phase) => {
  const p = phase - Math.floor(phase);
  if (type === 'sine') return Math.sin(2 * Math.PI * p);
  if (type === 'square') return p < 0.5 ? 1 : -1;
  return 2 * p - 1;
};

const synth = (notes) => {
  const total = Math.ceil(notes.reduce((s, n) => s + n[1], 0) * RATE);
  const pcm = new Int16Array(total);
  let at = 0;
  for (const [freq, dur, type] of notes) {
    const n = Math.floor(dur * RATE);
    if (freq > 0) {
      for (let i = 0; i < n && at + i < total; i++) {
        const t = i / RATE;
        const env = 0.15 * Math.pow(0.0001 / 0.15, t / dur);
        pcm[at + i] = Math.round(wave(type, freq * t) * env * 32767 * 2.2);
      }
    }
    at += n;
  }
  return pcm;
};

export const pcmToWav = (pcm, rate = RATE) => {
  const bytes = new Uint8Array(44 + pcm.length * 2);
  const view = new DataView(bytes.buffer);
  const tag = (o, s) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i); };
  tag(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true);
  return bytes;
};

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));

let cache = null;

export const builtinClips = async () => {
  if (cache) return cache;
  const out = [];
  for (const def of DEFS) {
    const bytes = pcmToWav(synth(def.notes));
    out.push({ key: BUILTIN_AUTHOR + ':' + def.id, author: BUILTIN_AUTHOR, id: def.id, name: def.name, e: def.e, sha256: await sha256Hex(bytes), bytes: bytes.length, durMs: Math.round(bytes.length / 2 / RATE * 1000), allow: 'all', builtin: true, data: bytes });
  }
  cache = out;
  return out;
};
