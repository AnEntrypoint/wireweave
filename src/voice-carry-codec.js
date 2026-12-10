// The Opus a carried voice is made of. A program with other media objects (a bridge) passes its own to
// VoiceSession.setCarryCodec, with the same two functions:
//   encode(track, onPacket(opusBytes, timestampMicros)) -> { track, stop() }
//   decode() -> { track, stream?, push(opusBytes, timestampMicros), stop() }
const NEEDED = ['AudioEncoder', 'AudioDecoder', 'MediaStreamTrackProcessor', 'MediaStreamTrackGenerator', 'EncodedAudioChunk'];

const encode = (track, onPacket) => {
  const clone = track.clone();
  const reader = new MediaStreamTrackProcessor({ track: clone }).readable.getReader();
  let encoder = null;
  let stopped = false;
  (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || stopped) { value?.close(); return; }
      if (!encoder) {
        encoder = new AudioEncoder({ output: (chunk) => { const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); onPacket(data, chunk.timestamp); }, error: () => {} });
        encoder.configure({ codec: 'opus', sampleRate: value.sampleRate, numberOfChannels: value.numberOfChannels, bitrate: 24000 });
      }
      if (encoder.state === 'configured') encoder.encode(value);
      value.close();
    }
  })().catch(() => {});
  return { track, stop() { stopped = true; reader.cancel().catch(() => {}); clone.stop(); try { encoder?.close(); } catch {} } };
};

const decode = () => {
  const track = new MediaStreamTrackGenerator({ kind: 'audio' });
  const writer = track.writable.getWriter();
  const decoder = new AudioDecoder({ output: (data) => { writer.write(data).catch(() => data.close()); }, error: () => {} });
  decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
  return {
    track,
    push(data, at) { if (decoder.state === 'configured') decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: at, data })); },
    stop() { try { decoder.close(); } catch {} writer.close().catch(() => {}); track.stop(); },
  };
};

export const browserCarryCodec = () => (NEEDED.every((n) => typeof globalThis[n] === 'function') ? { encode, decode } : null);
