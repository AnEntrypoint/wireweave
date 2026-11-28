import { CATCHUP } from './voice-thread-audio.js';

const WORKER_MODULE_URL = new URL('./lane-worker.js', import.meta.url).href;

let worker = null;
let nextId = 1;
const lanes = new Map();

const startWorker = () => {
  const source = 'import ' + JSON.stringify(WORKER_MODULE_URL) + ';';
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const w = new Worker(url, { type: 'module', name: 'wireweave-lane-analysis' });
  URL.revokeObjectURL(url);
  w.onmessage = (e) => lanes.get(e.data.id)?.(e.data);
  w.onerror = (e) => { for (const handle of [...lanes.values()]) handle({ type: 'lane-failed', message: e.message || 'lane analysis worker failed' }); };
  return w;
};

export const openLaneAnalysis = ({ moduleUrl, sampleRate, onFrames }) => {
  if (!moduleUrl) return Promise.reject(new Error('lane analysis needs the RNNoise module url on the loader'));
  worker ||= startWorker();
  const id = nextId++;
  const channel = new MessageChannel();
  return new Promise((resolve, reject) => {
    lanes.set(id, (m) => {
      if (m.type === 'frames') {
        const frameSamples = CATCHUP.frameSamples;
        for (let i = 0; i < m.flags.length; i++) onFrames(m.pcm.slice(i * frameSamples, (i + 1) * frameSamples), !!m.flags[i]);
      } else if (m.type === 'lane-ready') {
        resolve({ port: channel.port1, close });
      } else if (m.type === 'lane-failed') {
        close();
        reject(new Error(m.message));
      }
    });
    worker.postMessage({ type: 'lane', id, moduleUrl, sampleRate, port: channel.port2 }, [channel.port2]);
  });
  function close() {
    if (!lanes.delete(id)) return;
    worker?.postMessage({ type: 'close', id });
    channel.port1.close();
    if (!lanes.size && worker) { worker.terminate(); worker = null; }
  }
};
