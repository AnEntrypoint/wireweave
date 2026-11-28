import { createRnnoiseLoader } from './vad/rnnoise-loader.js';
import { LaneAnalyser } from './lane-analyser.js';

const ports = new Map();

const openLane = async ({ id, moduleUrl, sampleRate, port }) => {
  try {
    const engine = await createRnnoiseLoader(() => import(moduleUrl))();
    const analyser = new LaneAnalyser({
      engine,
      sampleRate,
      onFrames: (pcm, flags) => self.postMessage({ type: 'frames', id, pcm, flags }, [pcm.buffer, flags.buffer])
    });
    port.onmessage = (e) => analyser.push(e.data);
    ports.set(id, port);
    self.postMessage({ type: 'lane-ready', id });
  } catch (e) {
    self.postMessage({ type: 'lane-failed', id, message: String((e && e.message) || e) });
  }
};

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'lane') openLane(m);
  else if (m.type === 'close') { ports.get(m.id)?.close(); ports.delete(m.id); }
};
