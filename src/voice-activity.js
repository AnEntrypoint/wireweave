export const SPEAKER_ACTIVE_RMS = 0.045;
export const SPEAKER_HOLD_MS = 350;
export const LEVEL_METER_CEILING = 0.35;

export const frameRms = (bytes) => {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) { const v = (bytes[i] - 128) / 128; sum += v * v; }
  return Math.sqrt(sum / bytes.length);
};

export const isActive = ({ key, rms, micSensitivity, clipVad }) => ((key === 'local' && clipVad?.isReady) ? clipVad.voiceActive : rms > micSensitivity);

export const stepSpeaking = (analyzer, active, now) => {
  if (active) analyzer.lastActive = now;
  const speaking = active || (now - analyzer.lastActive) < SPEAKER_HOLD_MS;
  const changed = speaking !== analyzer.speaking;
  analyzer.speaking = speaking;
  return { speaking, changed };
};

export const meterLevel = (rms) => Math.max(0, Math.min(1, rms / LEVEL_METER_CEILING));
