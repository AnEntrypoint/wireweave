import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webrtcMissing, NO_WEBRTC } from '../src/webrtc-available.js';
import { VoiceSession } from '../src/voice.js';

test('a browser without WebRTC, or with one that cannot be made, is found out', () => {
  assert.equal(webrtcMissing(undefined), true);
  assert.equal(webrtcMissing(function Stub() { throw new Error('blocked'); }), true);
  assert.equal(webrtcMissing(class { close() {} }), false);
});

test('voice does not join, and says why, where WebRTC is off', async () => {
  assert.equal(globalThis.RTCPeerConnection, undefined);
  const session = new VoiceSession({ auth: { pubkey: 'b'.repeat(64) }, relayPool: {}, xstate: {}, fsm: {}, mediaDevices: {} });
  session._may = () => true;
  const emitted = [];
  session._emit = (type, detail) => emitted.push([type, detail]);
  await session.connect('room');
  assert.deepEqual(emitted, [['removed', { reason: 'no-webrtc', message: NO_WEBRTC }]]);
  assert.equal(session.channelName, '');
});
