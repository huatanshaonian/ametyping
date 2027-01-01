'use strict';
// Hybrid topic-triggered memory prefetcher for UserPromptSubmit hooks.
// Combines Qwen3-Embedding cosine similarity + BM25-saturated rare-term/synonym lexical salience + Z-score outlier gate,
// excludes L0 rules already statically loaded in the caller's session, collapses near-duplicates,
// and uses a 60s circuit breaker to fall back in <1ms when the embedding server (remote3080) is offline.

const { stripProvenance } = require('../../agent/memory-provenance');
const {
  extractTerms,
  buildLexicalIndex,
  scoreDocLexical,
  passesOfflineLexicalGate,
  preprocessAmeMeshPrompt,
} = require('../../agent/memory-lexical');

const DEFAULT_MIN_SCORE = 0.515;
const DEFAULT_MIN_Z = 2.6;
const DEFAULT_TOP_MARGIN = 0.085;
const DEFAULT_COLLAPSE_COSINE = 0.86;
const DEFAULT_MAX_ITEMS = 3;
const DEFAULT_MAX_BYTES = 4500;
const DEFAULT_EMBED_TIMEOUT_MS = 450;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 60000;

const TRIVIAL_RE = /^(?:可以|好的?|行|嗯|继续|收到|同意|明白|没问题|按你说的做|就这样|ok|okay|yes|yep|go ahead|continue|proceed|lgtm|commit|push)(?:[，,。.！!？?\s]*(?:继续|去做|执行|提交|看看|吧|就行|即可|谢谢)*)$/i;
const GENERIC_CMD_RE = /^(?:跑一下(?:单测|单元测试|测试)(?:看看(?:过没过)?)?|看一?下\s*git\s*(?:status|diff|log)|git\s+(?:status|diff|log)\b[^|;&]*|列一下当前目录[^|;&]*|先提交一下代码)$/i;

function cleanPromptText(raw) {
  let s = String(raw || '');
  const ur = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (ur) s = ur[1];
  return s
    .replace(/<(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTrivialPrompt(cleaned) {
  const s = String(cleaned || '').trim();
  if (s.length < 6) return true;
  if (/^\/[a-z][\w-]*(?:\s|$)/i.test(s) && s.length < 32) return true;
  return TRIVIAL_RE.test(s) || GENERIC_CMD_RE.test(s);
}

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function createMemoryPrefetch({
  memory,
  getEmbed = () => null,
  now = () => Date.now(),
  circuitCooldownMs = DEFAULT_CIRCUIT_COOLDOWN_MS,
}) {
  let cachedSig = '';
  let cachedCorpus = null;
  let circuitOpenUntil = 0;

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

    cachedCorpus = buildLexicalIndex(rows, (m) => stripProvenance(m.body || '').trim());
    cachedSig = sig;
    return cachedCorpus;
  }

  function mentionsOwner(textLow, scope, owner, activeProject = '') {
    const o = String(owner || '').toLowerCase();
    if (!o) return true;
    if (textLow.includes(o)) return true;
    if (scope === 'machine') {
      if (o === 'ubuntu_hpc' && /曙光|雄衡|合肥|哈尔滨|scnet|sugon|colab/.test(textLow)) return true;
      if (o === 'nas' && /群晖|synology|gitea|zotero|vbuntu|hpc_storage/.test(textLow)) return true;
    } else if (scope === 'project' && !activeProject) {
      // Only bridge implicit topic aliases when caller is outside any registered project directory
      if (o === 'latex' && /main\.tex|refs\.bib|xelatex|bibtex|pdftoppm/.test(textLow)) return true;
      if (o === 'rcs-optimization' && /(?:气动|电磁|隐身|rcs).*优化.*(?:动图|动画|dashboard)|压力云图/.test(textLow)) return true;
    }
    return false;
  }

  async function prefetch(args = {}, caller = {}) {
    const t0 = Date.now();
    const pre = preprocessAmeMeshPrompt(args.query || args.prompt || '');
    if (pre.skip) {
      return { skipped: true, reason: pre.reason || 'mesh-envelope', items: [], ms: Date.now() - t0 };
    }
    const cleaned = pre.text;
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
    if (!docs.length) return { skipped: false, semantic: false, circuitOpen: false, activeProject: activeProject || null, items: [], ms: Date.now() - t0 };

    const textLow = cleaned.toLowerCase();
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

      if (m.scope === 'project' && m.owner !== activeProject && !mentionsOwner(textLow, 'project', m.owner, activeProject)) continue;
      if (m.scope === 'machine' && (!machine || m.owner !== machine) && !mentionsOwner(textLow, 'machine', m.owner)) continue;
      eligible.push(d);
    }
    if (!eligible.length) return { skipped: false, semantic: false, circuitOpen: false, activeProject: activeProject || null, items: [], ms: Date.now() - t0 };

    // Query LAN embedding server (remote3080) with 450ms timeout + 60s negative circuit breaker
    const embed = typeof getEmbed === 'function' ? getEmbed() : null;
    const vecScores = new Map();
    let semantic = false;
    const curNow = now();
    const circuitWasOpen = curNow < circuitOpenUntil;
    const embedTimeoutMs = Math.max(60, Math.min(2000, Number(args.embedTimeoutMs) || DEFAULT_EMBED_TIMEOUT_MS));

    if (!circuitWasOpen && embed && embed.search && typeof embed.search.queryMemories === 'function') {
      let timerId = null;
      try {
        const res = await Promise.race([
          embed.search.queryMemories(cleaned, { topK: Math.max(docs.length + 20, 100), kinds: ['memory'] }),
          new Promise((resolve) => {
            timerId = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), embedTimeoutMs);
            if (timerId.unref) timerId.unref();
          }),
        ]);
        if (timerId) clearTimeout(timerId);
        if (res && res.ok && Array.isArray(res.items) && res.items.length > 0) {
          semantic = true;
          circuitOpenUntil = 0;
          for (const h of res.items) vecScores.set(h.key, Number(h.score) || 0);
        } else if (circuitCooldownMs > 0) {
          circuitOpenUntil = now() + circuitCooldownMs;
        }
      } catch {
        if (timerId) clearTimeout(timerId);
        if (circuitCooldownMs > 0) circuitOpenUntil = now() + circuitCooldownMs;
      }
    }

    const qTerms = [...extractTerms(cleaned)].filter((t) => idfOf(t) > 0);
    const scored = [];
    for (const d of eligible) {
      const m = d.m;
      const lex = scoreDocLexical(qTerms, d, idfOf);
      const vecScore = semantic ? (vecScores.get(m.id) || 0) : 0;
      const crossRuleBonus = (m.tier || 'rule') === 'rule' ? 0.025 : 0;
      let finalScore = semantic
        ? (vecScore + lex.lexNorm * 0.16 + crossRuleBonus)
        : lex.lexNorm;
      if (m.suspect === 1) finalScore *= 0.45;

      scored.push({
        doc: d,
        vecScore: Number(vecScore.toFixed(4)),
        lexNorm: Number(lex.lexNorm.toFixed(4)),
        titleMatchCount: lex.titleMatchCount,
        bodyMatchCount: lex.bodyMatchCount,
        synHits: lex.synHits,
        finalScore: Number(finalScore.toFixed(4)),
        z: 0,
      });
    }
    scored.sort((a, b) => b.finalScore - a.finalScore || (b.doc.m.updated || 0) - (a.doc.m.updated || 0));

    let passed = [];
    const top1 = scored[0] ? scored[0].finalScore : 0;
    const bgStart = scored.length >= 40 ? 20 : 10;
    const bgSlice = scored.slice(bgStart, Math.min(scored.length, bgStart + 80));
    const bgMean = bgSlice.length ? bgSlice.reduce((s, x) => s + x.finalScore, 0) / bgSlice.length : 0;
    const bgStd = bgSlice.length
      ? Math.max(0.035, Math.sqrt(bgSlice.reduce((s, x) => s + (x.finalScore - bgMean) ** 2, 0) / bgSlice.length))
      : 0.05;

    if (semantic) {
      const minScore = Number(args.minScore) || DEFAULT_MIN_SCORE;
      const minZ = Number(args.minZ) || DEFAULT_MIN_Z;
      if (scored.length >= 15) {
        for (const x of scored) x.z = Number(((x.finalScore - bgMean) / bgStd).toFixed(2));
        passed = scored.filter((x) => x.finalScore >= minScore && x.z >= minZ && x.finalScore >= top1 - DEFAULT_TOP_MARGIN);
      } else {
        const mid = scored[Math.floor(scored.length / 2)] ? scored[Math.floor(scored.length / 2)].finalScore : 0;
        for (const x of scored) x.z = Number(((x.finalScore - mid) / 0.05).toFixed(2));
        const marginOk = scored.length <= 2 ? true : (top1 - mid >= 0.08);
        passed = marginOk ? scored.filter((x) => x.finalScore >= minScore && x.finalScore >= top1 - DEFAULT_TOP_MARGIN) : [];
      }
    } else {
      for (const x of scored) x.z = Number(((x.finalScore - bgMean) / bgStd).toFixed(2));
      passed = scored.filter((x) => passesOfflineLexicalGate(x, top1, bgMean, bgStd, scored.length));
    }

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
      circuitOpen: now() < circuitOpenUntil,
      activeProject: activeProject || null,
      count: items.length,
      bytes: usedBytes,
      ms: Date.now() - t0,
      items,
    };
  }

  function resetCircuit() {
    circuitOpenUntil = 0;
  }

  return { prefetch, resetCircuit, isCircuitOpen: () => now() < circuitOpenUntil, cleanPromptText, isTrivialPrompt };
}

module.exports = { createMemoryPrefetch, cleanPromptText, isTrivialPrompt };
