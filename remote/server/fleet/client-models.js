// The client configuration every computer gets (OpenCode's Magpie models / main / sub-agent models, Claude Code's model
// mapping) kept in step with what Magpie really offers -- the same rule as the AmeMesh pools (mesh-model-catalog.js
// followLive): a newer version of a model's line takes its place at once; a model Magpie has not offered for the whole
// grace period gives way to the newest offered version of its line, else is taken out. A main / sub-agent model taken
// out falls back to the main model (or the first one left). Claude Code mappings that are Magpie ids (with a '/') follow
// too; a plain name (claude-opus-5-5) is Claude Code's own and left alone. An empty catalog changes nothing.
'use strict';
const { followLive, missingLongEnough } = require('../mesh-model-catalog');

const clone = (v) => JSON.parse(JSON.stringify(v));
// Initial mappings for the Windose gateway. The panel owns subsequent edits, including an empty mapping.
const WINDOSE_MODELS = Object.freeze({
  opus: 'cc-ubuntu/claude/claude-opus-5-5',
  sonnet: 'cc-ubuntu/claude/claude-sonnet-5-5',
  haiku: 'cc-ubuntu/claude/claude-haiku-5-5',
  fable: 'devin/claude-fable-5-2',
});

const strip = (ref) => String(ref || '').replace(/^magpie\//, '');

// template: opencode.json-shaped; models: { opus, sonnet, ... }; live: Magpie ids; labels: { id: display name };
// missing: { key: since } (mutated). -> { template, models, changes: [text], opencode: bool, claude: bool }
function planClientModels(template, models, live, { labels = {}, missing = {}, now = Date.now(), grace, pinOpus = false } = {}) {
  const out = { template, models, changes: [], opencode: false, claude: false };
  const ids = [...(live || [])];
  const mag = template && template.providers && template.providers.magpie;
  if (!ids.length || !mag || !mag.models || typeof mag.models !== 'object') return out;
  const touched = new Set();
  // id -> what it becomes: a new id, or null (taken out); ids not listed stay
  let have = null;                                    // is an id already among the models being followed
  const follow = (key, id) => {
    // A pin survives a catalog outage, even after the normal retirement grace period.
    if (pinOpus && (key.startsWith('claude|') ? id === models.opus : /(?:^|\/)claude-opus[-.]/i.test(id))) return null;
    const r = followLive(id, ids);
    const gone = r.status === 'replace' || r.status === 'gone';
    if (gone) touched.add(key);
    if (r.status === 'upgrade') {                     // (as in the pools: an older version kept beside the newer one stays)
      missingLongEnough(missing, key, false, now, grace);
      return have && have(r.to) ? null : { to: r.to };
    }
    if (gone && missingLongEnough(missing, key, true, now, grace)) { delete missing[key]; touched.delete(key); return { to: r.to }; }
    if (!gone) missingLongEnough(missing, key, false, now, grace);
    return null;
  };

  const ren = {};
  have = (to) => Object.keys(mag.models).some((x) => x.toLowerCase() === String(to).toLowerCase());
  for (const id of Object.keys(mag.models)) { const f = follow('opencode|' + id, id); if (f) ren[id] = f.to; }
  let tpl = template;
  if (Object.keys(ren).length) {
    const next = {};
    for (const [id, e] of Object.entries(mag.models)) {
      if (!(id in ren)) { if (!next[id]) next[id] = e; continue; }
      const to = ren[id];
      if (to && !next[to] && !(to in mag.models && !(to in ren))) next[to] = { ...clone(e), modelID: to, name: labels[to] || to };
      out.changes.push(`OpenCode ${id} → ${to || '移出'}`);
    }
    if (Object.keys(next).length) {
      tpl = clone(template);
      tpl.providers.magpie.models = next;
      const keys = Object.keys(next);
      const fix = (ref, fallback) => {
        const id = strip(ref);
        if (!(id in ren)) return ref;
        const to = ren[id] && next[ren[id]] ? ren[id] : fallback;
        return to ? 'magpie/' + to : undefined;
      };
      const main = fix(tpl.model, keys[0]);
      if (main) tpl.model = main; else delete tpl.model;
      const mainId = main ? strip(main) : keys[0];
      if (tpl.small_model) { const s = fix(tpl.small_model, mainId); if (s) tpl.small_model = s; else delete tpl.small_model; }
      for (const a of Object.values(tpl.agents || {})) if (a && a.model) { const m = fix(a.model, mainId); if (m) a.model = m; else delete a.model; }
      out.template = tpl; out.opencode = true;
    } else out.changes.push('（Magpie 一个都不剩，OpenCode 模型列表先不动）');
  }

  have = null;
  const m2 = { ...(models || {}) };
  for (const [k, v] of Object.entries(models || {})) {
    if (typeof v !== 'string' || !v.includes('/')) continue;
    const f = follow('claude|' + v, v);
    if (!f) continue;
    if (f.to) m2[k] = f.to; else delete m2[k];
    out.changes.push(`Claude ${k} ${v} → ${f.to || 'Claude Code 自带模型名'}`);
    out.claude = true;
  }
  if (out.claude) out.models = m2;
  for (const k of Object.keys(missing)) if (!touched.has(k)) delete missing[k];
  return out;
}

module.exports = { planClientModels, WINDOSE_MODELS };
