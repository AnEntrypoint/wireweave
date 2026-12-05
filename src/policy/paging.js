// A relay answers at most its own cap of records, newest first, so a long list is read again page by page: each relay by
// itself, since where one relay's page ends says nothing about where another's does.
export const PAGE_FLOOR = 100;
const MAX_PAGES = 200;
const PAGE_TIMEOUT_MS = 8000;
const LATE_MS = 1500;

let seq = 0;

// The wait is for silence: a long page still arriving, or a device busy checking signatures, is not a relay giving up.
const once = (pool, url, filter, timeoutMs) => new Promise((done) => {
  const id = 'policy-page-' + (++seq);
  const found = [];
  let answered = false;
  let timer = null;
  const end = () => { clearTimeout(timer); pool.unsubscribe(id); done({ found, answered }); };
  const wait = () => { clearTimeout(timer); timer = setTimeout(end, timeoutMs); };
  const finish = pool.eoseFromAll(end);
  wait();
  pool.subscribe(id, [filter], (event) => { found.push(event); wait(); }, (from, asked) => { answered = true; finish(from, asked); }, url ? { only: url } : {});
});

export const matches = (filter, event) => (!filter.kinds || filter.kinds.includes(event.kind))
  && (!filter.authors || filter.authors.includes(event.pubkey))
  && Object.entries(filter).every(([name, wanted]) => name[0] !== '#' || event.tags.some((t) => t[0] === name.slice(1) && wanted.includes(t[1])));

export const mayBeCut = (filter, events) => Number.isInteger(filter.limit) && events.filter((e) => matches(filter, e)).length >= PAGE_FLOOR;

// True when the relay answered every page up to its end.
const readRelay = async (pool, url, filter, timeoutMs, take) => {
  const seen = new Set();
  let until = filter.until;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { found, answered } = await once(pool, url, until === undefined ? filter : { ...filter, until }, timeoutMs);
    const before = seen.size;
    for (const event of found) { seen.add(event.id); take(event); }
    if (!answered) return false;
    if (seen.size === before) return true;
    const oldest = Math.min(...found.map((e) => e.created_at));
    if (until !== undefined && oldest >= until) return true;
    until = oldest;
  }
  return false;
};

const open = (pool, url) => pool.relays?.get(url)?.ws?.readyState === 1;

// since(url) narrows one relay's read; onEvent and onRead(url, complete) also report a relay that answers after the
// result has been handed over.
export const readAll = async (pool, filter, { timeoutMs = PAGE_TIMEOUT_MS, since = null, onEvent = null, onRead = null } = {}) => {
  const all = new Map();
  const take = (event) => { if (!all.has(event.id)) { all.set(event.id, event); onEvent?.(event); } };
  const urls = pool.relays && pool.urls?.length ? [...pool.urls] : [null];
  const reads = urls.map((url) => {
    const from = since?.(url);
    const read = readRelay(pool, url, from === undefined ? filter : { ...filter, since: from }, timeoutMs, take).then((complete) => onRead?.(url, complete));
    return { url, read };
  });
  const connected = reads.filter(({ url }) => url === null || open(pool, url));
  const waited = connected.length ? connected : reads;
  await Promise.all(waited.map(({ read }) => read));
  if (waited.length < reads.length) await Promise.race([Promise.all(reads.map(({ read }) => read)), new Promise((r) => setTimeout(r, LATE_MS))]);
  return [...all.values()];
};
