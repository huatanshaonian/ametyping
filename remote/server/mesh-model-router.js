// AmeMesh Model Pool Router: configurable capability pools, Magpie live quota evaluation,
// and passive cooldown circuit breaker with deterministic fallback selection.
'use strict';
const fs = require('fs');
const path = require('path');
const { readJsonSafe, writeJsonAtomic } = require('./lib/json-store');

const DEFAULT_POOLS = {
  'fast-coder': [
    { harness: 'agy', model: 'gemini-4-hydrogen-medium', magpieProvider: 'antigravity', quirks: '' },
    { harness: 'codex', model: 'gpt-6.1-terra', magpieProvider: 'openai', quirks: '' },
    { harness: 'agy', model: 'claude-sonnet-5-5-medium', magpieProvider: 'antigravity', quirks: '' },
    { harness: 'claude', model: 'sonnet', magpieProvider: 'claude', quirks: '' },
    { harness: 'opencode', model: 'magpie/group/opus-main', magpieProvider: 'kiro', quirks: '' },
  ],
  flagship: [
    { harness: 'agy', model: 'gemini-4-neon-medium', magpieProvider: 'antigravity', quirks: '' },
    { harness: 'codex', model: 'gpt-6.2-sol', magpieProvider: 'openai', quirks: '' },
    { harness: 'agy', model: 'claude-opus-5-5-medium', magpieProvider: 'antigravity', quirks: '' },
    { harness: 'claude', model: 'opus', magpieProvider: 'claude', quirks: '' },
    { harness: 'opencode', model: 'magpie/devin/gpt-6-astra', magpieProvider: 'devin', quirks: '' },
  ],
  'heavy-reasoner': [
    { harness: 'agy', model: 'gemini-4-carbon-high', magpieProvider: 'antigravity', quirks: '' },
    { harness: 'opencode', model: 'magpie/devin/claude-fable-5-2', magpieProvider: 'devin', quirks: '' },
    { harness: 'codex', model: 'gpt-6.2-astra', magpieProvider: 'openai', quirks: '' },
    { harness: 'agy', model: 'claude-opus-5-5-high', magpieProvider: 'antigravity', quirks: '' },
    { harness: 'claude', model: 'opus', magpieProvider: 'claude', quirks: '' },
  ],
  'image-gen': [
    { harness: 'codex', model: 'gpt-image', quirks: '' },
  ],
};

function clonePools(pools) {
  const out = {};
  for (const [k, list] of Object.entries(pools || {})) {
    if (!Array.isArray(list)) continue;
    out[k] = list.map((c) => ({ ...c }));
  }
  return out;
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const harness = String(raw.harness || '').trim();
  if (!harness) return null;
  const entry = {
    harness: harness.slice(0, 40),
    model: String(raw.model || '').trim().slice(0, 120),
    quirks: String(raw.quirks || '').trim().slice(0, 500),
  };
  if (typeof raw.magpieProvider === 'string' && raw.magpieProvider.trim()) {
    entry.magpieProvider = raw.magpieProvider.trim().slice(0, 60);
  }
  return entry;
}

function normalizePools(rawPools) {
  if (!rawPools || typeof rawPools !== 'object' || Array.isArray(rawPools)) return null;
  const out = {};
  for (const [rawName, list] of Object.entries(rawPools)) {
    const name = String(rawName || '').trim().slice(0, 60);
    if (!name || !Array.isArray(list)) continue;
    out[name] = list.map(normalizeCandidate).filter(Boolean).slice(0, 30);
  }
  return out;
}

function candidateKey(harness, model = '') {
  return `${String(harness || '').trim()}|${String(model || '').trim()}`;
}

// Concurrency caps (mesh-config.json `concurrencyCaps`), one rule per harness or harness+model:
//   { harness, model: '' (= every model of the harness), projectMax, globalSoft }
//   projectMax: hard cap on unfinished nodes of one project (0 = no cap) -- candidates over it are skipped
//   globalSoft: soft cap on running nodes across all projects (0 = no cap) -- under it the candidate keeps its
//               configured order (no load spreading); over it, it falls behind the others but stays usable
const CAP_LIMIT = 100;
const DEFAULT_CONCURRENCY_CAPS = [
  { harness: 'claude', model: '', projectMax: 2, globalSoft: 0 },
  { harness: 'agy', model: '', projectMax: 0, globalSoft: 10 },
];

function capInt(v) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(CAP_LIMIT, n) : 0;
}

function normalizeConcurrencyCaps(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  const seen = new Set();
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const harness = String(r.harness || '').trim().toLowerCase().slice(0, 40);
    if (!harness) continue;
    const model = String(r.model || '').trim().slice(0, 120);
    const key = `${harness}|${model.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ harness, model, projectMax: capInt(r.projectMax), globalSoft: capInt(r.globalSoft) });
    if (out.length >= 50) break;
  }
  return out;
}

// Rules in effect for a mesh config: `concurrencyCaps` when set; otherwise the defaults, with the older
// `maxClaudePerProject` setting (0 = no cap) carried into the claude rule.
function resolveConcurrencyCaps(cfg = {}) {
  const explicit = normalizeConcurrencyCaps(cfg && cfg.concurrencyCaps);
  if (explicit) return explicit;
  const caps = DEFAULT_CONCURRENCY_CAPS.map((c) => ({ ...c }));
  if (cfg && cfg.maxClaudePerProject !== undefined) caps[0].projectMax = capInt(cfg.maxClaudePerProject);
  return caps;
}

function capsFor(caps, harness, model = '') {
  const h = String(harness || '').trim().toLowerCase();
  const m = String(model || '').trim().toLowerCase();
  return (Array.isArray(caps) ? caps : []).filter((r) => r.harness === h && (!r.model || r.model.toLowerCase() === m));
}

// counts: { byHarness: { claude: 2 }, byCandidate: { 'claude|opus': 1 } } (keys compared case-insensitively)
function capCount(rule, counts) {
  const src = rule.model ? (counts && counts.byCandidate) : (counts && counts.byHarness);
  if (!src || typeof src !== 'object') return 0;
  const want = rule.model ? `${rule.harness}|${rule.model.toLowerCase()}` : rule.harness;
  let n = 0;
  for (const [k, v] of Object.entries(src)) if (String(k).toLowerCase() === want) n += Number(v) || 0;
  return n;
}

// First hard (per-project) rule the candidate would exceed, or null.
function projectCapHit(caps, harness, model, projectCounts) {
  for (const r of capsFor(caps, harness, model)) {
    if (r.projectMax > 0 && capCount(r, projectCounts) >= r.projectMax) return { rule: r, count: capCount(r, projectCounts) };
  }
  return null;
}

function capLabel(rule) {
  return rule.model ? `${rule.harness}:${rule.model}` : rule.harness;
}

function createModelRouter({
  dataDir,
  getMagpie = () => null,
  getLocalQuotas = () => [],
  getExpiringHarnesses = () => ['codex'],
  onResetCardNeeded = null,
  now = () => Date.now(),
}) {
  const poolsFile = path.join(dataDir, 'mesh-pools.json');
  const boostsFile = path.join(dataDir, 'mesh-boosts.json');
  const cooldowns = new Map(); // "harness|model" -> { status: 'cooldown', harness, model, reason, resetAt, updatedAt }
  const resetCardNotifiedAt = new Map(); // harness -> last notification timestamp

  function parseTimestamp(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
    if (typeof v === 'string' && v.trim()) {
      const s = v.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + 'T23:59:59+08:00');
      const p = Date.parse(s);
      if (Number.isFinite(p)) return p;
    }
    return 0;
  }

  function loadBoostState() {
    const raw = readJsonSafe(boostsFile);
    const boosts = Array.isArray(raw && raw.boosts) ? raw.boosts : [];
    const resetCards = Array.isArray(raw && raw.resetCards) ? raw.resetCards : [];
    return { boosts, resetCards };
  }

  function saveBoostState(state) {
    const clean = {
      boosts: (Array.isArray(state && state.boosts) ? state.boosts : []).slice(0, 50),
      resetCards: (Array.isArray(state && state.resetCards) ? state.resetCards : []).slice(0, 50),
    };
    writeJsonAtomic(boostsFile, clean, { indent: 2, trailingNewline: true, mode: 0o600, mkdirMode: 0o700 });
    return clean;
  }

  function getActiveBoostFor(harness, poolName, curTime = now()) {
    const h = String(harness || '').trim().toLowerCase();
    if (!h) return null;
    const { boosts, resetCards } = loadBoostState();
    const matchesPool = (pools) => !Array.isArray(pools) || !pools.length || !poolName || pools.includes(poolName);

    // 1. Check reset cards within leadDays (default 3 days) before expiry
    let bestCard = null;
    for (const c of resetCards) {
      if (!c || String(c.harness || '').toLowerCase() !== h) continue;
      const count = Math.max(0, Math.trunc(Number(c.count) || 0));
      const exp = parseTimestamp(c.expiresAt);
      const leadDays = Math.max(0.1, Math.min(30, Number(c.leadDays) || 3));
      if (count <= 0 || !exp || exp <= curTime) continue;
      if (!matchesPool(c.pools)) continue;
      const hoursLeft = (exp - curTime) / 3600e3;
      if (hoursLeft <= leadDays * 24) {
        if (!bestCard || exp < bestCard.expiresAt) {
          bestCard = {
            source: 'reset_card',
            id: c.id,
            harness: h,
            count,
            expiresAt: exp,
            hoursLeft: Math.round(hoursLeft * 10) / 10,
            reason: `重置卡临期强制优先（剩 ${count} 张，约 ${hoursLeft >= 24 ? (hoursLeft / 24).toFixed(1) + ' 天' : Math.max(1, Math.round(hoursLeft)) + ' 小时'}后过期）`,
          };
        }
      }
    }
    if (bestCard) return bestCard;

    // 2. Check explicit time-limited boosts
    for (const b of boosts) {
      if (!b || String(b.harness || '').toLowerCase() !== h) continue;
      const until = parseTimestamp(b.until);
      if (!until || until <= curTime) continue;
      if (!matchesPool(b.pools)) continue;
      const hoursLeft = (until - curTime) / 3600e3;
      return {
        source: 'boost',
        id: b.id,
        harness: h,
        until,
        hoursLeft: Math.round(hoursLeft * 10) / 10,
        reason: b.reason || `限时提权（${hoursLeft >= 24 ? (hoursLeft / 24).toFixed(1) + ' 天' : Math.max(1, Math.round(hoursLeft)) + ' 小时'}后自动还原）`,
      };
    }
    return null;
  }

  function getBoostState() {
    const curTime = now();
    const { boosts, resetCards } = loadBoostState();
    return {
      boosts: boosts.map((b) => ({ ...b, active: parseTimestamp(b.until) > curTime })),
      resetCards: resetCards.map((c) => {
        const exp = parseTimestamp(c.expiresAt);
        const leadDays = Math.max(0.1, Math.min(30, Number(c.leadDays) || 3));
        const hoursLeft = exp > curTime ? (exp - curTime) / 3600e3 : 0;
        const count = Math.max(0, Math.trunc(Number(c.count) || 0));
        return {
          ...c,
          count,
          leadDays,
          expired: !exp || exp <= curTime,
          inWindow: count > 0 && exp > curTime && hoursLeft <= leadDays * 24,
          hoursLeft: Math.round(hoursLeft * 10) / 10,
        };
      }),
    };
  }

  function setBoost({ harness, pools = [], until, reason = '' } = {}) {
    const h = String(harness || '').trim().toLowerCase();
    const untilMs = parseTimestamp(until);
    if (!h) return { ok: false, msg: '需要提供 harness（如 codex / agy / claude）' };
    if (!untilMs || untilMs <= now()) return { ok: false, msg: 'until 必须是未来的有效时间' };
    const st = loadBoostState();
    const cleanPools = Array.isArray(pools) ? pools.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const id = `boost_${h}_${Date.now().toString(36)}`;
    st.boosts = st.boosts.filter((b) => String(b.harness || '').toLowerCase() !== h);
    const entry = {
      id,
      harness: h,
      pools: cleanPools,
      until: new Date(untilMs).toISOString(),
      reason: String(reason || '').trim().slice(0, 200),
      createdAt: now(),
    };
    st.boosts.push(entry);
    saveBoostState(st);
    return { ok: true, boost: entry, ...getBoostState() };
  }

  function clearBoost(harnessOrId = '') {
    const q = String(harnessOrId || '').trim().toLowerCase();
    const st = loadBoostState();
    const before = st.boosts.length;
    st.boosts = q ? st.boosts.filter((b) => String(b.id || '').toLowerCase() !== q && String(b.harness || '').toLowerCase() !== q) : [];
    saveBoostState(st);
    return { ok: true, removed: before - st.boosts.length, ...getBoostState() };
  }

  function upsertResetCard({ id = '', harness = 'codex', count = 1, expiresAt, leadDays = 3, pools = [], note = '' } = {}) {
    const h = String(harness || 'codex').trim().toLowerCase();
    const expMs = parseTimestamp(expiresAt);
    const cnt = Math.max(0, Math.min(100, Math.trunc(Number(count) || 0)));
    if (!h) return { ok: false, msg: '需要提供 harness' };
    if (!expMs) return { ok: false, msg: 'expiresAt 必须是有效日期或时间戳' };
    const st = loadBoostState();
    const cleanPools = Array.isArray(pools) ? pools.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const cid = String(id || '').trim() || `rc_${h}_${Date.now().toString(36)}`;
    const entry = {
      id: cid,
      harness: h,
      count: cnt,
      expiresAt: new Date(expMs).toISOString(),
      leadDays: Math.max(0.1, Math.min(30, Number(leadDays) || 3)),
      pools: cleanPools,
      note: String(note || '').trim().slice(0, 200),
      updatedAt: now(),
    };
    const idx = st.resetCards.findIndex((c) => c.id === cid);
    if (idx >= 0) st.resetCards[idx] = entry;
    else st.resetCards.push(entry);
    saveBoostState(st);
    return { ok: true, card: entry, ...getBoostState() };
  }

  function redeemResetCard({ id = '', harness = 'codex' } = {}) {
    const h = String(harness || 'codex').trim().toLowerCase();
    const curTime = now();
    const st = loadBoostState();
    let target = id ? st.resetCards.find((c) => c.id === id) : null;
    if (!target) {
      target = st.resetCards
        .filter((c) => String(c.harness || '').toLowerCase() === h && (Number(c.count) || 0) > 0 && parseTimestamp(c.expiresAt) > curTime)
        .sort((a, b) => parseTimestamp(a.expiresAt) - parseTimestamp(b.expiresAt))[0];
    }
    if (!target || (Number(target.count) || 0) <= 0) {
      return { ok: false, msg: `没有可用的 ${h} 重置卡记录` };
    }
    target.count = Math.max(0, Math.trunc(Number(target.count) || 0) - 1);
    target.updatedAt = curTime;
    saveBoostState(st);
    resetCooldown(target.harness);
    resetCardNotifiedAt.delete(String(target.harness || '').toLowerCase());
    return { ok: true, card: target, cooldownCleared: true, ...getBoostState() };
  }

  function removeResetCard(id) {
    const q = String(id || '').trim();
    const st = loadBoostState();
    const before = st.resetCards.length;
    st.resetCards = q ? st.resetCards.filter((c) => c.id !== q) : [];
    saveBoostState(st);
    return { ok: true, removed: before - st.resetCards.length, ...getBoostState() };
  }

  function promoteHarness({ harness, model = '', pools = ['fast-coder', 'flagship', 'heavy-reasoner'] } = {}) {
    const h = String(harness || '').trim().toLowerCase();
    const m = String(model || '').trim().toLowerCase();
    if (!h) return { ok: false, msg: '需要提供 harness' };
    const current = loadPools();
    const targetPools = Array.isArray(pools) && pools.length ? pools : Object.keys(current);
    const updatedPools = [];
    for (const poolName of targetPools) {
      const list = current[poolName];
      if (!Array.isArray(list) || !list.length) continue;
      const idx = list.findIndex((x) => {
        if (!x || String(x.harness || '').toLowerCase() !== h) return false;
        if (m && String(x.model || '').toLowerCase() !== m) return false;
        return true;
      });
      if (idx > 0) {
        const [item] = list.splice(idx, 1);
        list.unshift(item);
        updatedPools.push(poolName);
      } else if (idx === 0) {
        updatedPools.push(poolName);
      }
    }
    const saved = savePools(current);
    return { ...saved, updatedPools };
  }

  function maybeNotifyResetCardNeeded(harness, reason = 'quota') {
    const h = String(harness || '').trim().toLowerCase();
    if (!h || typeof onResetCardNeeded !== 'function') return;
    const curTime = now();
    const lastAt = resetCardNotifiedAt.get(h) || 0;
    if (curTime - lastAt < 30 * 60e3) return;
    const active = getActiveBoostFor(h, '', curTime);
    if (!active || active.source !== 'reset_card') return;
    resetCardNotifiedAt.set(h, curTime);
    try {
      onResetCardNeeded({
        harness: h,
        cardId: active.id,
        count: active.count,
        expiresAt: active.expiresAt,
        hoursLeft: active.hoursLeft,
        reason,
      });
    } catch {}
  }

  function ensurePoolsFile() {
    if (!fs.existsSync(poolsFile)) {
      try {
        writeJsonAtomic(poolsFile, DEFAULT_POOLS, { indent: 2, trailingNewline: true, mode: 0o600, mkdirMode: 0o700 });
      } catch {}
    }
  }

  function loadPools() {
    ensurePoolsFile();
    const raw = readJsonSafe(poolsFile);
    if (raw) {
      const norm = normalizePools(raw);
      if (norm && Object.keys(norm).length > 0) return norm;
    }
    return clonePools(DEFAULT_POOLS);
  }

  function getPools() {
    return loadPools();
  }

  function savePools(pools) {
    const norm = normalizePools(pools);
    if (!norm) {
      return { ok: false, msg: '无效的模型池配置格式' };
    }
    try {
      writeJsonAtomic(poolsFile, norm, { indent: 2, trailingNewline: true, mode: 0o600, mkdirMode: 0o700 });
      return { ok: true, pools: norm };
    } catch (e) {
      return { ok: false, msg: `保存模型池配置失败：${e.message}` };
    }
  }

  const LOW_QUOTA_THRESHOLD = 0.10; // Remaining < 10% -> deprioritize in favor of healthier candidates

  const PROVIDER_ALIASES = {
    anthropic: ['anthropic', 'claude'],
    claude: ['claude', 'anthropic'],
    openai: ['openai', 'codex'],
    codex: ['codex', 'openai'],
    antigravity: ['antigravity', 'agy'],
    agy: ['agy', 'antigravity'],
  };

  function providerMatches(acct, mp) {
    if (!acct || typeof acct !== 'object' || !mp) return false;
    const prov = String(acct.provider || '').trim().toLowerCase();
    const name = String(acct.name || '').trim().toLowerCase();
    // Skip gateway /~keys connection limit cards; those are key caps, not upstream provider quotas
    if (prov.endsWith('/~keys')) return false;
    const aliases = PROVIDER_ALIASES[mp] || [mp];
    for (const a of aliases) {
      if (prov === a || name === a || prov.endsWith('/' + a)) return true;
    }
    return false;
  }

  function inferMagpieProvider(harness, model = '') {
    const h = String(harness || '').trim().toLowerCase();
    const m = String(model || '').trim().toLowerCase();
    if (m.includes('devin')) return 'devin';
    if (h === 'claude') return 'claude';
    if (h === 'codex') return 'openai';
    if (h === 'agy') return 'antigravity';
    if (h === 'kiro') return 'kiro';
    if (h === 'opencode') {
      if (m.includes('gpt') || m.includes('openai')) return 'openai';
      if (m.includes('claude')) return 'claude';
      if (m.includes('deepseek')) return 'deepseek';
    }
    return '';
  }

  function windowRatio(w) {
    if (!w || w.unlimited === true || typeof w.remaining !== 'number' || !Number.isFinite(w.remaining)) return null;
    if (typeof w.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0) {
      return Math.max(0, Math.min(1, w.remaining / w.limit));
    }
    // Percentage-based windows (e.g. Magpie remote cc-ubuntu/claude: { remaining: 56, limit: null, used: 44 })
    if (w.limit == null && w.remaining >= 0 && w.remaining <= 100) {
      if (w.used == null || (typeof w.used === 'number' && Math.abs((w.remaining + w.used) - 100) <= 2)) {
        return Math.max(0, Math.min(1, w.remaining / 100));
      }
    }
    return null;
  }

  function mergedQuotaStatus(explicitStatus = null) {
    const base = explicitStatus !== null ? explicitStatus : (typeof getMagpie === 'function' ? getMagpie()?.status?.() : null);
    const baseAccounts = Array.isArray(base && base.accounts) ? base.accounts : [];
    const localList = typeof getLocalQuotas === 'function' ? (getLocalQuotas() || []) : [];
    if (!localList.length) return base;
    const merged = [...baseAccounts];
    for (const lq of localList) {
      if (!lq || typeof lq !== 'object' || !lq.provider) continue;
      // Only fill in providers not already reported by Magpie
      const lp = String(lq.provider).toLowerCase();
      if (!merged.some((a) => providerMatches(a, lp))) merged.push(lq);
    }
    return { ...(base && typeof base === 'object' ? base : {}), accounts: merged };
  }

  function evaluateMagpie(candidate, magpieStatus, lowThreshold = LOW_QUOTA_THRESHOLD) {
    const curTime = now();
    const explicitMp = String((candidate && candidate.magpieProvider) || '').trim().toLowerCase();
    const mp = explicitMp || inferMagpieProvider(candidate && candidate.harness, candidate && candidate.model);
    if (!mp || !magpieStatus || !Array.isArray(magpieStatus.accounts)) {
      return { matched: false, exhausted: false, lowQuota: false, expiring: false, expiringScore: 0, expiringInfo: '', minRatio: null, magpieInfo: '', resetAt: null };
    }
    const matched = magpieStatus.accounts.filter((a) => providerMatches(a, mp));
    if (!matched.length) {
      return { matched: false, exhausted: false, lowQuota: false, expiring: false, expiringScore: 0, expiringInfo: '', minRatio: null, magpieInfo: '', resetAt: null };
    }

    const candModel = String((candidate && candidate.model) || '').toLowerCase();
    const wantFamily = (mp === 'antigravity' || mp === 'agy')
      ? (/claude|sonnet|opus|haiku/.test(candModel) ? 'claude' : /gemini|hydrogen|neon|carbon/.test(candModel) ? 'gemini' : '')
      : '';

    let resetAt = null;
    const finiteWindowsOf = (acct) => {
      const all = (Array.isArray(acct.windows) ? acct.windows : []).filter((w) => {
        if (!w || w.unlimited === true || typeof w.remaining !== 'number' || !Number.isFinite(w.remaining)) return false;
        // If a local/cached window's resetsAt has already passed, treat it as reset rather than stale exhaustion
        if (w.resetsAt) {
          const rMs = typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(w.resetsAt);
          if (Number.isFinite(rMs) && rMs <= curTime) return false;
        }
        return true;
      });
      if (wantFamily) {
        const re = wantFamily === 'claude' ? /claude/i : /gemini/i;
        const scoped = all.filter((w) => re.test(String(w.name || '')) || re.test(String(w.pool || '')));
        if (scoped.length > 0) return scoped;
      }
      return all;
    };
    const isAcctExhausted = (acct) => {
      if (acct.status === 'error') return true;
      const finiteWindows = finiteWindowsOf(acct);
      // Bottleneck semantics: if ANY active window (e.g. 5h window) is exhausted (remaining <= 0), requests will fail now
      const exhaustedWins = finiteWindows.filter((w) => w.remaining <= 0);
      if (exhaustedWins.length > 0) {
        for (const w of exhaustedWins) {
          if (w.resetsAt) {
            const parsed = typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(w.resetsAt);
            if (Number.isFinite(parsed) && (!resetAt || parsed < resetAt)) resetAt = parsed;
            if (!resetAt && typeof w.resetsAt === 'string') resetAt = w.resetsAt;
          }
        }
        return true;
      }
      return false;
    };

    const healthyAccounts = matched.filter((a) => !isAcctExhausted(a));
    if (healthyAccounts.length === 0) {
      return {
        matched: true,
        exhausted: true,
        lowQuota: false,
        expiring: false,
        expiringScore: 0,
        expiringInfo: '',
        minRatio: 0,
        magpieInfo: matched.every((a) => a.status === 'error') ? 'Magpie 账号状态异常' : 'Magpie 额度已耗尽',
        resetAt,
      };
    }

    // Compute remaining ratio across finite windows (supports both limit-based and percentage-based windows)
    let bestAcctMinRatio = null;
    for (const a of healthyAccounts) {
      const ratios = finiteWindowsOf(a).map(windowRatio).filter((r) => r !== null);
      if (ratios.length) {
        const acctMin = Math.min(...ratios);
        if (bestAcctMinRatio === null || acctMin > bestAcctMinRatio) bestAcctMinRatio = acctMin;
      }
    }
    const lowQuota = bestAcctMinRatio !== null && bestAcctMinRatio < lowThreshold;

    // Expiring-first detection (only for whitelisted harnesses, e.g. codex — explicitly excluding manual claude)
    const expList = typeof getExpiringHarnesses === 'function' ? (getExpiringHarnesses() || []) : [];
    const expSet = new Set(expList.map((x) => String(x || '').trim().toLowerCase()));
    const candHarness = String((candidate && candidate.harness) || '').trim().toLowerCase();
    let expiring = false;
    let expiringScore = 0;
    let expiringInfo = '';
    if (!lowQuota && expSet.has(candHarness)) {
      for (const a of healthyAccounts) {
        for (const w of finiteWindowsOf(a)) {
          if (!w.resetsAt) continue;
          const rMs = typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(w.resetsAt);
          if (!Number.isFinite(rMs) || rMs <= curTime) continue;
          const ratio = windowRatio(w);
          if (ratio === null) continue;
          const hoursLeft = (rMs - curTime) / 3600e3;
          const mins = Number(w.windowMinutes) || 0;
          const isLong = mins >= 1440 || /7\s*day|7天|week|day|天/i.test(String(w.name || ''));
          const isExpiringWin = isLong
            ? (hoursLeft <= 24 && ratio >= 0.25)
            : (hoursLeft <= 0.75 && ratio >= 0.30);
          if (isExpiringWin) {
            const score = ratio / Math.max(0.1, hoursLeft);
            if (score > expiringScore) {
              expiring = true;
              expiringScore = Math.round(score * 100) / 100;
              const pct = Math.round(ratio * 100);
              const leftLabel = hoursLeft >= 1 ? `${Math.round(hoursLeft * 10) / 10}h` : `${Math.max(1, Math.round(hoursLeft * 60))}m`;
              expiringInfo = `临近重置优先（${w.name || '额度'}剩 ${pct}%，${leftLabel} 后重置）`;
            }
          }
        }
      }
    }

    // Build concise remaining summary from the first healthy account
    let info = '';
    for (const a of healthyAccounts) {
      const wins = finiteWindowsOf(a);
      const firstWin = wins.find((w) => w && w.display) || wins.find((w) => w && typeof w.remaining === 'number');
      if (firstWin) {
        info = firstWin.display || `${firstWin.remaining}${firstWin.unit ? ' ' + firstWin.unit : (firstWin.limit == null ? '%' : '')}`;
        break;
      }
      if (a.balance && typeof a.balance.amount === 'number') {
        info = `${a.balance.currency ? a.balance.currency + ' ' : ''}${a.balance.amount}`;
        break;
      }
    }
    if (lowQuota) {
      const pct = Math.round(bestAcctMinRatio * 100);
      info = info ? `${info}（低余额 ${pct}%）` : `低余额 ${pct}%`;
    } else if (expiring && expiringInfo) {
      info = info ? `${info} · ${expiringInfo}` : expiringInfo;
    }
    return { matched: true, exhausted: false, lowQuota, expiring, expiringScore, expiringInfo, minRatio: bestAcctMinRatio, magpieInfo: info, resetAt: null };
  }

  function evaluateCandidate(candidate, magpieStatus = null) {
    const curTime = now();
    const key = candidateKey(candidate.harness, candidate.model);
    let cd = cooldowns.get(key) || null;
    if (cd && cd.resetAt <= curTime) {
      cooldowns.delete(key);
      cd = null;
    }

    const mpStatus = mergedQuotaStatus(magpieStatus);
    const mpEval = evaluateMagpie(candidate, mpStatus);

    if (cd) {
      return {
        status: 'cooldown',
        healthy: false,
        lowQuota: false,
        expiring: false,
        expiringScore: 0,
        minRatio: mpEval.minRatio,
        reason: cd.reason,
        resetAt: cd.resetAt,
        remainingMs: Math.max(0, cd.resetAt - curTime),
        magpieInfo: mpEval.magpieInfo,
      };
    }
    if (mpEval.exhausted) {
      return {
        status: 'exhausted',
        healthy: false,
        lowQuota: false,
        expiring: false,
        expiringScore: 0,
        minRatio: 0,
        reason: mpEval.magpieInfo,
        resetAt: mpEval.resetAt,
        magpieInfo: mpEval.magpieInfo,
      };
    }
    if (mpEval.lowQuota) {
      return {
        status: 'low_quota',
        healthy: true,
        lowQuota: true,
        expiring: false,
        expiringScore: 0,
        minRatio: mpEval.minRatio,
        reason: '剩余额度不足 10%，优先避让',
        resetAt: null,
        magpieInfo: mpEval.magpieInfo,
      };
    }
    return {
      status: mpEval.expiring ? 'expiring_priority' : 'healthy',
      healthy: true,
      lowQuota: false,
      expiring: !!mpEval.expiring,
      expiringScore: mpEval.expiringScore || 0,
      minRatio: mpEval.minRatio,
      reason: mpEval.expiringInfo || '',
      resetAt: null,
      magpieInfo: mpEval.magpieInfo,
    };
  }

  function markCooldown(harness, model = '', reason = 'quota', resetAt = now() + 15 * 60e3) {
    const key = candidateKey(harness, model);
    const curTime = now();
    const entry = {
      status: 'cooldown',
      harness: String(harness || '').trim(),
      model: String(model || '').trim(),
      reason: String(reason || 'quota').slice(0, 200),
      resetAt: Number(resetAt) || (curTime + 15 * 60e3),
      updatedAt: curTime,
    };
    cooldowns.set(key, entry);
    maybeNotifyResetCardNeeded(harness, reason);
    return entry;
  }

  function resetCooldown(harness, model) {
    if (!harness) {
      cooldowns.clear();
      return { ok: true, cleared: 'all' };
    }
    if (typeof model === 'string') {
      cooldowns.delete(candidateKey(harness, model));
      return { ok: true, cleared: candidateKey(harness, model) };
    }
    const prefix = `${String(harness).trim()}|`;
    for (const k of [...cooldowns.keys()]) {
      if (k.startsWith(prefix)) cooldowns.delete(k);
    }
    return { ok: true, cleared: harness };
  }

  function selectCandidate(poolName, { exclude = [], activeCounts = null, availableHarnesses = null, projectCounts = null, concurrencyCaps = null } = {}) {
    const pools = loadPools();
    const list = pools[poolName];
    if (!Array.isArray(list) || !list.length) {
      return { ok: false, exhausted: true, pool: poolName, msg: `模型池「${poolName}」未配置或为空` };
    }
    const excludeSet = new Set((Array.isArray(exclude) ? exclude : []).map((x) => String(x)));
    const availSet = Array.isArray(availableHarnesses) && availableHarnesses.length
      ? new Set(availableHarnesses.map((x) => String(x).toLowerCase()))
      : null;
    const mpStatus = mergedQuotaStatus(null);
    const byHarness = (activeCounts && activeCounts.byHarness) || {};
    const byCandidate = (activeCounts && activeCounts.byCandidate) || {};
    const caps = normalizeConcurrencyCaps(concurrencyCaps) || DEFAULT_CONCURRENCY_CAPS.filter((c) => c.globalSoft > 0);
    const globalCounts = { byHarness, byCandidate };

    const viable = [];
    list.forEach((cand, idx) => {
      const key = candidateKey(cand.harness, cand.model);
      if (excludeSet.has(key) || excludeSet.has(cand.harness)) return;
      if (availSet && !availSet.has(String(cand.harness || '').toLowerCase())) return;
      if (projectCounts && projectCapHit(caps, cand.harness, cand.model, projectCounts)) return;
      const evalRes = evaluateCandidate(cand, mpStatus);
      if (!evalRes.healthy) {
        if (evalRes.status === 'exhausted') maybeNotifyResetCardNeeded(cand.harness, 'exhausted');
        return;
      }
      if (evalRes.lowQuota) maybeNotifyResetCardNeeded(cand.harness, 'low_quota');
      const boostInfo = evalRes.lowQuota ? null : getActiveBoostFor(cand.harness, poolName, now());
      const hLoad = byHarness[cand.harness] || 0;
      // A candidate with a global soft cap keeps its configured order until the cap is reached, then spills
      // behind the others; one without is spread by current load
      const softRules = capsFor(caps, cand.harness, cand.model).filter((r) => r.globalSoft > 0);
      const softManaged = softRules.length > 0;
      const overflowTier = softRules.some((r) => capCount(r, globalCounts) >= r.globalSoft) ? 1 : 0;
      const spreadLoad = softManaged ? 0 : hLoad;
      viable.push({
        cand,
        evalRes: boostInfo ? { ...evalRes, boosted: true, boostInfo: boostInfo.reason } : evalRes,
        idx,
        lowTier: evalRes.lowQuota ? 1 : 0,
        boostTier: boostInfo ? 0 : 1,
        expiringTier: evalRes.expiring ? 0 : 1,
        expiringScore: evalRes.expiringScore || 0,
        overflowTier,
        harnessLoad: spreadLoad,
        candLoad: softManaged ? 0 : (byCandidate[key] || 0),
      });
    });

    if (viable.length) {
      // Tier 1: non-low-quota (>=10%) before low-quota (<10%)
      // Tier 1.5: active reset-card lead window or explicit time-limited boost
      // Tier 2: expiring-first whitelisted candidates (e.g. Codex nearing reset with >=25% left)
      // Tier 3: candidates under their global soft cap before those over it (e.g. AGY < 10 stays in order)
      // Tier 4: spread load across harnesses without a soft cap, then configured priority order
      viable.sort((a, b) =>
        (a.lowTier - b.lowTier) ||
        (a.boostTier - b.boostTier) ||
        (a.expiringTier - b.expiringTier) ||
        (b.expiringScore - a.expiringScore) ||
        (a.overflowTier - b.overflowTier) ||
        (a.harnessLoad - b.harnessLoad) ||
        (a.candLoad - b.candLoad) ||
        (a.idx - b.idx)
      );
      const best = viable[0];
      return {
        ok: true,
        pool: poolName,
        candidate: {
          ...best.cand,
          ...best.evalRes,
        },
      };
    }

    return {
      ok: false,
      exhausted: true,
      pool: poolName,
      msg: `模型池「${poolName}」内所有可用候选均处于冷却、未安装或额度耗尽状态`,
    };
  }

  function getPoolsStatus() {
    const pools = loadPools();
    const mpStatus = mergedQuotaStatus(null);
    const out = {};
    for (const [name, list] of Object.entries(pools)) {
      out[name] = list.map((cand) => ({
        ...cand,
        ...evaluateCandidate(cand, mpStatus),
      }));
    }
    return out;
  }

  function getPoolsSummary() {
    const statusMap = getPoolsStatus();
    return Object.entries(statusMap).map(([name, candidates]) => ({
      name,
      total: candidates.length,
      healthy: candidates.filter((c) => c.healthy).length,
      primary: candidates[0] ? `${candidates[0].harness}:${candidates[0].model}` : '',
    }));
  }

  function evaluateToolQuota(harness, model = '') {
    const h = String(harness || '').trim().toLowerCase();
    const m = String(model || '').trim();
    const mp = inferMagpieProvider(h, m);
    return evaluateCandidate({ harness: h, model: m, ...(mp ? { magpieProvider: mp } : {}) });
  }

  return {
    getPools,
    savePools,
    getPoolsStatus,
    getPoolsSummary,
    markCooldown,
    resetCooldown,
    selectCandidate,
    evaluateToolQuota,
    getBoostState,
    getActiveBoostFor,
    setBoost,
    clearBoost,
    upsertResetCard,
    redeemResetCard,
    removeResetCard,
    promoteHarness,
  };
}

module.exports = {
  createModelRouter,
  DEFAULT_POOLS,
  DEFAULT_CONCURRENCY_CAPS,
  normalizeConcurrencyCaps,
  resolveConcurrencyCaps,
  projectCapHit,
  capLabel,
};
