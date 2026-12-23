// AmeMesh model pools follow new releases. The agents report the models each harness offers (Codex models_cache.json,
// `agy models`); OpenCode's `magpie/<id>` models come from the NAS's Magpie catalog. Claude Code is not tracked: the pools
// use its `opus` / `sonnet` aliases, which already mean the newest model.
// - A newer version of a series a pool already uses (gpt-6.2-astra -> gpt-6.3-astra, claude-opus-5-5-high ->
//   claude-opus-5-6-high, magpie/devin/claude-fable-5-2 -> …-5-3) replaces it automatically; caps rules follow it.
// - A series never seen before (e.g. a new gpt-…-nova, or an unversioned gemini-helium-*) is not put anywhere: routing
//   entries (orchestrator / architect / planner …) are skipped; for real models a cheap Magpie model suggests a pool,
//   then the user is asked once and answers in the pools panel (op 'catalog-resolve').
// The first catalog seen for a harness is a baseline: what exists then is "known", so only later arrivals are asked.
// Unversioned ids got their own baseline (looseBaselined) when they started being tracked, so old ones are not asked.
// - A pool entry its harness no longer offers (missing from every report for RETIRE_GRACE_MS -- one bad report or an
//   offline Magpie never counts: an empty catalog changes nothing) gives way to the newest offered version of its line,
//   else is taken out; a pool it would leave empty keeps it and the user is told. The same rule (followLive) keeps
//   the client configuration every computer gets in step (server/fleet: the live-catalog hook).
'use strict';
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('./lib/json-store');

const EFFORT = /-(low|medium|high|xhigh|max)$/i;
const HARNESSES = ['codex', 'agy', 'opencode'];
const MACHINE_TTL_MS = 14 * 86400e3;
const HISTORY_MAX = 50;
const RETIRE_GRACE_MS = 6 * 3600e3;
const IMAGE = /(^|[-/])image([-/.]|$)/i;
// Entries that hand the request to other models rather than being one: never classified into a pool.
const NON_MODEL = /orchestrator|architect|planner|router|routing|(^|[-/\s])(agent|agents|auto|group)([-/\s]|$)/i;
const CLASSIFY_MODEL = 'group/opus-main'; // Kiro Opus: plenty of quota for background chores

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

// Series key for "have we seen this line before": versioned ids use parseModel; unversioned ids (gemini-helium-medium)
// fall back to the id without its effort suffix. Routing aliases (group/, auto/) stay null.
function seriesOf(raw) {
  const p = parseModel(raw);
  if (p) return p.series;
  const id = String(raw || '').trim();
  if (!id || /(^|\/)(group|auto)\//i.test(id)) return null;
  return id.toLowerCase().replace(EFFORT, '');
}

// x (an id offered, parsed q) as a candidate for p: the same line and effort; or, when the catalog lists the model
// without efforts (Codex: gpt-6.3-astra) and p names one (gpt-6.3-astra-high), that model at p's effort
function asCandidate(x, q, p) {
  if (!q || !p) return null;
  if (q.sig === p.sig) return x;
  return p.effort && !q.effort && q.series === p.series ? `${x}-${p.effort}` : null;
}

function cmpNums(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

// Pure planning step: upgrades to apply and series nobody has seen yet.
function planUpgrades(pools, catalogs, { seen = new Set(), baselined = {}, looseBaselined = {} } = {}) {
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
        const id = asCandidate(x.model, x.p, p);
        if (id && cmpNums(x.p.nums, p.nums) > 0 && (!best || cmpNums(x.p.nums, best.p.nums) > 0)) best = { model: id, p: x.p };
      }
      if (!best) continue;
      const dup = list.some((o) => o && String(o.harness || '').toLowerCase() === h && String(o.model || '').toLowerCase() === best.model.toLowerCase());
      if (!dup) upgrades.push({ pool, index: i, harness: h, from: c.model, to: best.model });
    }
  }
  const known = new Set(seen);
  for (const list of Object.values(pools || {})) {
    for (const c of list || []) {
      const s = seriesOf(c && c.model);
      if (s) known.add(`${String(c.harness || '').toLowerCase()}|${s}`);
    }
  }
  const newSeries = [];
  const nowSeen = new Set(known);
  for (const h of HARNESSES) {
    const ids = catalogs[h] || [];
    for (const m of ids) {
      const series = seriesOf(m);
      if (!series) continue;
      const key = `${h}|${series}`;
      if (nowSeen.has(key)) continue;
      nowSeen.add(key);
      if (parseModel(m) ? baselined[h] : looseBaselined[h]) {
        newSeries.push({ harness: h, model: m, series, variants: ids.filter((x) => seriesOf(x) === series).slice(0, 12) });
      }
    }
  }
  return { upgrades, newSeries, seen: nowSeen };
}

// A model id against the ids really offered now: 'ok' (offered, nothing newer of its line), 'upgrade' (a newer version
// of the same line and effort is offered), 'replace' (not offered; the newest offered version of its line, older or
// newer, takes its place) or 'gone' (nothing of its line is offered).
function followLive(id, live) {
  const want = String(id || '').trim(), set = [...(live || [])].map(String);
  const p = parseModel(want);
  let exact = set.find((x) => x.toLowerCase() === want.toLowerCase());
  let best = null;
  if (p) for (const x of set) {
    const q = parseModel(x), id = asCandidate(x, q, p);
    if (!id) continue;
    if (!exact && id.toLowerCase() === want.toLowerCase()) exact = id;
    if (!best || cmpNums(q.nums, best.q.nums) > 0) best = { x: id, q };
  }
  if (exact) return best && cmpNums(best.q.nums, p.nums) > 0 ? { status: 'upgrade', to: best.x } : { status: 'ok', to: exact };
  return best ? { status: 'replace', to: best.x } : { status: 'gone', to: null };
}

// missing: { key: first time seen missing } (mutated): true once key has been missing for the whole grace period
function missingLongEnough(missing, key, isMissing, t, grace = RETIRE_GRACE_MS) {
  if (!isMissing) { delete missing[key]; return false; }
  if (!missing[key]) missing[key] = t;
  return t - missing[key] >= grace;
}

// Pool entries their harness stopped offering: [{ pool, index, harness, from, to|null }]. Only harnesses with a
// non-empty catalog are judged; missing (mutated) keeps only the keys still missing.
function planRetirements(pools, catalogs, missing, t, grace = RETIRE_GRACE_MS) {
  const retire = [], still = new Set();
  for (const [pool, list] of Object.entries(pools || {})) {
    (list || []).forEach((c, index) => {
      const h = String(c && c.harness || '').toLowerCase();
      // (image models are not in the chat-model catalogs -- Codex's models_cache has no gpt-image: never judged)
      if (!HARNESSES.includes(h) || !(catalogs[h] || []).length || !c.model || IMAGE.test(c.model)) return;
      const r = followLive(c.model, catalogs[h]);
      const key = `${h}|${c.model}`;
      const gone = r.status === 'replace' || r.status === 'gone';
      if (gone) still.add(key);
      if (missingLongEnough(missing, key, gone, t, grace)) retire.push({ pool, index, harness: h, from: c.model, to: r.to });
    });
  }
  for (const k of Object.keys(missing)) if (!still.has(k)) delete missing[k];
  return retire;
}

function createModelCatalog({ dataDir, getModelRouter, getMagpie = () => null, getWatchdog = () => null, notify = null, classify = null, now = () => Date.now(), log = () => {} }) {
  const file = path.join(dataDir, 'model-catalog.json');
  const state = { machines: {}, seen: [], baselined: {}, looseBaselined: {}, pending: [], ignored: [], history: [], missing: {}, ...(readJsonSafe(file) || {}) };
  let liveHook = null; // (catalogs, labels) after each reconcile: the client configuration follows the same catalog
  let labels = {}; // 'opencode|magpie/<id>' -> Magpie display name, refreshed by catalogs()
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
    const nextLabels = {};
    for (const m of (st && !st.error && Array.isArray(st.models) ? st.models : [])) {
      if (!m || !m.id) continue;
      out.opencode.add('magpie/' + m.id);
      if (m.name && m.name !== m.id) nextLabels['opencode|magpie/' + m.id] = String(m.name).slice(0, 120);
    }
    labels = nextLabels;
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
    state.looseBaselined = state.looseBaselined || {};
    const plan = planUpgrades(pools, cats, { seen: new Set(state.seen), baselined: state.baselined, looseBaselined: state.looseBaselined });
    for (const h of HARNESSES) {
      if (cats[h].length && !state.baselined[h]) state.baselined[h] = true;
      if (cats[h].length && !state.looseBaselined[h]) state.looseBaselined[h] = true;
    }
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
              tag: 'model-upgrade', url: '/#ai?tab=models&sec=pools' });
          } catch {}
        }
      }
    }
    const retired = retire(pools, cats);
    if (typeof liveHook === 'function') { try { liveHook(cats, { ...labels }); } catch (e) { log('客户端配置跟随模型目录失败：' + e.message); } }
    if (plan.newSeries.length) {
      const fresh = plan.newSeries.filter((s) => !(state.pending || []).some((p) => p.harness === s.harness && p.series === s.series))
        .map((s) => ({ ...s, label: labels[`${s.harness}|${s.model}`] || '' }));
      const nonModel = fresh.filter((s) => NON_MODEL.test(s.model) || NON_MODEL.test(s.label));
      if (nonModel.length) ignore(nonModel, '路由组 / 编排入口，不是具体模型');
      const models = fresh.filter((s) => !nonModel.includes(s));
      if (models.length) {
        let job = null;
        try { job = typeof classify === 'function' ? classify(models.map(({ harness, series, model, variants, label }) => ({ harness, series, model, variants, label })), pools) : null; }
        catch (e) { log('新模型自动归类失败：' + e.message); }
        const status = job && typeof job.then === 'function' ? 'classifying' : 'ready';
        state.pending = [...(state.pending || []), ...models.map((s) => ({ ...s, status, at: now() }))].slice(-50);
        if (status === 'classifying') {
          job.then((v) => applyVerdicts(models, v, pools), (e) => { log('新模型自动归类失败：' + e.message); applyVerdicts(models, [], pools); });
        } else ask(models);
      }
    }
    persist();
    return { ok: true, upgrades: done, retired, newSeries: plan.newSeries };
  }

  // entries no harness offers any more: their line's newest offered version, else out (never the last of a pool)
  function retire(pools, cats) {
    state.missing = state.missing || {};
    const plan = planRetirements(pools, cats, state.missing, now());
    if (!plan.length) return [];
    const done = [], kept = [];
    const byPool = {};
    for (const r of plan) (byPool[r.pool] = byPool[r.pool] || []).push(r);
    for (const [pool, list] of Object.entries(byPool)) {
      const drop = new Set();
      for (const r of list) {
        const dup = r.to && pools[pool].some((o, i) => i !== r.index && o && String(o.harness || '').toLowerCase() === r.harness && String(o.model || '').toLowerCase() === r.to.toLowerCase());
        if (r.to && !dup) { pools[pool][r.index] = { ...pools[pool][r.index], model: r.to }; done.push({ ...r, kind: 'retired', at: now() }); }
        else drop.add(r.index);
      }
      const left = pools[pool].filter((_, i) => !drop.has(i));
      if (!left.length) { for (const i of drop) kept.push({ pool, model: pools[pool][i].model, harness: pools[pool][i].harness }); continue; }
      for (const i of drop) done.push({ pool, index: i, harness: pools[pool][i].harness, from: pools[pool][i].model, to: null, kind: 'retired', at: now() });
      pools[pool] = left;
    }
    if (done.length) {
      const saved = getModelRouter().savePools(pools);
      if (!saved || !saved.ok) { log('模型池去掉下线模型失败：' + ((saved && saved.msg) || '')); return []; }
      for (const u of done) if (u.to) renameCaps(u.harness, u.from, u.to);
      state.history = [...done, ...(state.history || [])].slice(0, HISTORY_MAX);
      log(`模型池去掉已下线模型：${done.map((u) => `${u.pool} ${u.harness} ${u.from} → ${u.to || '移出'}`).join('；')}`);
    }
    // a kept last entry is told once (until it comes back or is replaced)
    state.keptTold = Object.fromEntries(Object.entries(state.keptTold || {}).filter(([k]) => state.missing[k.slice(k.indexOf('|') + 1)]));
    const told = kept.filter((k) => !state.keptTold[`${k.pool}|${k.harness}|${k.model}`]);
    for (const k of told) state.keptTold[`${k.pool}|${k.harness}|${k.model}`] = now();
    kept.splice(0, kept.length, ...told);
    if ((done.length || kept.length) && typeof notify === 'function') {
      const lines = [...done.map((u) => `${u.pool}：${u.from} 已下线 → ${u.to || '移出池'}`),
        ...kept.map((k) => `${k.pool}：${k.harness}:${k.model} 已下线，但它是这个池最后一个模型，先留着，请到 AI 与额度 › 模型路由 补一个`)];
      try { notify({ title: '模型池跟随实际可用模型做了调整', body: lines.join('\n').slice(0, 600), tag: 'model-retired', url: '/#ai?tab=models&sec=pools' }); } catch {}
    }
    return done;
  }

  function ignore(list, reason) {
    state.ignored = [...list.map((s) => ({ harness: s.harness, model: s.model, series: s.series, reason: String(reason || '').slice(0, 200), at: now() })),
      ...(state.ignored || [])].slice(0, HISTORY_MAX);
  }

  function ask(list) {
    if (!list.length || typeof notify !== 'function') return;
    const line = (s) => `${s.harness}：${s.model}${s.suggest ? ` → 建议放进 ${s.suggest.pool}（${s.suggest.model}）` : ''}`;
    try {
      notify({ title: '发现新模型，放哪个模型池？',
        body: `${list.map(line).join('\n')}\n没有自动加入任何池，请在 AI 与额度 › 模型路由 里确认或忽略。`.slice(0, 600),
        tag: 'model-new-series', url: '/#ai?tab=models&sec=pools' });
    } catch {}
  }

  // verdicts: [{ harness, series, kind: 'model'|'router'|'tool', pool, model, reason }] from classify()
  function applyVerdicts(list, verdicts, pools) {
    const asked = [];
    for (const s of list) {
      const i = (state.pending || []).findIndex((p) => p.harness === s.harness && p.series === s.series);
      if (i < 0) continue; // answered meanwhile
      const v = (Array.isArray(verdicts) ? verdicts : []).find((x) => x && x.harness === s.harness && x.series === s.series);
      if (v && v.kind && v.kind !== 'model') {
        state.pending.splice(i, 1);
        ignore([s], v.reason || '不是具体的对话模型');
        continue;
      }
      const entry = { ...state.pending[i], status: 'ready' };
      if (v && pools && Array.isArray(pools[v.pool])) {
        const variants = s.variants && s.variants.length ? s.variants : [s.model];
        entry.suggest = { pool: v.pool, model: variants.includes(v.model) ? v.model : s.model, reason: String(v.reason || '').slice(0, 200) };
      }
      state.pending[i] = entry;
      asked.push(entry);
    }
    persist();
    ask(asked);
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

  // The user's answer from the pools panel: pool given -> append that variant at the end of the pool; no pool -> dismiss.
  function resolvePending(harness, series, { pool = '', model = '' } = {}) {
    const entry = (state.pending || []).find((p) => p.harness === harness && p.series === series);
    let added = null;
    if (pool) {
      if (!entry) return { ok: false, msg: '这个新模型已经处理过了' };
      const router = getModelRouter();
      const pools = router && typeof router.getPools === 'function' ? router.getPools() : null;
      if (!pools || !Array.isArray(pools[pool])) return { ok: false, msg: '没有这个模型池：' + pool };
      const variants = entry.variants && entry.variants.length ? entry.variants : [entry.model];
      const m = variants.includes(model) ? model : ((entry.suggest && entry.suggest.model) || entry.model);
      if (!pools[pool].some((c) => c && String(c.harness || '').toLowerCase() === harness && String(c.model || '').toLowerCase() === m.toLowerCase())) {
        pools[pool].push({ harness, model: m, quirks: '' });
        const saved = router.savePools(pools);
        if (!saved || !saved.ok) return { ok: false, msg: (saved && saved.msg) || '保存模型池失败' };
      }
      added = { pool, harness, model: m };
    }
    const before = (state.pending || []).length;
    state.pending = (state.pending || []).filter((p) => !(p.harness === harness && p.series === series));
    persist();
    return { ok: true, removed: before - state.pending.length, added };
  }

  return { onAgentCatalog, reconcile, catalogs, resolvePending, setLiveHook: (fn) => { liveHook = fn; },
    view: () => ({ pending: state.pending || [], ignored: state.ignored || [], history: state.history || [], baselined: state.baselined }) };
}

const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: { items: { type: 'array', items: { type: 'object', required: ['harness', 'series', 'kind', 'pool', 'model', 'reason'], properties: {
    harness: { type: 'string' }, series: { type: 'string' }, kind: { type: 'string', enum: ['model', 'router', 'tool'] },
    pool: { type: 'string' }, model: { type: 'string' }, reason: { type: 'string' } } } } },
  required: ['items'],
};

// One Magpie call suggests a pool for each new series. run: (opts) => Promise<object> (magpie.run).
async function classifyNewModels(items, pools, run, model = CLASSIFY_MODEL) {
  const poolLines = Object.entries(pools || {}).map(([k, list]) => `- ${k}: ${(list || []).map((c) => `${c.harness}:${c.model}`).join(', ')}`);
  const prompt = [
    '你在给 AmeMesh 的模型能力池归类新出现的模型 ID。每一项给出 harness、系列名、全部变体 ID（-low/-medium/-high/-xhigh 后缀是推理档位）和可能的显示名。',
    'kind：model = 可以直接调用的具体对话/编码大模型；router = 路由组、编排器（orchestrator）、架构师 / 规划器（architect / planner）、自动选择等把请求转给其他模型的入口；tool = 转写、嵌入、computer-use 等非通用对话模型。图像生成模型算 model，放 image-gen。',
    'pool 只对 kind=model 有意义，取值：fast-coder（日常编码与调度，快、额度足）、flagship（旗舰综合）、heavy-reasoner（最强推理 / 难题）、image-gen（生成图片）；判断不了填 none。',
    'model 从该项的变体里选一个最适合该池的 ID（fast-coder 与 flagship 优先 -medium，heavy-reasoner 优先 -high；没有档位就原样填）。',
    '同家族的兄弟型号现在放在哪个池是重要依据。你不认识的新模型，按命名和同家族型号推断，并在 reason 里说明是推断。reason 用中文一句话。',
    '当前各池成员：', ...poolLines,
    '待归类：', JSON.stringify(items),
  ].join('\n');
  const out = await run({ model, prompt, schema: CLASSIFY_SCHEMA, timeoutMs: 120000 });
  return Array.isArray(out && out.items) ? out.items : [];
}

module.exports = { createModelCatalog, parseModel, seriesOf, planUpgrades, planRetirements, followLive, missingLongEnough, cmpNums, classifyNewModels, NON_MODEL, RETIRE_GRACE_MS };
