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

// Firefox and Safari have the codecs but not MediaStreamTrackProcessor and Generator. There the samples go through a
// ScriptProcessorNode (no worklet file to load, so the page's script policy is untouched) in 20 ms blocks.
const RATE = 48000;
const BLOCK = 960;
const WEBCODECS = ['AudioEncoder', 'AudioDecoder', 'EncodedAudioChunk', 'AudioData'];

const encodeByNode = (track, onPacket) => {
  const context = new AudioContext({ sampleRate: RATE });
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const node = context.createScriptProcessor(2048, 1, 1);
  const mute = context.createGain();
  mute.gain.value = 0;
  const encoder = new AudioEncoder({ output: (chunk) => { const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); onPacket(data, chunk.timestamp); }, error: () => {} });
  encoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: 24000 });
  let pending = new Float32Array(0);
  let frames = 0;
  node.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);
    const joined = new Float32Array(pending.length + input.length);
    joined.set(pending); joined.set(input, pending.length);
    let at = 0;
    for (; joined.length - at >= BLOCK; at += BLOCK) {
      const data = joined.slice(at, at + BLOCK);
      if (encoder.state === 'configured') encoder.encode(new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: BLOCK, numberOfChannels: 1, timestamp: Math.round((frames * 1e6) / RATE), data }));
      frames += BLOCK;
    }
    pending = joined.slice(at);
  };
  source.connect(node);
  node.connect(mute);
  mute.connect(context.destination);
  context.resume().catch(() => {});
  return { track, stop() { try { node.onaudioprocess = null; source.disconnect(); node.disconnect(); } catch {} try { encoder.close(); } catch {} context.close().catch(() => {}); } };
};

const decodeByNode = () => {
  const context = new AudioContext({ sampleRate: RATE });
  const sink = context.createMediaStreamDestination();
  const node = context.createScriptProcessor(2048, 1, 1);
  const queue = [];
  let have = 0;
  const decoder = new AudioDecoder({
    output: (data) => { const out = new Float32Array(data.numberOfFrames); data.copyTo(out, { planeIndex: 0, format: 'f32-planar' }); data.close(); queue.push(out); have += out.length; while (have > RATE) { have -= queue.shift().length; } },
    error: () => {},
  });
  decoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1 });
  let head = null;
  let used = 0;
  node.onaudioprocess = (e) => {
    const out = e.outputBuffer.getChannelData(0);
    for (let i = 0; i < out.length; i += 1) {
      if (!head || used >= head.length) { head = queue.shift() || null; used = 0; if (head) have -= head.length; }
      out[i] = head ? head[used++] : 0;
    }
  };
  node.connect(sink);
  context.resume().catch(() => {});
  return {
    track: sink.stream.getAudioTracks()[0],
    stream: sink.stream,
    push(data, at) { if (decoder.state === 'configured') decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: at, data })); },
    stop() { try { node.onaudioprocess = null; node.disconnect(); decoder.close(); } catch {} context.close().catch(() => {}); },
  };
};

export const browserCarryCodec = () => {
  if (NEEDED.every((n) => typeof globalThis[n] === 'function')) return { encode, decode };
  if (WEBCODECS.every((n) => typeof globalThis[n] === 'function') && typeof globalThis.AudioContext === 'function' && typeof globalThis.MediaStream === 'function') return { encode: encodeByNode, decode: decodeByNode };
  return null;
};
