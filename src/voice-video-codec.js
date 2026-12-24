const NEEDED = ['VideoEncoder', 'VideoDecoder', 'EncodedVideoChunk', 'VideoFrame'];
const CODEC = 'vp8';
const KEY_EVERY_MS = 2000;
const MAX_QUEUED = 2;

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
export const fitSize = (width, height, longest) => {
  const scale = Math.min(1, longest / Math.max(width, height));
  return [even(width * scale), even(height * scale)];
};

const framesByProcessor = (track, onFrame) => {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      onFrame(value);
    }
  })().catch(() => {});
  return () => { reader.cancel().catch(() => {}); };
};

const framesByElement = (track, onFrame, fps) => {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track]);
  video.play().catch(() => {});
  const timer = setInterval(() => { if (video.videoWidth) onFrame(new VideoFrame(video, { timestamp: Math.round(performance.now() * 1000) })); }, 1000 / fps);
  return () => { clearInterval(timer); video.srcObject = null; };
};

const encode = (source, onChunk, { kbps, fps, longest }) => {
  const track = source.clone();
  let encoder = null;
  let size = '';
  let wantKey = true;
  let keyed = 0;
  let taken = -Infinity;
  let stopped = false;
  const onFrame = (frame) => {
    const due = frame.timestamp - taken >= 1e6 / fps - 2000;
    if (stopped || !due || (encoder && encoder.encodeQueueSize > MAX_QUEUED)) { frame.close(); return; }
    taken = frame.timestamp;
    const [width, height] = fitSize(frame.displayWidth, frame.displayHeight, longest);
    if (!encoder || encoder.state === 'closed') {
      size = '';
      encoder = new VideoEncoder({ output: (chunk) => { const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); onChunk(data, chunk.type === 'key', chunk.timestamp); }, error: () => {} });
    }
    if (size !== width + 'x' + height) {
      size = width + 'x' + height;
      encoder.configure({ codec: CODEC, width, height, bitrate: kbps * 1000, framerate: fps, latencyMode: 'realtime' });
      wantKey = true;
    }
    const now = performance.now();
    const keyFrame = wantKey || now - keyed >= KEY_EVERY_MS;
    if (keyFrame) { wantKey = false; keyed = now; }
    encoder.encode(frame, { keyFrame });
    frame.close();
  };
  const halt = typeof MediaStreamTrackProcessor === 'function' ? framesByProcessor(track, onFrame) : framesByElement(track, onFrame, fps);
  return {
    keyframe() { wantKey = true; },
    stop() { stopped = true; halt(); track.stop(); try { encoder?.close(); } catch {} },
  };
};

const sinkByGenerator = () => {
  const track = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = track.writable.getWriter();
  return {
    track,
    draw(frame) { writer.write(frame).catch(() => frame.close()); },
    stop() { writer.close().catch(() => {}); track.stop(); },
  };
};

const sinkByCanvas = () => {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const stream = canvas.captureStream();
  return {
    track: stream.getVideoTracks()[0],
    stream,
    draw(frame) {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
      context.drawImage(frame, 0, 0);
      frame.close();
    },
    stop() { stream.getTracks().forEach((t) => t.stop()); },
  };
};

const decode = () => {
  const sink = typeof MediaStreamTrackGenerator === 'function' ? sinkByGenerator() : sinkByCanvas();
  let decoder = null;
  const open = () => {
    decoder = new VideoDecoder({ output: (frame) => sink.draw(frame), error: () => {} });
    decoder.configure({ codec: CODEC, optimizeForLatency: true });
  };
  return {
    track: sink.track,
    stream: sink.stream,
    push(data, key, timestamp) {
      if (!decoder || decoder.state === 'closed') { if (!key) return; open(); }
      decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
    },
    stop() { try { decoder?.close(); } catch {} sink.stop(); },
  };
};

export const browserVideoCodec = () => {
  if (!NEEDED.every((n) => typeof globalThis[n] === 'function')) return null;
  const source = typeof globalThis.MediaStreamTrackProcessor === 'function' || !!globalThis.document;
  const sink = typeof globalThis.MediaStreamTrackGenerator === 'function' || !!globalThis.document;
  return source && sink ? { encode, decode } : null;
};
