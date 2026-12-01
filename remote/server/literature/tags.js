// 文献标签: the labels an agent puts on papers to help sort them -- mostly from a conversation that belongs to no research
// project (projects.js files those). A label is a Zotero tag with the prefix "#" ("#物理光学"), so they stay apart from
// the keywords journals bring and sit together in Zotero's tag pane. Labels are only added here, never taken away (that
// is the user's, in Zotero or the window), and make no card on their own.
// Kept from drifting into "PO" / "物理光学" / "physical optics": at most 3 a call, 30 characters each, no commas or
// line breaks; one that differs from a label already in the library only by case or spaces is written as that one;
// list() shows the agents the labels there are, to reuse.
'use strict';

const PREFIX = '#', MAX_TAGS = 3, MAX_LEN = 30;
const tagKey = (s) => String(s || '').replace(/^#+/, '').toLowerCase().replace(/\s+/g, '');
const clean = (s) => String(s || '').replace(/^[\s#]+/, '').replace(/[,，;；\r\n\t#]+/g, ' ').replace(/\s+/g, ' ').trim();

function createTags({ api, mirror, log = () => {}, onChange = () => {} }) {
  // every label of the library -> Map(key -> { tag, n })
  function all() {
    const m = new Map();
    for (const it of mirror.items()) for (const t of it.tags || []) {
      if (!String(t).startsWith(PREFIX)) continue;
      const k = tagKey(t);
      if (!k) continue;
      const e = m.get(k) || { tag: t, n: 0 };
      e.n++; m.set(k, e);
    }
    return m;
  }
  // what was asked -> { ok, tags: ['#..'] } | { ok: false, msg } (an existing label's spelling kept)
  function norm(list) {
    if (list == null) return { ok: true, tags: [] };
    if (!Array.isArray(list)) return { ok: false, msg: 'tags 要是标签数组' };
    if (list.length > MAX_TAGS) return { ok: false, msg: `一次最多 ${MAX_TAGS} 个标签` };
    const have = all(), out = [], seen = new Set();
    for (const raw of list) {
      if (typeof raw !== 'string') return { ok: false, msg: 'tags 里要是文字' };
      const c = clean(raw);
      if (!c) return { ok: false, msg: `标签「${String(raw).slice(0, 20)}」是空的` };
      if (c.length > MAX_LEN) return { ok: false, msg: `标签最多 ${MAX_LEN} 个字：「${c.slice(0, 40)}」` };
      const k = tagKey(c);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(have.has(k) ? have.get(k).tag : PREFIX + c);
    }
    return { ok: true, tags: out };
  }

  // the labels onto a paper (its other tags, and their kind, kept) -> { ok, added: [...] }
  async function add(key, tags) {
    if (!tags || !tags.length) return { ok: true, added: [] };
    const put = async () => {
      const r = await api.get(`items/${key}`);
      const d = (r.data && (r.data.data || r.data)) || {};
      const cur = Array.isArray(d.tags) ? d.tags : [];
      const keys = new Set(cur.map((t) => tagKey(t.tag)).filter(Boolean));
      const added = tags.filter((t) => !keys.has(tagKey(t)));
      if (!added.length) return [];
      await api.patchItem(key, d.version || r.version, { tags: [...cur, ...added.map((tag) => ({ tag }))] });
      return added;
    };
    let added;
    try { added = await put(); } catch (e) { if (e.status !== 412) throw e; added = await put(); }     // (changed meanwhile: once more)
    if (added.length) {
      await mirror.refresh(true).catch(() => {});
      log(`文献：${key} 加了标签 ${added.join(' ')}`);
      onChange();
    }
    return { ok: true, added };
  }
  // tag_papers: papers of the library -> labels (each paper on its own)
  async function tagPapers(keys, list) {
    const n = norm(list);
    if (!n.ok) return n;
    if (!n.tags.length) return { ok: false, msg: '没有标签' };
    if (!api.canWrite()) return { ok: false, need: 'authorize', msg: '要先授权写入 Zotero（文献窗口上方）' };
    const results = [];
    for (const key of [...new Set(keys)]) {
      const it = mirror.item(key);
      if (!it) { results.push({ key, ok: false, msg: '库里没有这篇' }); continue; }
      try { const r = await add(key, n.tags); results.push({ key, ok: true, title: it.title || '', added: r.added }); }
      catch (e) { results.push({ key, ok: false, msg: e.message }); }
    }
    return { ok: results.some((x) => x.ok), tags: n.tags, results };
  }
  // the labels there are, most used first (for the agents to reuse, and the window's filter)
  function list() { return [...all().values()].sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag, 'zh')); }

  return { norm, add, tagPapers, list, PREFIX };
}

module.exports = { createTags, tagKey, PREFIX };
