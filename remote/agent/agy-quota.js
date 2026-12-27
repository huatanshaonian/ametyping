// Zero-token local Antigravity CLI (agy) quota reader: runs `agy usage --json`
// (account-level Gemini / Claude+GPT groups, weekly + 5h buckets) and reshapes it
// into the same local-quota shape as codex-quota.js. agy talks to Google directly,
// not through Magpie, so its quota must come from the local CLI.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// Every agy start checks for an update (at most once per 15 min); on Windows the background updater's
// `agy --version` child opens a visible console window, which the agent's windowsHide cannot reach. Background
// calls (usage, models) run with the check off; agy accepts only the exact lowercase value 'true' here.
function quietAgyEnv(env, home = os.homedir()) {
  const out = { ...(env || process.env), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  if (process.platform === 'linux' && !out.SSH_CONNECTION && !out.DISPLAY) {
    try {
      if (fs.statSync(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')).isFile()) {
        out.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 22';
      }
    } catch {}
  }
  return out;
}

function findAgyBin(env = process.env, home = os.homedir()) {
  const isWin = process.platform === 'win32';
  const names = isWin ? ['agy.exe'] : ['agy'];
  const dirs = [];
  if (isWin) dirs.push(path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin'));
  dirs.push(path.join(home, '.local', 'bin'));
  for (const d of String(env.PATH || env.Path || '').split(path.delimiter)) if (d) dirs.push(d);
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return null;
}

function poolOf(groupName) {
  const g = String(groupName || '');
  if (/gemini/i.test(g)) return 'gemini';
  if (/claude|gpt/i.test(g)) return 'claude';
  return '';
}

function formatBucket(group, b) {
  if (!b || typeof b !== 'object') return null;
  const frac = Number(b.remaining_fraction);
  if (!Number.isFinite(frac)) return null;
  const remaining = Math.max(0, Math.min(100, Math.round(frac * 10000) / 100));
  const weekly = /week/i.test(String(b.window || b.id || ''));
  const pool = poolOf(group && group.name);
  const label = pool === 'gemini' ? 'Gemini' : pool === 'claude' ? 'Claude/GPT' : String((group && group.name) || '').slice(0, 30);
  const resetsAt = b.reset_time && Number.isFinite(Date.parse(b.reset_time)) ? new Date(b.reset_time).toISOString() : null;
  return {
    name: `${label} ${weekly ? '7 days' : '5 hours'}`,
    pool,
    used: Math.round((100 - remaining) * 100) / 100,
    remaining,
    limit: 100,
    unit: '%',
    display: `${remaining}%`,
    resetsAt,
    windowMinutes: weekly ? 10080 : 300,
    unlimited: false,
  };
}

function parseAgyUsage(text, readAt = new Date().toISOString()) {
  let obj;
  try { obj = JSON.parse(String(text || '').trim()); } catch { return null; }
  const groups = obj && obj.command && obj.command.data && Array.isArray(obj.command.data.groups) ? obj.command.data.groups : null;
  if (!groups) return null;
  const windows = [];
  for (const g of groups) {
    for (const b of (Array.isArray(g && g.buckets) ? g.buckets : [])) {
      const w = formatBucket(g, b);
      if (w) windows.push(w);
    }
  }
  if (!windows.length) return null;
  return {
    provider: 'agy',
    name: 'Antigravity (Local)',
    source: 'local-cli',
    status: 'ok',
    readAt,
    windows,
  };
}

function readAgyQuota({ bin, env, timeoutMs = 45000 } = {}) {
  if (bin === undefined) bin = findAgyBin();
  return new Promise((resolve) => {
    if (!bin) return resolve(null);
    execFile(bin, ['usage', '--json'], { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, env: quietAgyEnv(env) }, (err, stdout) => {
      if (err && !stdout) return resolve(null);
      resolve(parseAgyUsage(stdout));
    });
  });
}

module.exports = { findAgyBin, parseAgyUsage, readAgyQuota, quietAgyEnv };
