const CLIP_GAIN = 0.8;
const MAX_CONCURRENT = 3;

export const createClipBus = (ctx, { micTrack = null, monitor = true, micGain = 1, micLimit = false, channels = 2 } = {}) => {
  const dest = ctx.createMediaStreamDestination();
  dest.channelCount = channels; dest.channelCountMode = 'explicit'; dest.channelInterpretation = 'speakers';
  let micSource = null;
  const micGainNode = ctx.createGain();
  micGainNode.gain.value = micGain;
  const micLimiter = ctx.createDynamicsCompressor();
  micLimiter.threshold.value = -3; micLimiter.knee.value = 0; micLimiter.ratio.value = 20; micLimiter.attack.value = 0.002; micLimiter.release.value = 0.1;
  const wireOut = (limit) => {
    micGainNode.disconnect(); micLimiter.disconnect();
    if (limit) { micGainNode.connect(micLimiter); micLimiter.connect(dest); } else micGainNode.connect(dest);
  };
  wireOut(micLimit);
  const extra = new Set();
  if (micTrack) {
    micSource = ctx.createMediaStreamSource(new MediaStream([micTrack]));
    micSource.connect(micGainNode);
  }
  let micProc = null;
  const wireMic = () => {
    if (!micSource) return;
    try { micSource.disconnect(); } catch {}
    if (micProc) { micSource.connect(micProc); micProc.connect(micGainNode); } else micSource.connect(micGainNode);
  };
  const clipGain = ctx.createGain();
  clipGain.gain.value = CLIP_GAIN;
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6; limiter.knee.value = 6; limiter.ratio.value = 12; limiter.attack.value = 0.002; limiter.release.value = 0.1;
  clipGain.connect(limiter);
  limiter.connect(dest);
  let monitorGain = null;
  if (monitor) { monitorGain = ctx.createGain(); monitorGain.gain.value = 0.6; limiter.connect(monitorGain); monitorGain.connect(ctx.destination); }
  const active = new Set();
  let disposed = false;

  return {
    stream: dest.stream,
    get track() { return dest.stream.getAudioTracks()[0] || null; },
    get playing() { return active.size; },
    play(buffer, { onEnded, gain = 1 } = {}) {
      if (disposed) return false;
      if (active.size >= MAX_CONCURRENT) return false;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const level = ctx.createGain();
      level.gain.value = Math.min(1, Math.max(0, gain));
      src.connect(level);
      level.connect(clipGain);
      active.add(src);
      src.onended = () => { active.delete(src); try { src.disconnect(); level.disconnect(); } catch {} if (onEnded) onEnded(); };
      src.start();
      return true;
    },
    stopAll() { for (const s of [...active]) { try { s.stop(); } catch {} } },
    setMicProcessor(node) {
      if (micProc) { try { micProc.disconnect(); if (micProc.dispose) micProc.dispose(); } catch {} }
      micProc = node || null;
      wireMic();
    },
    get micProcessor() { return micProc; },
    setMicLimiter(on) { if (!disposed) wireOut(!!on); },
    addInput(track) {
      const source = ctx.createMediaStreamSource(new MediaStream([track]));
      source.connect(dest);
      extra.add(source);
      return () => { extra.delete(source); source.disconnect(); };
    },
    setMicGain(g) { micGainNode.gain.value = Math.max(0, Number(g) || 0); },
    setMonitor(on) { if (monitorGain) monitorGain.gain.value = on ? 0.6 : 0; },
    dispose() {
      disposed = true;
      this.stopAll();
      for (const source of extra) source.disconnect();
      extra.clear(); micLimiter.disconnect();
      try { if (micProc) { micProc.disconnect(); if (micProc.dispose) micProc.dispose(); } micGainNode.disconnect(); if (micSource) micSource.disconnect(); clipGain.disconnect(); limiter.disconnect(); if (monitorGain) monitorGain.disconnect(); } catch {}
      dest.stream.getTracks().forEach((t) => t.stop());
    },
  };
};
