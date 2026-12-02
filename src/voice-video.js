export const VIDEO_SIZES = { 180: [320, 180], 360: [640, 360], 480: [854, 480], 720: [1280, 720], 1080: [1920, 1080] };
export const LOW_VIDEO_KBPS = 150;
export const LOW_VIDEO_SCALE = 3;
export const FULL_VIDEO_KBPS = 6000;

export const CAMERA_KEYS = ['cameraResolution', 'cameraFps', 'backgroundBlur'];
export const SCREEN_KEYS = ['screenResolution', 'screenFps', 'screenHint'];
export const VIDEO_SENDER_KEYS = ['cameraBitrateKbps', 'screenBitrateKbps', 'videoCodec', 'hubVideoBitrateKbps', 'screenHint'];

const sized = (height) => { const s = VIDEO_SIZES[height]; return s ? { width: { ideal: s[0] }, height: { ideal: s[1] } } : {}; };

export const cameraConstraints = (settings, deviceId = null) => ({
  ...sized(settings.cameraResolution), frameRate: { ideal: settings.cameraFps }, backgroundBlur: !!settings.backgroundBlur, ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
});

export const screenConstraints = (settings) => ({ ...sized(settings.screenResolution), frameRate: { ideal: settings.screenFps, max: settings.screenFps } });

export const videoSenderPlan = (settings, { own, screen, want = 'auto' }) => {
  let kbps = own ? (screen ? settings.screenBitrateKbps : settings.cameraBitrateKbps) : settings.hubVideoBitrateKbps;
  let scale = 1;
  if (want === 'low') { kbps = kbps ? Math.min(kbps, LOW_VIDEO_KBPS) : LOW_VIDEO_KBPS; scale = LOW_VIDEO_SCALE; }
  if (want === 'high' && !kbps) kbps = FULL_VIDEO_KBPS;
  return {
    maxBitrate: kbps ? kbps * 1000 : null, scale, codec: own ? settings.videoCodec : 'auto',
    degradation: own && screen ? (settings.screenHint === 'motion' ? 'maintain-framerate' : 'maintain-resolution') : want === 'high' ? 'maintain-resolution' : 'balanced',
  };
};

export const applyVideoSender = async (sender, plan) => {
  const p = sender.getParameters();
  if (!p.encodings || !p.encodings.length) return false;
  const e = p.encodings[0];
  if (plan.maxBitrate) e.maxBitrate = plan.maxBitrate; else delete e.maxBitrate;
  e.scaleResolutionDownBy = plan.scale;
  const codec = plan.codec === 'auto' ? null : (p.codecs || []).find((c) => c.mimeType.toLowerCase() === 'video/' + plan.codec.toLowerCase());
  if (codec) e.codec = { mimeType: codec.mimeType, clockRate: codec.clockRate, ...(codec.sdpFmtpLine ? { sdpFmtpLine: codec.sdpFmtpLine } : {}) }; else delete e.codec;
  p.degradationPreference = plan.degradation;
  await sender.setParameters(p);
  return plan.codec === 'auto' || !!codec;
};

const ownTrack = (s) => (s.cameraStream ? s.cameraStream.getVideoTracks()[0] || null : null);

export const applyPeerVideo = (s, peer) => {
  if (!peer.pc || peer.pc.signalingState !== 'stable') return;
  for (const sender of peer.pc.getSenders()) {
    if (!sender.track || sender.track.kind !== 'video') continue;
    const own = sender.track === ownTrack(s);
    const plan = videoSenderPlan(s.audioSettings, { own, screen: own && s.screenSharing, want: peer.videoWant || 'auto' });
    applyVideoSender(sender, plan).then((codecOk) => {
      if (codecOk || s._codecWarned === plan.codec) return;
      s._codecWarned = plan.codec;
      s._emit('media-warning', { message: 'this connection cannot send ' + plan.codec + ', the browser picked another video codec' });
    }).catch((e) => s._emit('media-warning', { message: 'could not apply the video settings: ' + (e && e.message) }));
  }
};

export const applyAllVideo = (s) => { for (const [, peer] of s.peers) applyPeerVideo(s, peer); };

export const constrainLiveVideo = (s) => {
  const track = ownTrack(s); if (!track) return;
  if (s.screenSharing) track.contentHint = s.audioSettings.screenHint;
  const c = s.screenSharing ? screenConstraints(s.audioSettings) : cameraConstraints(s.audioSettings);
  track.applyConstraints(c).catch((e) => s._emit('media-warning', { message: 'could not change the video: ' + (e && e.message) }));
};

export const replaceCamera = async (s, deviceId) => {
  s.videoDeviceId = deviceId || null;
  const old = s.cameraStream;
  if (!old || s.screenSharing) return false;
  const stream = await s.md.getUserMedia({ video: cameraConstraints(s.audioSettings, s.videoDeviceId) });
  if (s.cameraStream !== old) { stream.getTracks().forEach((t) => t.stop()); return false; }
  const was = old.getVideoTracks()[0];
  const next = stream.getVideoTracks()[0];
  s.cameraStream = stream;
  next.onended = () => { if (s.cameraStream === stream) s.setCamera(false); };
  for (const [, peer] of s.peers) if (peer.pc) for (const sender of peer.pc.getSenders()) if (sender.track === was) await sender.replaceTrack(next);
  old.getTracks().forEach((t) => t.stop());
  applyAllVideo(s);
  s._emit('local-video', { stream });
  return true;
};
