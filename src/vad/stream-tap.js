const LANE_BATCH_SAMPLES = 960;

const WORKLET_SOURCE = `
class TapProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('wireweave-vad-tap', TapProcessor);
`;

const LANE_WORKLET_SOURCE = `
class LaneTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null;
    this.batch = new Float32Array(${LANE_BATCH_SAMPLES});
    this.filled = 0;
    this.port.onmessage = (e) => { this.out = e.data.port; };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !ch.length || !this.out) return true;
    this.batch.set(ch, this.filled);
    this.filled += ch.length;
    if (this.filled + ch.length > this.batch.length) {
      this.out.postMessage(this.batch.slice(0, this.filled));
      this.filled = 0;
    }
    return true;
  }
}
registerProcessor('wireweave-lane-tap', LaneTapProcessor);
`;

const SCRIPT_PROCESSOR_BLOCK = 4096;

const loadedModules = new WeakMap();

const loadWorkletModule = (ctx, source) => {
  let bySource = loadedModules.get(ctx);
  if (!bySource) { bySource = new Map(); loadedModules.set(ctx, bySource); }
  let loading = bySource.get(source);
  if (!loading) {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    loading = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    bySource.set(source, loading);
  }
  return loading;
};

export const createStreamTap = async ({ ctx, stream, onSamples }) => {
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  let node;
  if (ctx.audioWorklet && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
    await loadWorkletModule(ctx, WORKLET_SOURCE);
    node = new AudioWorkletNode(ctx, 'wireweave-vad-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    node.port.onmessage = (e) => onSamples(e.data);
  } else {
    node = ctx.createScriptProcessor(SCRIPT_PROCESSOR_BLOCK, 1, 1);
    node.onaudioprocess = (e) => onSamples(Float32Array.from(e.inputBuffer.getChannelData(0)));
  }
  source.connect(node);
  node.connect(sink);
  sink.connect(ctx.destination);
  return {
    close() {
      try { source.disconnect(); } catch {}
      try { node.disconnect(); } catch {}
      try { sink.disconnect(); } catch {}
      if (node.port) node.port.onmessage = null;
    }
  };
};

export const createLaneStreamTap = async ({ ctx, stream, port }) => {
  await loadWorkletModule(ctx, LANE_WORKLET_SOURCE);
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  const node = new AudioWorkletNode(ctx, 'wireweave-lane-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
  node.port.postMessage({ port }, [port]);
  source.connect(node);
  node.connect(sink);
  sink.connect(ctx.destination);
  return {
    close() {
      try { source.disconnect(); } catch {}
      try { node.disconnect(); } catch {}
      try { sink.disconnect(); } catch {}
    }
  };
};
