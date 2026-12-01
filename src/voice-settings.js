export const VOICE_SETTINGS_VERSION = 1;
export const VOICE_SETTINGS_FILE_KIND = 'zellous-voice-settings';

const S = (key, group, label, type, def, extra = {}) => ({ key, group, label, type, default: def, apply: 'live', ...extra });

export const VOICE_SETTINGS = [
  S('bitrateKbps', 'Capture', 'Bitrate', 'range', 96, { min: 8, max: 510, step: 1, unit: 'kbps', help: 'Opus average bitrate sent for your voice. 510 is the Opus maximum for stereo.', apply: 'renegotiate' }),
  S('sampleRate', 'Capture', 'Sample rate', 'select', 48000, { options: [[16000, '16 kHz'], [24000, '24 kHz'], [32000, '32 kHz'], [44100, '44.1 kHz'], [48000, '48 kHz (full band)']], help: 'Capture and processing rate. Opus is full band at 48 kHz.', apply: 'rejoin' }),
  S('channelMode', 'Capture', 'Channels', 'select', 'stereo', { options: [['mono', 'Mono'], ['stereo', 'Stereo']], help: 'Stereo keeps a stereo microphone and the soundboard in stereo; a mono microphone is sent as identical channels at almost no extra cost.', apply: 'rejoin' }),
  S('fec', 'Capture', 'Forward error correction', 'toggle', true, { help: 'Opus in-band FEC repairs single lost packets.', apply: 'renegotiate' }),
  S('dtx', 'Capture', 'Discontinuous transmission', 'toggle', false, { help: 'Stops sending during silence. Off keeps the stream continuous, which sounds better on music and breaths.', apply: 'renegotiate' }),
  S('cbr', 'Capture', 'Constant bitrate', 'toggle', false, { help: 'Send exactly the chosen bitrate instead of letting Opus use less on easy audio.', apply: 'renegotiate' }),
  S('frameMs', 'Capture', 'Packet length', 'select', 20, { options: [[10, '10 ms'], [20, '20 ms'], [40, '40 ms'], [60, '60 ms']], help: 'Audio per packet. Shorter is lower latency, longer is slightly more efficient.', apply: 'renegotiate' }),
  S('hubBitrateKbps', 'Hub', 'Hub encode bitrate', 'range', 128, { min: 8, max: 510, step: 1, unit: 'kbps', help: 'Applies only while you are the room hub: the bitrate the hub re-encodes everyone else at, which is the ceiling the room hears. An admin policy for the room overrides it.', apply: 'renegotiate' }),
  S('hubStereo', 'Hub', 'Hub stereo', 'toggle', true, { help: 'Applies only while you are the hub. Stereo keeps stereo sources (soundboard, stereo microphones) in stereo; off sends the room mono.', apply: 'renegotiate' }),
  S('hubFec', 'Hub', 'Hub forward error correction', 'toggle', true, { help: 'Applies only while you are the hub. In-band FEC on the relayed streams, whatever each listener asks for.', apply: 'renegotiate' }),
  S('echoCancellation', 'Processing', 'Echo cancellation', 'toggle', true, { help: 'Browser echo canceller on the live microphone track.' }),
  S('noiseSuppression', 'Processing', 'Noise suppression', 'select', 'browser', { options: [['off', 'Off'], ['browser', 'Browser'], ['rnnoise', 'RNNoise']], help: 'Off sends the raw microphone, Browser uses the built in suppressor, RNNoise uses the neural suppressor shipped with the app.' }),
  S('autoGain', 'Processing', 'Automatic gain control', 'toggle', true, { help: 'Browser gain control on the live microphone track.' }),
  S('inputGain', 'Processing', 'Input gain', 'range', 1, { min: 0, max: 4, step: 0.05, unit: 'x', help: 'Multiplier applied to your microphone before it is sent.' }),
  S('vadThreshold', 'Processing', 'Voice activity sensitivity', 'range', 0.15, { min: 0, max: 1, step: 0.01, help: 'Level at which voice-activated mode opens. Lower opens on quieter speech.' }),
  S('pttReleaseMs', 'Processing', 'Push-to-talk release delay', 'range', 150, { min: 0, max: 2000, step: 25, unit: 'ms', help: 'Keeps the microphone open this long after you let go, so the end of a sentence is not clipped.' }),
  S('masterVolume', 'Playback', 'Master volume', 'range', 1, { min: 0, max: 2, step: 0.01, unit: 'x', help: 'Volume of everyone you hear. Above 1 (100 percent) is boosted and passes through the limiter.' }),
  S('limiter', 'Playback', 'Limiter on boosted audio', 'toggle', true, { help: 'Prevents clipping when a volume is raised above 100 percent.' }),
  S('limiterThresholdDb', 'Playback', 'Limiter threshold', 'range', -3, { min: -24, max: 0, step: 1, unit: 'dB', help: 'Level where the limiter starts to act.' }),
  S('jitterBufferMs', 'Playback', 'Jitter buffer target', 'range', 60, { min: 0, max: 500, step: 5, unit: 'ms', help: 'Playout delay target. Higher rides out bursts of late packets, lower is more immediate.' }),
  S('soundboardVolume', 'Playback', 'Soundboard volume', 'range', 1, { min: 0, max: 1, step: 0.01, unit: 'x', help: 'How loud other people soundboard clips are for you.' }),
  S('playbackQuality', 'Playback', 'Playback quality', 'select', 'balanced', { options: [['interactive', 'Lowest latency'], ['balanced', 'Balanced'], ['playback', 'Highest stability']], help: 'Audio output latency hint for the processing graph.', apply: 'rejoin' }),
];

export const BY_KEY = Object.fromEntries(VOICE_SETTINGS.map((s) => [s.key, s]));
export const voiceDefaults = () => Object.fromEntries(VOICE_SETTINGS.map((s) => [s.key, s.default]));

export const clampSetting = (key, value) => {
  const s = BY_KEY[key];
  if (!s) return undefined;
  if (s.type === 'toggle') return value === true || value === 1 || value === '1' || value === 'true';
  if (s.type === 'select') {
    const hit = s.options.find(([v]) => String(v) === String(value));
    return hit ? hit[0] : s.default;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return s.default;
  const stepped = s.step ? Math.round((n - s.min) / s.step) * s.step + s.min : n;
  return Math.min(s.max, Math.max(s.min, Number(stepped.toFixed(4))));
};

export const normalizeSettings = (obj) => {
  const out = voiceDefaults();
  if (obj && typeof obj === 'object') for (const k of Object.keys(out)) if (k in obj) out[k] = clampSetting(k, obj[k]);
  return out;
};

const clampPeer = (v) => Math.min(3, Math.max(0, Number(v)));
export const normalizePeerVolumes = (obj) => {
  const out = {};
  if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) if (/^[0-9a-f]{64}$/.test(k) && Number.isFinite(Number(v)) && Number(v) !== 1) out[k] = clampPeer(v);
  return out;
};

export const buildSettingsFile = ({ settings, peerVolumes = {}, profiles = {}, now = Date.now() }) => JSON.stringify({
  kind: VOICE_SETTINGS_FILE_KIND, version: VOICE_SETTINGS_VERSION, exportedAt: Math.floor(now / 1000),
  settings: normalizeSettings(settings), peerVolumes: normalizePeerVolumes(peerVolumes),
  profiles: Object.fromEntries(Object.entries(profiles || {}).slice(0, 64).map(([k, v]) => [String(k).slice(0, 200), normalizeSettings(v)])),
}, null, 2);

export const parseSettingsFile = (text) => {
  let data; try { data = JSON.parse(text); } catch { return { ok: false, error: 'not valid JSON' }; }
  if (!data || data.kind !== VOICE_SETTINGS_FILE_KIND) return { ok: false, error: 'not a Zellous voice settings file' };
  if (!Number.isInteger(data.version) || data.version > VOICE_SETTINGS_VERSION) return { ok: false, error: 'file version ' + data.version + ' is newer than this app understands (' + VOICE_SETTINGS_VERSION + ')' };
  if (!data.settings || typeof data.settings !== 'object') return { ok: false, error: 'file has no settings' };
  const profiles = {};
  if (data.profiles && typeof data.profiles === 'object') for (const [k, v] of Object.entries(data.profiles).slice(0, 64)) profiles[String(k).slice(0, 200)] = normalizeSettings(v);
  return { ok: true, settings: normalizeSettings(data.settings), peerVolumes: normalizePeerVolumes(data.peerVolumes), profiles };
};

export const opusFmtp = (s) => ({
  maxaveragebitrate: 510000,
  maxplaybackrate: 48000,
  'sprop-maxcapturerate': Number(s.sampleRate) > 24000 ? 48000 : Number(s.sampleRate) > 16000 ? 24000 : 16000,
  stereo: 1,
  'sprop-stereo': s.channelMode === 'stereo' ? 1 : 0,
  useinbandfec: s.fec ? 1 : 0,
  usedtx: s.dtx ? 1 : 0,
  cbr: s.cbr ? 1 : 0,
  minptime: 10,
});

export const RENEGOTIATE_KEYS = VOICE_SETTINGS.filter((s) => ['fec', 'dtx', 'cbr', 'frameMs', 'channelMode', 'sampleRate'].includes(s.key)).map((s) => s.key);
export const HUB_KEYS = ['hubBitrateKbps', 'hubStereo', 'hubFec'];
