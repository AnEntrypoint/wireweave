const bare = (id) => String(id == null ? '' : id).replace(/^room-/, '');

export function normalizeChannelData(data) {
  const cats = [];
  const seen = new Set();
  const addCat = (c) => { const k = bare(c.id); if (!k || seen.has(k)) return; seen.add(k); cats.push({ ...c, id: String(c.id) }); };
  for (const c of data.categories || []) if (c && c.id != null) addCat(c);
  for (const c of data.channels || []) if (c && c.type === 'category') addCat({ id: bare(c.id), name: c.name, position: c.position || 0 });
  const catOf = (id) => { const k = bare(id); return seen.has(k) ? cats.find((c) => bare(c.id) === k).id : null; };
  const channels = [];
  for (const c of data.channels || []) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'category') continue;
    if (!c.categoryId && catOf(c.id)) continue;
    let categoryId = c.categoryId ? (catOf(c.categoryId) || c.categoryId) : null;
    let parentChannelId = c.parentChannelId || null;
    if (!categoryId && parentChannelId && catOf(parentChannelId)) { categoryId = catOf(parentChannelId); parentChannelId = null; }
    channels.push({ ...c, categoryId, parentChannelId: parentChannelId || undefined });
  }
  return { channels, categories: cats };
}
