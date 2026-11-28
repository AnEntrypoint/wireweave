import { FramePipeline } from './vad/frame-pipeline.js';
import { SMOOTHING_FRAMES } from './vad/constants.js';
import { AreaDownsampler, SpeechGuard, CATCHUP, QUEUE_LIMIT, frameDb, toInt16 } from './voice-thread-audio.js';

export class LaneAnalyser {
  constructor({ engine, sampleRate, onFrames }) {
    this.engine = engine;
    this.onFrames = onFrames;
    this.recent = [];
    this.labels = [];
    this.frames = [];
    this.down = new AreaDownsampler(sampleRate, CATCHUP.sampleRate);
    this.guard = new SpeechGuard();
    this.current = new Int16Array(CATCHUP.frameSamples);
    this.filled = 0;
    this.pipeline = new FramePipeline({ sampleRate, onFrame: (frame) => this.label(frame) });
  }

  label(frame) {
    this.recent.push(this.engine.score(frame));
    if (this.recent.length > SMOOTHING_FRAMES) this.recent.shift();
    const smoothed = this.recent.reduce((a, b) => a + b, 0) / this.recent.length;
    this.labels.push(smoothed >= CATCHUP.voicedLabelThreshold);
  }

  push(samples) {
    this.pipeline.push(samples);
    this.down.process(samples, (v) => {
      this.current[this.filled++] = toInt16(v);
      if (this.filled === CATCHUP.frameSamples) {
        this.frames.push(this.current);
        this.current = new Int16Array(CATCHUP.frameSamples);
        this.filled = 0;
      }
    });
    const ready = [];
    while (this.frames.length && this.labels.length) {
      const pcm = this.frames.shift();
      ready.push(pcm, this.guard.protects(frameDb(pcm), this.labels.shift()));
    }
    if (this.frames.length > QUEUE_LIMIT) this.frames.splice(0, this.frames.length - QUEUE_LIMIT);
    if (this.labels.length > QUEUE_LIMIT) this.labels.splice(0, this.labels.length - QUEUE_LIMIT);
    if (!ready.length) return;
    const count = ready.length / 2;
    const pcm = new Int16Array(count * CATCHUP.frameSamples);
    const flags = new Uint8Array(count);
    for (let i = 0; i < count; i++) { pcm.set(ready[2 * i], i * CATCHUP.frameSamples); flags[i] = ready[2 * i + 1] ? 1 : 0; }
    this.onFrames(pcm, flags);
  }
}
