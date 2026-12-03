export const REPORT_KIND = 1984;
const RESOLUTION_KIND = 30078;
const RESOLUTION_TAG = 'zellous-report';
export const REPORTS_PER_PERSON = 20;
const SKEW_S = 120;
const HEX64 = /^[0-9a-f]{64}$/;
const ACTIONS = ['dismissed', 'deleted'];

const tagged = (event, name) => (event.tags || []).find((t) => t[0] === name);

export const reportFilters = (serverId) => [
  { kinds: [REPORT_KIND], '#s': [serverId], limit: 500 },
  { kinds: [RESOLUTION_KIND], '#s': [serverId], '#t': [RESOLUTION_TAG], limit: 500 }
];

export function resolutionFor({ serverId, target, action, upTo, now }) {
  if (!serverId || !HEX64.test(target || '') || !ACTIONS.includes(action) || !Number.isInteger(upTo)) throw new Error('reports: a server, a target, an action and a time are required');
  return { kind: RESOLUTION_KIND, created_at: Math.floor(now / 1000), tags: [['d', RESOLUTION_TAG + ':' + serverId + ':' + target], ['s', serverId], ['t', RESOLUTION_TAG]], content: JSON.stringify({ action, upTo }) };
}

function reportOf(event, serverId, now) {
  if (event.kind !== REPORT_KIND || tagged(event, 's')?.[1] !== serverId || event.created_at > now / 1000 + SKEW_S) return null;
  const about = tagged(event, 'e');
  const person = tagged(event, 'p');
  const eventId = HEX64.test(about?.[1] || '') ? about[1] : '';
  const pubkey = HEX64.test(person?.[1] || '') ? person[1] : '';
  if (!eventId && !pubkey) return null;
  return { target: eventId || pubkey, eventId, pubkey, by: event.pubkey, reason: String((eventId ? about[2] : person[2]) || 'other').slice(0, 20), at: event.created_at };
}

function resolvedUpTo(events, serverId, mayResolve) {
  const out = new Map();
  const head = RESOLUTION_TAG + ':' + serverId + ':';
  for (const event of events) {
    const d = tagged(event, 'd')?.[1] || '';
    if (event.kind !== RESOLUTION_KIND || !d.startsWith(head) || !mayResolve(event.pubkey, d.slice(head.length))) continue;
    let upTo = 0;
    try { upTo = Number(JSON.parse(event.content).upTo) || 0; } catch { continue; }
    const target = d.slice(head.length);
    out.set(target, Math.max(out.get(target) || 0, Math.min(upTo, event.created_at + SKEW_S)));
  }
  return out;
}

export function queueOf({ events, serverId, mayResolve, isFlagger, now, perPerson = REPORTS_PER_PERSON }) {
  if (typeof mayResolve !== 'function' || typeof isFlagger !== 'function' || !Number.isFinite(now)) throw new Error('reports: mayResolve, isFlagger and now are required');
  const done = resolvedUpTo(events, serverId, mayResolve);
  const latest = new Map();
  for (const event of events) {
    const report = reportOf(event, serverId, now);
    if (!report || report.at <= (done.get(report.target) || 0)) continue;
    const key = report.by + ' ' + report.target;
    if (!latest.has(key) || latest.get(key).at < report.at) latest.set(key, report);
  }
  const counted = new Map();
  const items = new Map();
  for (const report of [...latest.values()].sort((a, b) => b.at - a.at)) {
    const flag = isFlagger(report.by);
    const so = counted.get(report.by) || 0;
    if (!flag && so >= perPerson) continue;
    counted.set(report.by, so + 1);
    const item = items.get(report.target) || { target: report.target, eventId: report.eventId, pubkey: report.pubkey, at: report.at, flagged: false, reports: [] };
    item.flagged ||= flag;
    item.reports.push({ by: report.by, reason: report.reason, at: report.at, flag });
    items.set(report.target, item);
  }
  return [...items.values()].sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.reports.length - a.reports.length || b.at - a.at);
}
