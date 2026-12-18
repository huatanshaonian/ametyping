// Quota evaluation and sufficiency-band ranking for AmeMesh model routing.
'use strict';

const LOW_QUOTA_THRESHOLD = 0.10;      // < 10%: urgent low quota (last resort)
const CAUTION_QUOTA_THRESHOLD = 0.25;  // 10%..24%: getting tight
const AMPLE_QUOTA_THRESHOLD = 0.50;    // >= 50%: ample headroom

const PROVIDER_ALIASES = {
  anthropic: ['anthropic', 'claude'],
  claude: ['claude', 'anthropic'],
  openai: ['openai', 'codex'],
  codex: ['codex', 'openai'],
  // agy (Antigravity CLI) logs into Google directly; its quota is the agent's local `agy usage`
  // report (provider 'agy'), never a Magpie antigravity account.
  antigravity: ['antigravity'],
  agy: ['agy'],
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
  if (h === 'agy') return 'agy';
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
  // Magpie reports used/remaining as percentages and limit as the absolute amount
  // (e.g. Kiro bonus credits: { used: 9.46, remaining: 90.54, limit: 10000 }).
  if (typeof w.used === 'number' && Number.isFinite(w.used) && w.remaining >= 0 && w.remaining <= 100 &&
      Math.abs((w.remaining + w.used) - 100) <= 2) {
    return Math.max(0, Math.min(1, w.remaining / 100));
  }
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

// Credit pools (unit 'credits', e.g. Kiro monthly credits + bonus credits) stack: the account
// keeps working on the bonus pool after the monthly pool is spent. Collapse them into one
// window over the summed absolute amount so one empty pool is not read as a bottleneck.
function mergeCreditWindows(wins) {
  const isCredit = (w) => String(w.unit || '').toLowerCase() === 'credits' && typeof w.limit === 'number' && w.limit > 0 && windowRatio(w) !== null;
  const credits = wins.filter(isCredit);
  if (credits.length < 2) return wins;
  let total = 0, left = 0, resetMs = null;
  for (const w of credits) {
    total += w.limit;
    left += windowRatio(w) * w.limit;
    const r = w.resetsAt ? (typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(w.resetsAt)) : NaN;
    if (Number.isFinite(r) && (resetMs === null || r < resetMs)) resetMs = r;
  }
  const remaining = Math.round((left / total) * 10000) / 100;
  const merged = {
    name: 'Credits (合计)',
    pool: credits[0].pool || '',
    used: Math.round((100 - remaining) * 100) / 100,
    remaining,
    limit: null,
    unit: '%',
    display: `${Math.round(left * 100) / 100} / ${total} credits`,
    unlimited: false,
  };
  if (left <= 0 && resetMs !== null) merged.resetsAt = new Date(resetMs).toISOString();
  return [...wins.filter((w) => !isCredit(w)), merged];
}

// 4-band sufficiency model:
//   0 (ample):    >= 50% remaining, or untracked/unlimited (null) -> prefer freely
//   1 (moderate): 25%..49% -> yield to >= 50% candidates
//   2 (caution):  10%..24% -> only pick when no >= 25% candidate is available
//   3 (low):      < 10%    -> last resort (lowQuota = true)
function quotaBandOf(minRatio, lowThreshold = LOW_QUOTA_THRESHOLD) {
  if (minRatio === null || minRatio === undefined || !Number.isFinite(minRatio)) {
    return { band: 0, level: 'unknown' };
  }
  if (minRatio < lowThreshold) return { band: 3, level: 'low' };
  if (minRatio < CAUTION_QUOTA_THRESHOLD) return { band: 2, level: 'caution' };
  if (minRatio < AMPLE_QUOTA_THRESHOLD) return { band: 1, level: 'moderate' };
  return { band: 0, level: 'ample' };
}

function evaluateQuota(candidate, magpieStatus, { curTime = Date.now(), lowThreshold = LOW_QUOTA_THRESHOLD, expiringHarnesses = [] } = {}) {
  const empty = {
    matched: false,
    exhausted: false,
    lowQuota: false,
    expiring: false,
    expiringScore: 0,
    expiringInfo: '',
    minRatio: null,
    quotaBand: 0,
    quotaLevel: 'unknown',
    magpieInfo: '',
    resetAt: null,
  };
  const explicitMp = String((candidate && candidate.magpieProvider) || '').trim().toLowerCase();
  const candHarnessId = String((candidate && candidate.harness) || '').trim().toLowerCase();
  // agy never goes through Magpie: ignore a stale magpieProvider ('antigravity') on agy pool entries.
  const mp = candHarnessId === 'agy' ? 'agy' : (explicitMp || inferMagpieProvider(candidate && candidate.harness, candidate && candidate.model));
  if (!mp || !magpieStatus || !Array.isArray(magpieStatus.accounts)) return empty;
  const matched = magpieStatus.accounts.filter((a) => providerMatches(a, mp));
  if (!matched.length) return empty;

  const candModel = String((candidate && candidate.model) || '').toLowerCase();
  const wantFamily = (mp === 'antigravity' || mp === 'agy')
    ? (/claude|sonnet|opus|haiku|gpt/.test(candModel) ? 'claude' : /gemini|hydrogen|helium|neon|carbon/.test(candModel) ? 'gemini' : '')
    : '';

  let resetAt = null;
  const finiteWindowsOf = (acct) => {
    const all = mergeCreditWindows((Array.isArray(acct.windows) ? acct.windows : []).filter((w) => {
      if (!w || w.unlimited === true || typeof w.remaining !== 'number' || !Number.isFinite(w.remaining)) return false;
      // Expired cached window is treated as reset rather than stale exhaustion
      if (w.resetsAt) {
        const rMs = typeof w.resetsAt === 'number' ? w.resetsAt : Date.parse(w.resetsAt);
        if (Number.isFinite(rMs) && rMs <= curTime) return false;
      }
      return true;
    }));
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
    // Bottleneck semantics: if ANY active window (e.g. 5h window) has remaining <= 0, requests fail now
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
      quotaBand: 4,
      quotaLevel: 'exhausted',
      magpieInfo: matched.every((a) => a.status === 'error') ? 'Magpie 账号状态异常' : 'Magpie 额度已耗尽',
      resetAt,
    };
  }

  let bestAcctMinRatio = null;
  for (const a of healthyAccounts) {
    const ratios = finiteWindowsOf(a).map(windowRatio).filter((r) => r !== null);
    if (ratios.length) {
      const acctMin = Math.min(...ratios);
      if (bestAcctMinRatio === null || acctMin > bestAcctMinRatio) bestAcctMinRatio = acctMin;
    }
  }
  const { band: quotaBand, level: quotaLevel } = quotaBandOf(bestAcctMinRatio, lowThreshold);
  const lowQuota = quotaBand >= 3;

  // Expiring-first detection (only for whitelisted harnesses when headroom is >= 25%)
  const expSet = new Set((Array.isArray(expiringHarnesses) ? expiringHarnesses : []).map((x) => String(x || '').trim().toLowerCase()));
  const candHarness = String((candidate && candidate.harness) || '').trim().toLowerCase();
  let expiring = false;
  let expiringScore = 0;
  let expiringInfo = '';
  if (quotaBand <= 1 && expSet.has(candHarness)) {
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
          : (hoursLeft <= 1.0 && ratio >= 0.30);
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
    if (!info) info = `${pct}%`;
  } else if (quotaLevel === 'caution' && bestAcctMinRatio !== null) {
    const pct = Math.round(bestAcctMinRatio * 100);
    if (!info) info = `${pct}%`;
  } else if (expiring && expiringInfo) {
    info = info ? `${info} · ${expiringInfo}` : expiringInfo;
  }

  return {
    matched: true,
    exhausted: false,
    lowQuota,
    expiring,
    expiringScore,
    expiringInfo,
    minRatio: bestAcctMinRatio,
    quotaBand,
    quotaLevel,
    magpieInfo: info,
    resetAt: null,
  };
}

// Strict weak ordering for viable candidates:
//   1. Never prioritize <10% low-quota candidates
//   2. Active reset-card / manual boost
//   3. Whitelisted expiring-first candidates (with >=25% headroom)
//   4. Quota sufficiency band: ample (>=50% or untracked) > moderate (25-49%) > caution (10-24%) > low (<10%)
//   5. Under global soft cap before over it
//   6. Lower active harness/candidate load
//   7. Within moderate/caution/low bands, higher exact bottleneck ratio first
//   8. Configured pool priority order
function compareViableCandidates(a, b) {
  return (a.lowTier - b.lowTier) ||
    (a.boostTier - b.boostTier) ||
    (a.expiringTier - b.expiringTier) ||
    (b.expiringScore - a.expiringScore) ||
    (a.quotaBand - b.quotaBand) ||
    (a.overflowTier - b.overflowTier) ||
    (a.harnessLoad - b.harnessLoad) ||
    (a.candLoad - b.candLoad) ||
    (b.ratioTieKey - a.ratioTieKey) ||
    (a.idx - b.idx);
}

function buildViableEntry({ cand, evalRes, idx, boostInfo, overflowTier = 0, harnessLoad = 0, candLoad = 0 }) {
  const quotaBand = Number.isFinite(evalRes.quotaBand) ? evalRes.quotaBand : 0;
  const minRatio = typeof evalRes.minRatio === 'number' && Number.isFinite(evalRes.minRatio) ? evalRes.minRatio : null;
  return {
    cand,
    evalRes: boostInfo ? { ...evalRes, boosted: true, boostInfo: boostInfo.reason } : evalRes,
    idx,
    lowTier: evalRes.lowQuota ? 1 : 0,
    boostTier: boostInfo ? 0 : 1,
    expiringTier: evalRes.expiring ? 0 : 1,
    expiringScore: evalRes.expiringScore || 0,
    quotaBand,
    overflowTier,
    harnessLoad,
    candLoad,
    ratioTieKey: quotaBand > 0 && minRatio !== null ? Math.round(minRatio * 100) : 0,
  };
}

module.exports = {
  LOW_QUOTA_THRESHOLD,
  CAUTION_QUOTA_THRESHOLD,
  AMPLE_QUOTA_THRESHOLD,
  PROVIDER_ALIASES,
  providerMatches,
  inferMagpieProvider,
  windowRatio,
  mergeCreditWindows,
  quotaBandOf,
  evaluateQuota,
  compareViableCandidates,
  buildViableEntry,
};
