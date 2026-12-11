// A browser can switch WebRTC off (Firefox media.peerconnection.enabled, or an extension that blocks it). Nothing
// then answers an offer and the peer would still announce itself in the room, so it is told instead of joining.
export const NO_WEBRTC = 'This browser has WebRTC turned off, so voice cannot connect. In Firefox, open about:config and set media.peerconnection.enabled to true, and check any extension that blocks WebRTC. Then reload this page.';

export const webrtcMissing = (Ctor = globalThis.RTCPeerConnection) => {
  if (typeof Ctor !== 'function') return true;
  try { new Ctor({ iceServers: [] }).close(); return false; } catch { return true; }
};
