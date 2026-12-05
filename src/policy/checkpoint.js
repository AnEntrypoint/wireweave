// How far each relay has been read through for what a server's owner wrote, kept with the records only that read can
// return: those without an 's' tag. Records naming the server are asked for in full every time, so no such ban rests here.
const PREFIX = 'ww_policy_read:';
const MARGIN_S = 2 * 86400;
const FULL_EVERY_S = 30 * 86400;
const MAX_CHARS = 200000;

const nowS = () => Math.floor(Date.now() / 1000);

export const loadRead = (storage, server, verify) => {
  if (!storage || !verify) return null;
  try {
    const kept = JSON.parse(storage.getItem(PREFIX + server) || 'null');
    if (kept?.v !== 1 || !(nowS() - kept.full < FULL_EVERY_S) || !Array.isArray(kept.events)) return null;
    const events = kept.events.filter((event) => verify(event));
    // A record that no longer verifies means the copy is not to be relied on: everything is read again.
    if (events.length !== kept.events.length) return null;
    return { relays: { ...kept.relays }, full: kept.full, events };
  } catch { return null; }
};

export const saveRead = (storage, server, { relays, full, events }) => {
  const text = JSON.stringify({ v: 1, full, relays, events });
  try {
    if (text.length > MAX_CHARS) storage.removeItem(PREFIX + server);
    else storage.setItem(PREFIX + server, text);
  } catch { try { storage.removeItem(PREFIX + server); } catch { /* storage refuses */ } }
};

// Where one relay's next read starts; a relay never read through is read from the beginning.
export const sinceOf = (read, url) => (Number.isInteger(read?.relays?.[url]) ? read.relays[url] - MARGIN_S : undefined);

// The same for a request that goes to every relay: only when each has been read through.
export const sinceAll = (read, urls) => {
  const each = (urls || []).map((url) => sinceOf(read, url));
  return each.length && each.every((since) => since !== undefined) ? Math.min(...each) : undefined;
};
