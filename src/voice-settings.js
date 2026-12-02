export const VOICE_SETTINGS_VERSION = 1;
export const VOICE_SETTINGS_FILE_KIND = 'zellous-voice-settings';

const S = (key, group, label, type, def, extra = {}) => ({ key, group, label, type, default: def, apply: 'live', ...extra });

export const VOICE_SETTINGS = [
  S('bitrateKbps', 'Capture', 'Bitrate', 'range', 96, { min: 8, max: 510, step: 1, unit: 'kbps', help: 'Opus bitrate you send; your upload is this much per connection. Measured on recorded speech (waveform SNR against what was sent): 48 kbps 12 dB, 96 kbps 21 dB, 128 kbps 24 dB, 192 kbps 28 dB, 256 kbps and above about 30 dB. 510 is the Opus maximum. Browsers give no control of Opus complexity.', apply: 'renegotiate' }),
  S('sampleRate', 'Capture', 'Sample rate', 'select', 48000, { options: [[16000, '16 kHz'], [24000, '24 kHz'], [32000, '32 kHz'], [44100, '44.1 kHz'], [48000, '48 kHz (full band)']], help: 'Capture and processing rate. Opus is full band at 48 kHz. Not measured on its own; the figures in this pane use 48 kHz.', apply: 'rejoin' }),
  S('channelMode', 'Capture', 'Channels', 'select', 'stereo', { options: [['mono', 'Mono'], ['stereo', 'Stereo']], help: 'Stereo keeps a stereo microphone and the soundboard in stereo. A mono microphone sent as stereo measured the same quality (SNR 20.4 dB against 21.1 dB mono at 96 kbps) at the same bitrate.', apply: 'rejoin' }),
  S('fec', 'Capture', 'Forward error correction', 'toggle', true, { help: 'Opus in-band FEC repairs single lost packets. No difference could be measured on a loss-free link; it only matters when packets are lost.', apply: 'renegotiate' }),
  S('dtx', 'Capture', 'Discontinuous transmission', 'toggle', false, { help: 'Stops sending during silence. Off keeps the stream continuous. On a loss-free link no quality difference was measured; DTX saves bandwidth only in silence.', apply: 'renegotiate' }),
  S('cbr', 'Capture', 'Constant bitrate', 'toggle', false, { help: 'Send exactly the chosen bitrate instead of letting Opus use less on easy audio. Raises upload to the full bitrate all the time.', apply: 'renegotiate' }),
  S('frameMs', 'Capture', 'Packet length', 'select', 20, { options: [[10, '10 ms'], [20, '20 ms'], [40, '40 ms'], [60, '60 ms']], help: 'Audio per packet others send to you. Measured: 10 ms is 100 packets per second, 60 ms is 25. Shorter is lower latency and more packet overhead.', apply: 'renegotiate' }),
  S('hubBitrateKbps', 'Hub', 'Hub encode bitrate', 'range', 128, { min: 8, max: 510, step: 1, unit: 'kbps', help: 'Applies only while you are the room hub: the bitrate the hub re-encodes everyone at, the ceiling the room hears. Your upload is this times the listeners times the people talking. Through a hub, recorded speech scored spectral distance 4.7 dB at 96 kbps, 4.2 at 128, 3.6 at 256 (lower is closer to the original). An admin policy overrides it.', apply: 'renegotiate' }),
  S('hubStereo', 'Hub', 'Hub stereo', 'toggle', true, { help: 'Applies only while you are the hub. Stereo keeps stereo sources (soundboard, stereo microphones) in stereo; off sends the room mono.', apply: 'renegotiate' }),
  S('hubFec', 'Hub', 'Hub forward error correction', 'toggle', true, { help: 'Applies only while you are the hub. In-band FEC on the relayed streams, whatever each listener asks for.', apply: 'renegotiate' }),
  S('echoCancellation', 'Processing', 'Echo cancellation', 'toggle', true, { help: 'Browser echo canceller on the live microphone track.' }),
  S('noiseSuppression', 'Processing', 'Noise suppression', 'select', 'browser', { options: [['off', 'Off'], ['browser', 'Browser'], ['rnnoise', 'RNNoise']], help: 'Off sends the raw microphone, Browser uses the built in suppressor, RNNoise uses the neural suppressor shipped with the app. On recorded speech with added room noise RNNoise lowered the noise between words by 25 dB and moved speech by under 0.5 dB; it adds about 10 ms and needs 48 kHz. RNNoise has no strength setting: mixing the raw microphone back in would comb-filter it.' }),
  S('autoGain', 'Processing', 'Automatic gain control', 'toggle', true, { help: 'Browser gain control on the live microphone track.' }),
  S('inputGain', 'Processing', 'Input gain', 'range', 1, { min: 0, max: 4, step: 0.05, unit: 'x', help: 'Multiplier applied to your microphone before it is sent.' }),
  S('inputLimiter', 'Processing', 'Limit loud input', 'toggle', false, { help: 'A limiter after the input gain, so shouting or a high gain does not clip what others hear.' }),
  S('vadThreshold', 'Processing', 'Voice activity sensitivity', 'range', 0.15, { min: 0, max: 1, step: 0.01, help: 'Level at which voice-activated mode opens. Lower opens on quieter speech.' }),
  S('pttKey', 'Processing', 'Push-to-talk key', 'select', 'Space', { options: [['Space', 'Space'], ['KeyV', 'V'], ['KeyB', 'B'], ['KeyG', 'G'], ['Backquote', 'Backtick'], ['ControlRight', 'Right Ctrl'], ['AltRight', 'Right Alt'], ['ShiftRight', 'Right Shift'], ['F8', 'F8']], help: 'The key you hold to talk. It is ignored while you type in a text field.' }),
  S('pttReleaseMs', 'Processing', 'Push-to-talk release delay', 'range', 150, { min: 0, max: 2000, step: 25, unit: 'ms', help: 'Keeps the microphone open this long after you let go, so the end of a sentence is not clipped.' }),
  S('masterVolume', 'Playback', 'Master volume', 'range', 1, { min: 0, max: 2, step: 0.01, unit: 'x', help: 'Volume of everyone you hear. Above 1 (100 percent) is boosted and passes through the limiter.' }),
  S('limiter', 'Playback', 'Limiter on boosted audio', 'toggle', true, { help: 'Prevents clipping when a volume is raised above 100 percent.' }),
  S('limiterThresholdDb', 'Playback', 'Limiter threshold', 'range', -3, { min: -24, max: 0, step: 1, unit: 'dB', help: 'Level where the limiter starts to act.' }),
  S('jitterBufferMs', 'Playback', 'Jitter buffer target', 'range', 60, { min: 0, max: 500, step: 5, unit: 'ms', help: 'Playout delay target; it is added to the delay you hear. Higher rides out bursts of late packets. Measured end to end: about 80 ms direct and 170 ms through a hub with the 60 ms default.' }),
  S('cameraResolution', 'Camera', 'Camera resolution', 'select', 360, { options: [[180, '180p'], [360, '360p'], [480, '480p'], [720, '720p'], [1080, '1080p']], help: 'Asked of the camera; it gives the closest mode it has. Higher costs more upload and processor time. Through a hub the hub re-encodes the picture. Discord never receives video: the bridge is audio only.' }),
  S('cameraFps', 'Camera', 'Camera frame rate', 'select', 30, { options: [[10, '10 fps'], [15, '15 fps'], [24, '24 fps'], [30, '30 fps'], [60, '60 fps']], help: 'Asked of the camera. Higher is smoother and costs more upload and processor time.' }),
  S('cameraBitrateKbps', 'Camera', 'Camera bitrate cap', 'range', 0, { min: 0, max: 8000, step: 50, unit: 'kbps', help: 'Upper limit on your camera upload for each connection. 0 lets the browser decide. It limits your link to the hub; what others receive from the hub follows the hub cap.' }),
  S('videoCodec', 'Camera', 'Video codec', 'select', 'auto', { options: [['auto', 'Browser choice'], ['VP8', 'VP8'], ['VP9', 'VP9'], ['H264', 'H.264'], ['AV1', 'AV1']], help: 'Codec for the video you send, camera or screen. VP9 and AV1 save upload and cost more processor time. A connection that cannot use it falls back and says so. The hub re-encodes with its own browser choice.' }),
  S('mirrorPreview', 'Camera', 'Mirror my preview', 'toggle', true, { help: 'Flips only what you see of yourself. Others receive the picture unmirrored.' }),
  S('backgroundBlur', 'Camera', 'Blur my background', 'toggle', false, { help: 'Uses the blur built into your system camera. Shown only where the browser reports it.' }),
  S('screenResolution', 'Screen share', 'Screen resolution', 'select', 'source', { options: [[720, '720p'], [1080, '1080p'], ['source', 'Native']], help: 'Native keeps the screen size. Smaller saves upload. Discord never receives screen shares: the bridge is audio only.' }),
  S('screenFps', 'Screen share', 'Screen frame rate', 'select', 15, { options: [[5, '5 fps'], [15, '15 fps'], [30, '30 fps'], [60, '60 fps']], help: 'Upper limit on captured frames. Use 30 or 60 for motion, 5 for slides.' }),
  S('screenBitrateKbps', 'Screen share', 'Screen bitrate cap', 'range', 0, { min: 0, max: 8000, step: 50, unit: 'kbps', help: 'Upper limit on your screen upload for each connection. 0 lets the browser decide.' }),
  S('screenAudio', 'Screen share', 'Share sound with the screen', 'toggle', false, { help: 'Mixed into your voice stream: everyone in the room, and Discord through the bridge, hears it. Muting your microphone mutes it too, and with push to talk it is sent only while you talk. Applies to the next share. Some browsers offer sound only for a tab.' }),
  S('screenHint', 'Screen share', 'Optimise screen for', 'select', 'detail', { options: [['detail', 'Detail (text)'], ['motion', 'Motion (video, games)']], help: 'Detail keeps text sharp and drops frames when the link is short; motion keeps frames and lowers sharpness.' }),
  S('incomingVideo', 'Video from others', 'Quality of video you receive', 'select', 'auto', { options: [['auto', 'Automatic'], ['high', 'Full'], ['low', 'Low data (about 150 kbps)']], help: 'Asks whoever sends you video, the hub or a direct peer. Full keeps the resolution when the link is short and allows up to 6 Mbps, within the cap the sender or hub has set. Low data asks for a third of the size. A browser running an older version ignores the request.' }),
  S('hubVideoBitrateKbps', 'Hub', 'Hub video cap', 'range', 0, { min: 0, max: 8000, step: 50, unit: 'kbps', help: 'Applies only while you are the room hub: upper limit on each video stream you relay. 0 lets your browser decide. Your upload is about this times the viewers times the cameras.' }),
  S('soundboardVolume', 'Playback', 'Soundboard volume', 'range', 1, { min: 0, max: 1, step: 0.01, unit: 'x', help: 'How loud other people soundboard clips are for you.' }),
  S('playbackQuality', 'Playback', 'Playback quality', 'select', 'balanced', { options: [['interactive', 'Lowest latency'], ['balanced', 'Balanced'], ['playback', 'Highest stability']], help: 'Audio output latency hint for the processing graph.', apply: 'rejoin' }),
];

const CLEAN = { echoCancellation: true, noiseSuppression: 'browser', autoGain: true };
const RAW = { echoCancellation: false, noiseSuppression: 'off', autoGain: false };
export const VOICE_PRESETS = [
  { id: 'voice', label: 'Voice', help: '64 kbps mono, noise suppression and echo cancellation on, silence not sent.', patch: { bitrateKbps: 64, channelMode: 'mono', dtx: true, fec: true, frameMs: 20, cbr: false, ...CLEAN } },
  { id: 'music', label: 'Music', help: '256 kbps stereo with all microphone processing off. Use headphones.', patch: { bitrateKbps: 256, channelMode: 'stereo', dtx: false, fec: true, frameMs: 20, cbr: false, ...RAW } },
  { id: 'lowdata', label: 'Low data', help: '24 kbps mono in 60 ms packets, silence not sent.', patch: { bitrateKbps: 24, channelMode: 'mono', dtx: true, fec: true, frameMs: 60, cbr: false, ...CLEAN } },
  { id: 'max', label: 'Max', help: '510 kbps stereo, constant bitrate, microphone processing off. Use headphones.', patch: { bitrateKbps: 510, channelMode: 'stereo', dtx: false, fec: true, frameMs: 20, cbr: true, ...RAW } },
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
export const VIDEO_WANTS = ['auto', 'high', 'low'];
