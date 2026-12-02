export const MENTION_MARK = 'mention';
export const MAX_MENTION_TAGS = 20;
const MAX_NAME = 64;
const WORD = /[\p{L}\p{N}_]/u;
const JOINER = /[-.]/;
const LEAD = /[\s([{"'\u201c\u2018*_~|>]/;
const PUBKEY = /^[0-9a-f]{64}$/;

const cleanName = (name) => String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME);

export const mentionTagsOf = (tags) => {
  const out = [];
  for (const t of tags || []) {
    if (t[0] !== 'p' || t[3] !== MENTION_MARK || !PUBKEY.test(t[1] || '')) continue;
    const name = cleanName(t[4]);
    if (name) out.push({ pubkey: t[1], name });
  }
  return out.slice(0, MAX_MENTION_TAGS);
};

const index = (people, tagged) => {
  const byName = new Map();
  const add = (name, pubkey, replace) => {
    const clean = cleanName(name);
    if (!clean) return;
    const key = clean.toLowerCase();
    const entry = byName.get(key);
    if (!entry || (replace && !entry.tagged)) byName.set(key, { name: clean, pubkeys: new Set(pubkey ? [pubkey] : []), tagged: replace });
    else if (pubkey && entry.tagged === replace) entry.pubkeys.add(pubkey);
  };
  for (const t of tagged || []) add(t.name, t.pubkey, true);
  for (const p of people || []) add(p.name, p.pubkey, false);
  return [...byName.entries()].sort((a, b) => b[0].length - a[0].length);
};

const endsHere = (text, at) => {
  const next = text[at];
  if (next === undefined) return true;
  if (WORD.test(next)) return false;
  return !(JOINER.test(next) && WORD.test(text[at + 1] || ''));
};

export const findMentions = (text, people = [], tagged = []) => {
  const source = String(text || '');
  const lower = source.toLowerCase();
  const names = index(people, tagged);
  const out = [];
  for (let i = source.indexOf('@'); i !== -1; i = source.indexOf('@', i + 1)) {
    if (i > 0 && !LEAD.test(source[i - 1])) continue;
    const hit = names.find(([key]) => lower.startsWith(key, i + 1) && endsHere(source, i + 1 + key.length));
    if (!hit) continue;
    const [key, entry] = hit;
    out.push({ start: i, end: i + 1 + key.length, text: source.slice(i, i + 1 + key.length), name: entry.name, pubkeys: [...entry.pubkeys] });
    i += key.length;
  }
  return out;
};

export const mentionsPubkey = (text, pubkey, people = [], tagged = []) => !!pubkey && findMentions(text, people, tagged).some((m) => m.pubkeys.includes(pubkey));

export const resolveMentions = (text, people = [], picked = []) => {
  const seen = new Set();
  const out = [];
  for (const m of findMentions(text, people, picked)) {
    for (const pubkey of m.pubkeys) {
      const key = pubkey + '|' + m.name.toLowerCase();
      if (seen.has(key) || !PUBKEY.test(pubkey)) continue;
      seen.add(key);
      out.push({ pubkey, name: m.text.slice(1) });
    }
  }
  return out.slice(0, MAX_MENTION_TAGS);
};

export const buildMentionTags = (mentions) => (mentions || [])
  .filter((m) => PUBKEY.test(m.pubkey || '') && cleanName(m.name))
  .slice(0, MAX_MENTION_TAGS)
  .map((m) => ['p', m.pubkey, '', MENTION_MARK, cleanName(m.name)]);
