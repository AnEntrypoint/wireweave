// A relay answers at most its own cap of records, newest first, so a long list is read again page by page.
export const PAGE_FLOOR = 100;
const MAX_PAGES = 200;
const PAGE_TIMEOUT_MS = 8000;

let seq = 0;

const once = (pool, filter, timeoutMs) => new Promise((done) => {
  const id = 'policy-page-' + (++seq);
  const found = [];
  pool.subscribe(id, [filter], (event) => found.push(event), pool.eoseFromAll(() => { pool.unsubscribe(id); done(found); }, timeoutMs));
});

export const matches = (filter, event) => (!filter.kinds || filter.kinds.includes(event.kind))
  && (!filter.authors || filter.authors.includes(event.pubkey))
  && Object.entries(filter).every(([name, wanted]) => name[0] !== '#' || event.tags.some((t) => t[0] === name.slice(1) && wanted.includes(t[1])));

export const mayBeCut = (filter, events) => Number.isInteger(filter.limit) && events.filter((e) => matches(filter, e)).length >= PAGE_FLOOR;

export const readAll = async (pool, filter, { timeoutMs = PAGE_TIMEOUT_MS } = {}) => {
  const all = new Map();
  let until;
  for (let page = 0; page < MAX_PAGES; page++) {
    const found = await once(pool, until === undefined ? filter : { ...filter, until }, timeoutMs);
    const before = all.size;
    for (const event of found) all.set(event.id, event);
    if (all.size === before) break;
    const oldest = Math.min(...found.map((e) => e.created_at));
    if (until !== undefined && oldest >= until) break;
    until = oldest;
  }
  return [...all.values()];
};
