const LANE_BATCH_SAMPLES = 960;

class LaneTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null;
    this.batch = new Float32Array(LANE_BATCH_SAMPLES);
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
