const TTL_MS = 3 * 24 * 3600 * 1000;
const MAX_ENTRIES = 200;
export const OUTBOX_KINDS = [42, 1059];

export const createOutbox = ({ storage = null, key = 'wireweave.outbox', onChange = null, now = () => Date.now() } = {}) => {
  const entries = new Map();
  try {
    for (const e of JSON.parse((storage && storage.getItem(key)) || '[]')) if (e && e.event && e.event.id && now() - e.at < TTL_MS) entries.set(e.event.id, e);
  } catch (error) { if (onChange) onChange({ error }); }
  const save = () => {
    if (storage) { try { storage.setItem(key, JSON.stringify([...entries.values()])); } catch (error) { if (onChange) onChange({ error }); return; } }
    if (onChange) onChange({ count: entries.size });
  };
  return {
    add(event) {
      if (!event || !event.id || !OUTBOX_KINDS.includes(event.kind) || entries.has(event.id)) return;
      entries.set(event.id, { event, at: now() });
      while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
      save();
    },
    settle(id) { if (entries.delete(id)) save(); },
    has: (id) => entries.has(id),
    events: () => [...entries.values()].filter((e) => now() - e.at < TTL_MS).map((e) => e.event),
    count: () => entries.size,
  };
};
