const FRAME = 480;

export const createRnnoiseNode = async (ctx, loader, channels = 1) => {
  if (!ctx || ctx.sampleRate !== 48000) return null;
  const lanes = [];
  for (let c = 0; c < channels; c++) lanes.push({ dn: await loader(), inq: [], outq: new Float32Array(0), buf: new Float32Array(0) });
  const node = ctx.createScriptProcessor(1024, channels, channels);
  node.frames = 0;
  const push = (a, b) => { const out = new Float32Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
  node.onaudioprocess = (e) => {
    for (let c = 0; c < channels; c++) {
      const lane = lanes[c];
      const input = e.inputBuffer.getChannelData(Math.min(c, e.inputBuffer.numberOfChannels - 1));
      lane.buf = push(lane.buf, input);
      while (lane.buf.length >= FRAME) {
        const frame = lane.buf.slice(0, FRAME);
        lane.buf = lane.buf.slice(FRAME);
        lane.dn.score(frame);
        lane.outq = push(lane.outq, lane.dn.denoisedFrame());
        if (c === 0) node.frames++;
      }
      const out = e.outputBuffer.getChannelData(c);
      const n = Math.min(out.length, lane.outq.length);
      out.fill(0);
      out.set(lane.outq.subarray(0, n), out.length - n);
      lane.outq = lane.outq.slice(n);
    }
  };
  node.dispose = () => { node.onaudioprocess = null; try { node.disconnect(); } catch {} };
  return node;
};
