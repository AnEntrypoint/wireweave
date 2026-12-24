const SAMPLE_MS = 2000;
const HOLD_MS = 60000;
const PUSHING = 0.7;

export const createCapacity = (connections, { now = () => Date.now(), host = globalThis } = {}) => {
  const sent = new WeakMap();
  let tight = null;
  let lowBattery = false;
  let timer = null;
  host.navigator?.getBattery?.().then((battery) => {
    const read = () => { lowBattery = !battery.charging && battery.level < 0.2; };
    read();
    battery.addEventListener?.('levelchange', read);
    battery.addEventListener?.('chargingchange', read);
  }, () => {});

  const sample = async () => {
    let available = 0;
    let used = 0;
    let limited = false;
    for (const pc of connections()) {
      let report;
      try { report = await pc.getStats(); } catch { continue; }
      let bytes = 0;
      report.forEach((r) => {
        if (r.type === 'candidate-pair' && (r.nominated || r.selected)) { available += r.availableOutgoingBitrate || 0; bytes = r.bytesSent || bytes; }
        if (r.type === 'outbound-rtp' && r.qualityLimitationReason === 'bandwidth') limited = true;
      });
      const before = sent.get(pc);
      const at = now();
      sent.set(pc, { bytes, at });
      if (before && at > before.at) used += Math.max(0, bytes - before.bytes) * 8000 / (at - before.at);
    }
    if (available > 0 && (limited || used > available * PUSHING)) tight = { kbps: Math.round(Math.max(available, used) / 1000), at: now() };
  };

  return {
    start() { this.stop(); timer = setInterval(() => { sample(); }, SAMPLE_MS); timer?.unref?.(); },
    stop() { if (timer) clearInterval(timer); timer = null; },
    sample,
    read() {
      const link = host.navigator?.connection;
      return { kbps: tight && now() - tight.at < HOLD_MS ? tight.kbps : null, metered: !!link?.saveData || link?.type === 'cellular', lowBattery };
    }
  };
};
