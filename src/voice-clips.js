import { createClipBus } from './clip-bus.js';

export const buildClipBus = (s) => {
  disposeClipBus(s);
  const ctx = s._ensureAudioCtx();
  if (!ctx) return null;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const micTrack = s.localStream ? s.localStream.getAudioTracks()[0] || null : null;
  s._clipBus = createClipBus(ctx, { micTrack, micGain: s.audioSettings.inputGain, micLimit: s.audioSettings.inputLimiter, channels: s.audioSettings.channelMode === 'stereo' ? 2 : 1 });
  s._clipBusCtx = ctx;
  s._shareOff = s._shareTrack && s._shareTrack.readyState === 'live' ? s._clipBus.addInput(s._shareTrack) : null;
  if (s.audioSettings.noiseSuppression === 'rnnoise' && s._applyDenoiser) s._applyDenoiser();
  const onState = () => { if (ctx.state === 'running' && s._clipBus) swapSenders(s, micTrack, s._clipBus.track); };
  ctx.addEventListener('statechange', onState);
  s._clipBusOff = () => ctx.removeEventListener('statechange', onState);
  return s._clipBus;
};

export const disposeClipBus = (s) => {
  if (s._clipBusOff) { s._clipBusOff(); s._clipBusOff = null; }
  if (s._clipBus) { s._clipBus.dispose(); s._clipBus = null; }
  s._clipBusCtx = null;
};

export const outStream = (s) => {
  const bus = s._clipBus;
  if (bus && s._clipBusCtx && s._clipBusCtx.state === 'running' && bus.track) return bus.stream;
  return s.localStream;
};

export const swapSenders = (s, from, to) => {
  if (!from || !to) return;
  for (const [, peer] of s.peers) {
    const pc = peer.pc;
    if (!pc) continue;
    for (const sender of pc.getSenders()) if (sender.track === from) sender.replaceTrack(to).catch(() => {});
  }
};

export const replaceMic = async (s, deviceId) => {
  s.deviceId = deviceId || null;
  if (!s.roomId || !s.localStream) return false;
  const epoch = s._epoch;
  const stream = await s.md.getUserMedia({ audio: s._micConstraints() });
  if (epoch !== s._epoch || !s.roomId) { stream.getTracks().forEach((t) => t.stop()); return false; }
  const old = s.localStream;
  const sent = outStream(s).getAudioTracks()[0] || null;
  const track = stream.getAudioTracks()[0];
  track.enabled = !s.muted;
  s._detachAnalyzer('local');
  s._stopClipVad();
  if (s._localListenTrack) s._localListenTrack.stop();
  s.localStream = stream;
  s._localListenTrack = track.clone();
  s._localListenTrack.enabled = true;
  const listen = new MediaStream([s._localListenTrack]);
  s._attachAnalyzer('local', listen);
  s._startClipVad(listen);
  buildClipBus(s);
  const next = outStream(s).getAudioTracks()[0];
  swapSenders(s, sent, next);
  swapSenders(s, old.getAudioTracks()[0], next);
  old.getTracks().forEach((t) => t.stop());
  return true;
};

export const clipReadiness = (s) => {
  if (!s.roomId || s.actor.getSnapshot().matches('idle')) return { ok: false, reason: 'not-connected' };
  if (s.userMuted) return { ok: false, reason: 'muted' };
  if (!s._clipBus) return { ok: false, reason: 'no-audio' };
  if (s._clipBusCtx.state !== 'running') return { ok: false, reason: 'audio-suspended' };
  return { ok: true };
};

export const playClip = (s, buffer, gain = 1) => {
  const ready = clipReadiness(s);
  if (!ready.ok) return ready;
  const ok = s._clipBus.play(buffer, { gain, onEnded: () => s._emit('clip-ended', {}) });
  if (!ok) return { ok: false, reason: 'busy' };
  s._emit('clip-started', { durMs: Math.round(buffer.duration * 1000) });
  return { ok: true };
};
