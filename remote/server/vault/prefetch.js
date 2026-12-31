'use strict';
// Hybrid topic-triggered memory prefetcher for UserPromptSubmit hooks.
// Combines Qwen3-Embedding cosine similarity + rare-term IDF lexical salience + Z-score outlier gate,
// excludes L0 rules already statically loaded in the caller's session, collapses near-duplicates,
// and degrades gracefully to high-precision rare-term matching when the embedding server is offline.

const { stripProvenance } = require('../../agent/memory-provenance');

const DEFAULT_MIN_SCORE = 0.515;
const DEFAULT_MIN_Z = 2.6;
const DEFAULT_TOP_MARGIN = 0.085;
const DEFAULT_COLLAPSE_COSINE = 0.86;
const DEFAULT_MAX_ITEMS = 3;
const DEFAULT_MAX_BYTES = 4500;
const DEFAULT_EMBED_TIMEOUT_MS = 420;

const TRIVIAL_RE = /^(?:可以|好的?|行|嗯|继续|收到|同意|明白|没问题|按你说的做|就这样|ok|okay|yes|yep|go ahead|continue|proceed|lgtm|commit|push)(?:[，,。.！!？?\s]*(?:继续|去做|执行|提交|看看|吧|就行|即可|谢谢)*)$/i;
const GENERIC_CMD_RE = /^(?:跑一下(?:单测|单元测试|测试)(?:看看(?:过没过)?)?|看一?下\s*git\s*(?:status|diff|log)|git\s+(?:status|diff|log)\b[^|;&]*|列一下当前目录[^|;&]*|先提交一下代码)$/i;
const STOP_ASCII = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'http', 'https', 'true', 'false', 'null', 'json', 'file', 'path', 'code', 'test']);

function cleanPromptText(raw) {
  let s = String(raw || '');
  // Extract inner <USER_REQUEST> body when wrapped by Antigravity CLI
  const ur = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (ur) s = ur[1];
  s = s
    .replace(/<(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

function isTrivialPrompt(cleaned) {
  const s = String(cleaned || '').trim();
  if (s.length < 6) return true;
  if (/^\/[a-z][\w-]*(?:\s|$)/i.test(s) && s.length < 32) return true;
  if (TRIVIAL_RE.test(s) || GENERIC_CMD_RE.test(s)) return true;
  return false;
}

function extractTerms(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const m of s.match(/[a-z0-9_./-]{2,}/g) || []) {
    if (m.length >= 3 && !STOP_ASCII.has(m) && !/^\d+$/.test(m)) out.add(m);
  }
  const cjkRuns = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    const maxL = Math.min(4, run.length);
    for (let len = 2; len <= maxL; len++) {
      for (let i = 0; i + len <= run.length; i++) out.add(run.slice(i, i + len));
    }
  }
  return out;
}

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function createMemoryPrefetch({ memory, getEmbed = () => null }) {
  let cachedSig = '';
  let cachedCorpus = null;

  function resolveActiveProject(rawProject, cwd = '', machine = '') {
    const projects = typeof memory.projects === 'function' ? memory.projects() : [];
    const q = String(rawProject || '').trim().toLowerCase();
    if (q) {
      const hit = projects.find((p) => String(p.id || '').toLowerCase() === q || String(p.mesh || '').toLowerCase() === q || String(p.name || '').toLowerCase() === q);
      if (hit) return hit.id;
    }
    const nc = normPath(cwd);
    if (!nc) return '';
    let best = null;
    for (const p of projects) {
      const dirs = [
        ...(p.path ? [{ machine: p.machine, path: p.path }] : []),
        ...(Array.isArray(p.paths) ? p.paths : []),
        ...(Array.isArray(p.dirs) ? p.dirs : []),
      ];
      for (const d of dirs) {
        if (machine && d && d.machine && d.machine !== machine) continue;
        const dp = normPath(typeof d === 'string' ? d : d && d.path);
        if (dp && (nc === dp || nc.startsWith(dp + '/'))) {
          if (!best || dp.length > best.len) best = { id: p.id, len: dp.length };
        }
      }
    }
    if (best) return best.id;
    // Worktree / unregistered clone directory name fallback against registered project IDs
    for (const p of projects) {
      const pid = String(p.id || '').toLowerCase();
      if (pid && pid.length >= 3 && (nc.endsWith('/' + pid) || nc.includes('/' + pid + '/'))) return p.id;
    }
    return '';
  }

  function getCorpus() {
    const rows = memory.list().filter((m) => m && m.enabled && (m.tier || 'rule') !== 'brief');
    let maxUpd = 0, sumRev = 0;
    for (const r of rows) {
      if ((r.updated || 0) > maxUpd) maxUpd = r.updated || 0;
      sumRev += Number(r.revision) || 0;
    }
    const sig = `${rows.length}:${maxUpd}:${sumRev}`;
    if (cachedCorpus && sig === cachedSig) return cachedCorpus;

    const df = new Map();
    const docs = rows.map((m) => {
      const cleanBody = stripProvenance(m.body || '').trim();
      const titleTerms = extractTerms(m.name);
      const allTerms = extractTerms(m.name + ' ' + cleanBody);
      for (const t of allTerms) df.set(t, (df.get(t) || 0) + 1);
      return {
        m,
        shortId: String(m.id || '').slice(0, 8),
        cleanBody,
        bytes: Buffer.byteLength(cleanBody, 'utf8'),
        titleTerms,
        allTerms,
      };
    });
    const N = Math.max(1, docs.length);
    const maxDf = Math.max(6, Math.floor(N * 0.12));
    const idfOf = (t) => {
      const c = df.get(t) || 0;
      if (!c || (N >= 25 && c > maxDf)) return 0;
      return Math.log(1 + N / c);
    };
    cachedSig = sig;
    cachedCorpus = { docs, N, idfOf };
    return cachedCorpus;
  }

  function mentionsOwner(textLow, scope, owner) {
    const o = String(owner || '').toLowerCase();
    if (!o) return true;
    if (textLow.includes(o)) return true;
    if (scope === 'machine') {
      if (o === 'ubuntu_hpc' && /曙光|雄衡|合肥|哈尔滨|scnet|sugon|colab/.test(textLow)) return true;
      if (o === 'nas' && /群晖|synology|gitea|zotero|vbuntu|hpc_storage/.test(textLow)) return true;
    }
    return false;
  }

  async function prefetch(args = {}, caller = {}) {
    const t0 = Date.now();
    const cleaned = cleanPromptText(args.query || args.prompt || '');
    if (isTrivialPrompt(cleaned)) {
      return { skipped: true, reason: 'trivial', items: [], ms: Date.now() - t0 };
    }

    const machine = String(args.machine || caller.machine || '').trim();
    const cwd = String(args.cwd || caller.cwd || '').trim();
    const activeProject = resolveActiveProject(args.project || caller.projectId || '', cwd, machine);
    const excludeRaw = Array.isArray(args.excludeIds) ? args.excludeIds : [];
    const excludeSet = new Set(excludeRaw.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
    const isExcluded = (m) => excludeSet.has(String(m.id || '').toLowerCase()) || excludeSet.has(String(m.id || '').slice(0, 8).toLowerCase());

    const { docs, idfOf } = getCorpus();
    if (!docs.length) return { skipped: false, semantic: false, activeProject: activeProject || null, items: [], ms: Date.now() - t0 };

    const textLow = cleaned.toLowerCase();
    // Filter candidates:
    // 1) Never re-inject L0 `rule` entries ALREADY statically loaded in this session (global, own machine, active project);
    // 2) Isolate unrelated project/machine memories unless explicitly mentioned in the user's prompt.
    const eligible = [];
    for (const d of docs) {
      const m = d.m;
      if (isExcluded(m)) continue;
      const tier = m.tier || 'rule';
      const isStaticLoadedRule = tier === 'rule' && (
        m.scope === 'global' ||
        (machine && m.scope === 'machine' && m.owner === machine) ||
        (activeProject && m.scope === 'project' && m.owner === activeProject)
      );
      if (isStaticLoadedRule) continue;

      if (m.scope === 'project' && m.owner !== activeProject && !mentionsOwner(textLow, 'project', m.owner)) continue;
      if (m.scope === 'machine' && (!machine || m.owner !== machine) && !mentionsOwner(textLow, 'machine', m.owner)) continue;
      eligible.push(d);
    }
    if (!eligible.length) return { skipped: false, semantic: false, activeProject: activeProject || null, items: [], ms: Date.now() - t0 };

    // Query vector scores with hard internal timeout so an offline/slow embedding service degrades cleanly
    const embed = typeof getEmbed === 'function' ? getEmbed() : null;
    const vecScores = new Map();
    let semantic = false;
    const embedTimeoutMs = Math.max(80, Math.min(2000, Number(args.embedTimeoutMs) || DEFAULT_EMBED_TIMEOUT_MS));
    if (embed && embed.search && typeof embed.search.queryMemories === 'function') {
      try {
        const res = await Promise.race([
          embed.search.queryMemories(cleaned, { topK: Math.max(docs.length + 20, 100), kinds: ['memory'] }),
          new Promise((resolve) => setTimeout(() => resolve({ ok: false, reason: 'timeout' }), embedTimeoutMs)),
        ]);
        if (res && res.ok && Array.isArray(res.items) && res.items.length > 0) {
          semantic = true;
          for (const h of res.items) vecScores.set(h.key, Number(h.score) || 0);
        }
      } catch {}
    }

    const qTerms = [...extractTerms(cleaned)].filter((t) => idfOf(t) > 0);
    const maxPossibleIdf = qTerms.reduce((s, t) => s + idfOf(t), 0) || 1;

    const scored = [];
    for (const d of eligible) {
      const m = d.m;
      let titleHitIdf = 0, bodyHitIdf = 0;
      for (const t of qTerms) {
        const w = idfOf(t);
        if (d.titleTerms.has(t)) titleHitIdf += w;
        else if (d.allTerms.has(t)) bodyHitIdf += w;
      }
      const lexNorm = Math.min(1, (titleHitIdf * 1.3 + bodyHitIdf * 0.5) / Math.max(5.5, maxPossibleIdf));
      const vecScore = semantic ? (vecScores.get(m.id) || 0) : 0;
      const crossRuleBonus = (m.tier || 'rule') === 'rule' ? 0.025 : 0;
      let finalScore = semantic
        ? (vecScore + lexNorm * 0.14 + crossRuleBonus)
        : lexNorm;
      if (m.suspect === 1) finalScore *= 0.45;

      scored.push({
        doc: d,
        vecScore: Number(vecScore.toFixed(4)),
        lexNorm: Number(lexNorm.toFixed(4)),
        titleHitIdf: Number(titleHitIdf.toFixed(3)),
        finalScore: Number(finalScore.toFixed(4)),
        z: 0,
      });
    }
    scored.sort((a, b) => b.finalScore - a.finalScore || (b.doc.m.updated || 0) - (a.doc.m.updated || 0));

    let passed = [];
    if (semantic) {
      const minScore = Number(args.minScore) || DEFAULT_MIN_SCORE;
      const minZ = Number(args.minZ) || DEFAULT_MIN_Z;
      const top1 = scored[0] ? scored[0].finalScore : 0;
      if (scored.length >= 15) {
        const bg = scored.slice(10, Math.min(scored.length, 80));
        const mean = bg.reduce((s, x) => s + x.finalScore, 0) / bg.length;
        const std = Math.max(0.035, Math.sqrt(bg.reduce((s, x) => s + (x.finalScore - mean) ** 2, 0) / bg.length));
        for (const x of scored) x.z = Number(((x.finalScore - mean) / std).toFixed(2));
        passed = scored.filter((x) => x.finalScore >= minScore && x.z >= minZ && x.finalScore >= top1 - DEFAULT_TOP_MARGIN);
      } else {
        // Small test or newly seeded vault: compare against lower-half median
        const mid = scored[Math.floor(scored.length / 2)] ? scored[Math.floor(scored.length / 2)].finalScore : 0;
        for (const x of scored) x.z = Number(((x.finalScore - mid) / 0.05).toFixed(2));
        const marginOk = scored.length <= 2 ? true : (top1 - mid >= 0.08);
        passed = marginOk ? scored.filter((x) => x.finalScore >= minScore && x.finalScore >= top1 - DEFAULT_TOP_MARGIN) : [];
      }
    } else {
      // Offline lexical-only fallback: high-precision rare-term match only
      const top1 = scored[0] ? scored[0].finalScore : 0;
      passed = scored.filter((x) => (x.lexNorm >= 0.52 || x.titleHitIdf >= 4.0) && x.finalScore >= top1 - 0.15);
    }

    // Collapse near-duplicates & enforce item count + byte budget
    const maxItems = Math.max(1, Math.min(6, Number(args.maxItems) || DEFAULT_MAX_ITEMS));
    const maxBytes = Math.max(500, Math.min(12000, Number(args.maxBytes) || DEFAULT_MAX_BYTES));
    let collapsed = passed;
    if (semantic && embed && typeof embed.similarMemoryPairs === 'function' && passed.length > 1) {
      try {
        const pairs = embed.similarMemoryPairs(
          passed.map((x) => ({ label: x.doc.m.id, kind: 'memory', key: x.doc.m.id })),
          { threshold: DEFAULT_COLLAPSE_COSINE }
        );
        const pos = new Map(passed.map((x, i) => [x.doc.m.id, i]));
        const parent = passed.map((_, i) => i);
        const find = (i) => { while (parent[i] !== i) i = parent[i]; return i; };
        for (const p of pairs) {
          const a = find(pos.get(p.left)), b = find(pos.get(p.right));
          if (a !== b) { if (a < b) parent[b] = a; else parent[a] = b; }
        }
        collapsed = passed.filter((_, i) => find(i) === i);
      } catch {}
    }

    const items = [];
    let usedBytes = 0;
    for (const c of collapsed) {
      if (items.length >= maxItems) break;
      const m = c.doc.m;
      let body = c.doc.cleanBody;
      if (items.length > 0 && usedBytes + c.doc.bytes > maxBytes) continue;
      if (Buffer.byteLength(body, 'utf8') > maxBytes) {
        body = Buffer.from(body, 'utf8').subarray(0, maxBytes - 40).toString('utf8').replace(/\uFFFD+$/, '') + '…';
      }
      usedBytes += Buffer.byteLength(body, 'utf8');
      items.push({
        id: m.id,
        shortId: c.doc.shortId,
        scope: m.scope,
        owner: m.owner || '',
        tier: m.tier || 'rule',
        name: m.name,
        body,
        score: c.finalScore,
        vecScore: c.vecScore,
        z: c.z,
        suspect: m.suspect || 0,
        ...(m.suspect === 1 ? { warning: '⚠️ 疑似过时/有误：' + (m.suspect_reason || '待核实') } : {}),
      });
    }

    return {
      skipped: false,
      semantic,
      activeProject: activeProject || null,
      count: items.length,
      bytes: usedBytes,
      ms: Date.now() - t0,
      items,
    };
  }

  return { prefetch, cleanPromptText, isTrivialPrompt };
}

module.exports = { createMemoryPrefetch, cleanPromptText, isTrivialPrompt };
