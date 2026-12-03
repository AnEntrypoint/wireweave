const TAP_WORKLET_URL = new URL('./tap-worklet.js', import.meta.url).href;
const LANE_WORKLET_URL = new URL('./lane-tap-worklet.js', import.meta.url).href;

const SCRIPT_PROCESSOR_BLOCK = 4096;

const loadedModules = new WeakMap();

const loadWorkletModule = (ctx, url) => {
  let byUrl = loadedModules.get(ctx);
  if (!byUrl) { byUrl = new Map(); loadedModules.set(ctx, byUrl); }
  let loading = byUrl.get(url);
  if (!loading) {
    loading = ctx.audioWorklet.addModule(url);
    byUrl.set(url, loading);
  }
  return loading;
};

export const createStreamTap = async ({ ctx, stream, onSamples }) => {
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  let node;
  if (ctx.audioWorklet) {
    await loadWorkletModule(ctx, TAP_WORKLET_URL);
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
  await loadWorkletModule(ctx, LANE_WORKLET_URL);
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
