// AmeMesh model pools follow new releases. The agents report the models each harness offers (Codex models_cache.json,
// `agy models`); OpenCode's `magpie/<id>` models come from the NAS's Magpie catalog. Claude Code is not tracked: the pools
// use its `opus` / `sonnet` aliases, which already mean the newest model.
// - A newer version of a series a pool already uses (gpt-6.2-astra -> gpt-6.3-astra, claude-opus-5-5-high ->
//   claude-opus-5-6-high, magpie/devin/claude-fable-5-2 -> …-5-3) replaces it automatically; caps rules follow it.
// - A series never seen before (e.g. a new gpt-…-nova) is not put anywhere: the user is asked once which pool it joins.
// The first catalog seen for a harness is a baseline: what exists then is "known", so only later arrivals are asked.
'use strict';
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('./lib/json-store');

const EFFORT = /-(low|medium|high|xhigh|max)$/i;
const HARNESSES = ['codex', 'agy', 'opencode'];
const MACHINE_TTL_MS = 14 * 86400e3;
const HISTORY_MAX = 50;

// '<prefix/>words-and-version[-effort]' -> { series, sig, nums } or null for unversioned ids and routing aliases.
// series: prefix + name words (what "the same model line" means); sig adds the effort, which must match to upgrade.
function parseModel(raw) {
  const id = String(raw || '').trim();
  if (!id || /(^|\/)(group|auto)\//i.test(id)) return null;
  const slash = id.lastIndexOf('/');
  const prefix = slash >= 0 ? id.slice(0, slash + 1).toLowerCase() : '';
  let base = id.slice(slash + 1);
  const em = EFFORT.exec(base);
  const effort = em ? em[1].toLowerCase() : '';
  if (em) base = base.slice(0, -em[0].length);
  const nums = [];
  const words = [];
  for (const t of base.split('-')) {
    if (/^\d+(\.\d+)*$/.test(t)) nums.push(...t.split('.').map(Number));
    else if (/^[a-z][a-z0-9]*$/i.test(t)) words.push(t.toLowerCase());
    else return null;
  }
  if (!nums.length || !words.length) return null;
  const series = prefix + words.join('-');
  return { series, sig: `${series}@${effort}`, nums, effort };
}

function cmpNums(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

// Pure planning step: upgrades to apply and series nobody has seen yet.
function planUpgrades(pools, catalogs, { seen = new Set(), baselined = {} } = {}) {
  const parsed = {};
  for (const h of HARNESSES) {
    parsed[h] = (catalogs[h] || []).map((m) => ({ model: m, p: parseModel(m) })).filter((x) => x.p);
  }
  const upgrades = [];
  for (const [pool, list] of Object.entries(pools || {})) {
    for (let i = 0; i < (list || []).length; i++) {
      const c = list[i];
      const h = String(c && c.harness || '').toLowerCase();
      const p = parsed[h] && parseModel(c.model);
      if (!p) continue;
      let best = null;
      for (const x of parsed[h]) {
        if (x.p.sig === p.sig && cmpNums(x.p.nums, p.nums) > 0 && (!best || cmpNums(x.p.nums, best.p.nums) > 0)) best = x;
      }
      if (!best) continue;
      const dup = list.some((o) => o && String(o.harness || '').toLowerCase() === h && String(o.model || '').toLowerCase() === best.model.toLowerCase());
      if (!dup) upgrades.push({ pool, index: i, harness: h, from: c.model, to: best.model });
    }
  }
  const known = new Set(seen);
  for (const list of Object.values(pools || {})) {
    for (const c of list || []) {
      const p = parseModel(c && c.model);
      if (p) known.add(`${String(c.harness || '').toLowerCase()}|${p.series}`);
    }
  }
  const newSeries = [];
  const nowSeen = new Set(known);
  for (const h of HARNESSES) {
    for (const x of parsed[h]) {
      const key = `${h}|${x.p.series}`;
      if (nowSeen.has(key)) continue;
      nowSeen.add(key);
      if (baselined[h]) newSeries.push({ harness: h, model: x.model, series: x.p.series });
    }
  }
  return { upgrades, newSeries, seen: nowSeen };
}

function createModelCatalog({ dataDir, getModelRouter, getMagpie = () => null, getWatchdog = () => null, notify = null, now = () => Date.now(), log = () => {} }) {
  const file = path.join(dataDir, 'model-catalog.json');
  const state = { machines: {}, seen: [], baselined: {}, pending: [], history: [], ...(readJsonSafe(file) || {}) };
  const persist = () => { try { writeJsonAtomic(file, state, { indent: 1, mode: 0o600, mkdirMode: 0o700 }); } catch {} };
  let timer = null;

  function catalogs() {
    const out = { codex: new Set(), agy: new Set(), opencode: new Set() };
    const t = now();
    for (const [, r] of Object.entries(state.machines || {})) {
      if (!r || t - (r.at || 0) > MACHINE_TTL_MS) continue;
      for (const h of ['codex', 'agy']) for (const m of r.models && r.models[h] || []) out[h].add(m);
    }
    let st = null;
    try { const mp = getMagpie(); st = mp && typeof mp.status === 'function' ? mp.status() : null; } catch {}
    for (const m of (st && !st.error && Array.isArray(st.models) ? st.models : [])) if (m && m.id) out.opencode.add('magpie/' + m.id);
    return Object.fromEntries(Object.entries(out).map(([h, s]) => [h, [...s]]));
  }

  function renameCaps(harness, from, to) {
    const wd = getWatchdog();
    if (!wd || typeof wd.getConfig !== 'function' || typeof wd.updateConfig !== 'function') return 0;
    const caps = wd.getConfig().concurrencyCaps;
    if (!Array.isArray(caps)) return 0;
    let n = 0;
    const next = caps.map((r) => {
      if (r && r.harness === harness && String(r.model || '').toLowerCase() === from.toLowerCase()) { n++; return { ...r, model: to }; }
      return r;
    });
    if (n) wd.updateConfig({ concurrencyCaps: next });
    return n;
  }

  function reconcile() {
    const router = getModelRouter();
    if (!router || typeof router.getPools !== 'function') return { ok: false };
    const cats = catalogs();
    const pools = router.getPools();
    const plan = planUpgrades(pools, cats, { seen: new Set(state.seen), baselined: state.baselined });
    for (const h of HARNESSES) if (cats[h].length && !state.baselined[h]) state.baselined[h] = true;
    state.seen = [...plan.seen];
    const done = [];
    if (plan.upgrades.length) {
      for (const u of plan.upgrades) pools[u.pool][u.index] = { ...pools[u.pool][u.index], model: u.to };
      const saved = router.savePools(pools);
      if (saved && saved.ok) {
        for (const u of plan.upgrades) {
          const caps = renameCaps(u.harness, u.from, u.to);
          done.push({ ...u, caps, at: now() });
        }
        state.history = [...done, ...(state.history || [])].slice(0, HISTORY_MAX);
        log(`模型池自动升级：${done.map((u) => `${u.pool} ${u.harness} ${u.from} → ${u.to}`).join('；')}`);
        if (typeof notify === 'function') {
          try {
            notify({ title: '模型池已自动换上新版本', body: done.map((u) => `${u.pool}：${u.from} → ${u.to}`).join('\n').slice(0, 600),
              tag: 'model-upgrade', url: '/#app=ai' });
          } catch {}
        }
      }
    }
    if (plan.newSeries.length) {
      const fresh = plan.newSeries.filter((s) => !(state.pending || []).some((p) => p.harness === s.harness && p.series === s.series));
      state.pending = [...(state.pending || []), ...fresh.map((s) => ({ ...s, at: now() }))].slice(-50);
      if (fresh.length && typeof notify === 'function') {
        try {
          notify({ title: '发现新系列模型，放哪个模型池？',
            body: `${fresh.map((s) => `${s.harness}：${s.model}`).join('\n')}\n没有自动加入任何池，请确认分组（AI 与额度 › 模型路由）。`.slice(0, 600),
            tag: 'model-new-series', url: '/#app=ai' });
        } catch {}
      }
    }
    persist();
    return { ok: true, upgrades: done, newSeries: plan.newSeries };
  }

  function onAgentCatalog(machine, d) {
    const name = String(machine || '').slice(0, 60);
    if (!name || !d || typeof d.models !== 'object' || !d.models) return;
    const clean = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(x)).slice(0, 200) : []);
    state.machines[name] = { at: now(), models: { codex: clean(d.models.codex), agy: clean(d.models.agy) } };
    persist();
    clearTimeout(timer);
    timer = setTimeout(() => { try { reconcile(); } catch (e) { log('模型池自动升级失败：' + e.message); } }, 5000);
    if (timer.unref) timer.unref();
  }

  function resolvePending(harness, series) {
    const before = (state.pending || []).length;
    state.pending = (state.pending || []).filter((p) => !(p.harness === harness && p.series === series));
    persist();
    return { ok: true, removed: before - state.pending.length };
  }

  return { onAgentCatalog, reconcile, catalogs, view: () => ({ pending: state.pending || [], history: state.history || [], baselined: state.baselined }), resolvePending };
}

module.exports = { createModelCatalog, parseModel, planUpgrades, cmpNums };
