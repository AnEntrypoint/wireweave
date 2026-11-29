export const DC_HEADER = 'WW1';
export const DC_CHUNK_MAX = 14000;

const TAG_JSON = 'J';
const BYTE_MARK = [0x57, 0x57, 0x31, 0x42];
const MAX_BYTE_HEADER = 80;

export const encodeJson = (obj) => DC_HEADER + TAG_JSON + JSON.stringify(obj);

export const encodeBytes = (segId, idx, total, bytes) => {
  const head = new TextEncoder().encode(DC_HEADER + 'B' + segId + ':' + idx + '/' + total + ':');
  const buf = new Uint8Array(head.length + bytes.length);
  buf.set(head, 0);
  buf.set(bytes, head.length);
  return buf.buffer;
};

export const decodeFrame = (data) => {
  if (typeof data === 'string') {
    if (!data.startsWith(DC_HEADER) || data[3] !== TAG_JSON) return null;
    try { return { kind: 'json', obj: JSON.parse(data.slice(4)) }; } catch { return null; }
  }
  const view = new Uint8Array(data instanceof ArrayBuffer ? data : data.buffer);
  if (view.length < 6) return null;
  for (let i = 0; i < BYTE_MARK.length; i++) if (view[i] !== BYTE_MARK[i]) return null;
  let colons = 0;
  let metaEnd = -1;
  for (let h = 4; h < view.length && h < MAX_BYTE_HEADER; h++) {
    if (view[h] === 0x3A) { colons++; if (colons === 2) { metaEnd = h; break; } }
  }
  if (metaEnd < 0) return null;
  const [segId, rest] = new TextDecoder().decode(view.subarray(4, metaEnd)).split(':');
  const [idxStr, totalStr] = rest.split('/');
  return { kind: 'bytes', segId, idx: +idxStr, total: +totalStr, payload: view.subarray(metaEnd + 1) };
};

export const beginSegment = (inbox, meta) => { inbox.set(meta.segId, { meta, parts: new Array(meta.total), received: 0 }); };

export const addSegmentPart = (inbox, segId, idx, payload) => {
  const entry = inbox.get(segId);
  if (!entry) return;
  if (!entry.parts[idx]) { entry.parts[idx] = payload; entry.received++; }
};

export const finishSegment = (inbox, segId) => {
  const entry = inbox.get(segId);
  if (!entry) return null;
  inbox.delete(segId);
  if (entry.received < entry.meta.total) return null;
  const total = entry.parts.reduce((n, p) => n + (p?.length || 0), 0);
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const p of entry.parts) { bytes.set(p, off); off += p.length; }
  return { meta: entry.meta, bytes };
};
