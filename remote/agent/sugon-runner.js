// Sugon / SCNet (中科曙光 / 国家超算互联网) Multi-Cluster HPC Provider Runner (deterministic, zero-token).
// Supports both legacy single-profile and multi-profile ~/.config/ame-hpc/sugon.json (mode 0600, never stored in Git):
//   - `mode: "ssh"`     — Standard SSH + Slurm CLI (sbatch / squeue / sacct / scancel) + rsync upload + rayfile-c 720Mbps download
//   - `mode: "openapi"` — Sugon AC / SCNet OpenAPI v2 (POST /ac/openapi/v2/tokens + REST job API)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const child_process = require('child_process');
const { createSshMux } = require('./sugon-ssh');
const { waitForSlurmState, abortableSleep, TERMINAL: SLURM_TERMINAL, DEFAULT_INTERVAL_MS: POLL_INTERVAL_MS } = require('./sugon-poll');

// one shared-connection helper per exec function (the real one in production; each test's mock its own)
const muxCache = new WeakMap();
function muxFor(execFn, platform) {
  if (platform) return createSshMux({ execFn, platform });
  if (!muxCache.has(execFn)) muxCache.set(execFn, createSshMux({ execFn }));
  return muxCache.get(execFn);
}

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'ame-hpc', 'sugon.json');
const DEFAULT_RAYFILE_BIN = path.join(os.homedir(), '.local', 'bin', 'rayfile-c');
const KEY_EXPIRY_WARN_DAYS = 7;

function cleanStr(v, max = 200) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function expandHome(p) {
  const s = cleanStr(p, 400);
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function stripClusterBanner(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (/^Currently Loaded Modulefiles:/i.test(t)) return false;
      if (/^\d+\)\s+\S+\/\S+/.test(t)) return false;
      if (/^\*\*\s/.test(t)) return false;
      if (/^Warning:\s+Permanently added/i.test(t)) return false;
      return true;
    })
    .join('\n');
}

function normalizeRayfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const host = cleanStr(raw.host, 160);
  const port = Math.trunc(Number(raw.port) || 0);
  const user = cleanStr(raw.user, 80);
  const token = cleanStr(raw.token, 200);
  const shareRoot = cleanStr(raw.shareRoot, 200).replace(/\/+$/, '');
  const remoteRoot = cleanStr(raw.remoteRoot, 300).replace(/\/+$/, '');
  if (!host || !port || !user || !token || !shareRoot || !remoteRoot) return null;
  const shareUrl = cleanStr(raw.shareUrl, 300);
  const shareCode = cleanStr(raw.shareCode, 40);
  const expireAt = cleanStr(raw.expireAt, 40);
  return {
    host,
    port,
    user,
    token,
    shareRoot,
    remoteRoot,
    ...(shareUrl ? { shareUrl } : {}),
    ...(shareCode ? { shareCode } : {}),
    ...(expireAt ? { expireAt } : {}),
  };
}

function summarizeRayfile(rf) {
  if (!rf) return null;
  return {
    host: rf.host,
    port: rf.port,
    user: rf.user,
    shareRoot: rf.shareRoot,
    remoteRoot: rf.remoteRoot,
    shareUrl: rf.shareUrl || '',
    expireAt: rf.expireAt || '',
    hasShareCode: Boolean(rf.shareCode),
    hasToken: Boolean(rf.token),
  };
}

function normalizeProfile(raw, fallbackId = 'default') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = String(raw.mode || (raw.sshHost ? 'ssh' : raw.baseUrl ? 'openapi' : '')).trim().toLowerCase();
  if (mode !== 'ssh' && mode !== 'openapi') return null;
  const id = cleanStr(raw.id, 60) || fallbackId;
  const keyExpireAt = cleanStr(raw.keyExpireAt, 40);
  return {
    id,
    label: cleanStr(raw.label, 80) || id,
    region: cleanStr(raw.region, 60),
    account: cleanStr(raw.account || raw.user, 60),
    mode,
    sshHost: cleanStr(raw.sshHost, 120),
    baseUrl: cleanStr(raw.baseUrl, 240).replace(/\/+$/, ''),
    user: cleanStr(raw.user, 120),
    password: typeof raw.password === 'string' ? raw.password : '',
    orgid: cleanStr(raw.orgid, 120),
    clusterId: cleanStr(raw.clusterId, 120),
    defaultPartition: cleanStr(raw.defaultPartition, 80) || 'normal',
    remoteWorkDir: cleanStr(raw.remoteWorkDir, 300) || '~/ame-hpc-jobs',
    maxWalltime: cleanStr(raw.maxWalltime, 32) || '24:00:00',
    submitPath: cleanStr(raw.submitPath, 160) || '/hpc/openapi/v2/jobs',
    statusPath: cleanStr(raw.statusPath, 160) || '/hpc/openapi/v2/jobs',
    keyExpireAt,
    rayfile: normalizeRayfile(raw.rayfile),
    maxConcurrent: normalizeMaxConcurrent(raw.maxConcurrent),
  };
}

// Per-center (per-profile) Mini-Slurm slot cap; null = not set (server applies its default)
function normalizeMaxConcurrent(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.min(256, Math.trunc(n)) : null;
}

function loadSugonConfig(configPath = DEFAULT_CONFIG_PATH) {
  try {
    if (!fs.existsSync(configPath)) return null;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const rayfileBin = expandHome(raw.rayfileBin) || DEFAULT_RAYFILE_BIN;
    if (Array.isArray(raw.profiles) && raw.profiles.length) {
      const profiles = raw.profiles
        .map((p, idx) => normalizeProfile(p, `profile-${idx + 1}`))
        .filter(Boolean);
      if (!profiles.length) return null;
      const defaultProfileId = cleanStr(raw.defaultProfile, 60);
      const def = profiles.find((p) => p.id === defaultProfileId) || profiles[0];
      return {
        ...def,
        defaultProfile: def.id,
        defaultMaxConcurrent: normalizeMaxConcurrent(raw.maxConcurrent),
        rayfileBin,
        profiles,
      };
    }

    const single = normalizeProfile(raw, 'default');
    if (!single) return null;
    return {
      ...single,
      defaultProfile: single.id,
      rayfileBin,
      profiles: [single],
    };
  } catch {
    return null;
  }
}

function resolveSugonProfile(cfg, profileId = '') {
  if (!cfg) return null;
  const list = Array.isArray(cfg.profiles) && cfg.profiles.length ? cfg.profiles : [cfg];
  const want = cleanStr(profileId, 60);
  if (want) {
    const exact = list.find((p) => p.id === want || p.sshHost === want || p.label === want);
    if (exact) return exact;
  }
  return list.find((p) => p.id === cfg.defaultProfile) || list[0] || null;
}

function computeKeyExpiryDays(keyExpireAt, nowMs = Date.now()) {
  if (!keyExpireAt) return null;
  const parsed = Date.parse(keyExpireAt.replace(' ', 'T'));
  if (!Number.isFinite(parsed)) return null;
  return Math.round(((parsed - nowMs) / 86400e3) * 10) / 10;
}

function isKeyAuthError(msg = '') {
  return /Permission denied|publickey|Authentication failed/i.test(String(msg || ''));
}

function parseSugonKeyFilename(filename = '') {
  const base = path.basename(String(filename || '').trim());
  const keyExpireAt = parseKeyExpireFromFilename(base);
  const m = /^([A-Za-z0-9._-]+)_([A-Za-z0-9.-]+\.[A-Za-z]{2,})_RsaKeyExpireTime_/i.exec(base);
  return {
    account: m ? m[1] : '',
    hostName: m ? m[2] : '',
    keyExpireAt,
  };
}

function buildRayfileDownloadPlan(profile, remoteSrc, outputDir, rayfileBin = DEFAULT_RAYFILE_BIN) {
  const rf = profile && profile.rayfile;
  if (!rf || !remoteSrc || !outputDir) return null;
  const normSrc = String(remoteSrc).replace(/\/+$/, '');
  const root = rf.remoteRoot;
  if (normSrc !== root && !normSrc.startsWith(root + '/')) return null;
  const rel = normSrc.slice(root.length);
  const sharePath = `${rf.shareRoot}${rel}` || rf.shareRoot;
  return {
    bin: rayfileBin || DEFAULT_RAYFILE_BIN,
    sharePath,
    args: [
      '-a', rf.host,
      '-P', String(rf.port),
      '-u', rf.user,
      '-w', rf.token,
      '-no-meta',
      '-symbolic-links', 'follow',
      '-retry', '10',
      '-retrytimeout', '30',
      '-o', 'download',
      '-s', sharePath,
      '-d', outputDir,
    ],
  };
}

function defaultExec(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    child_process.execFile(cmd, args, {
      timeout: opts.timeoutMs || 60000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: process.env,
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : '',
      });
    });
  });
}

function parseSinfoPartitions(stdout) {
  const parts = [];
  const seen = new Set();
  for (const line of stripClusterBanner(stdout).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.includes('|')) continue;
    const [rawName, avail, nodes] = t.split('|').map((s) => s.trim());
    const name = rawName.replace(/\*$/, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    parts.push({ name, avail: avail || 'up', nodes: Number(nodes) || 0 });
  }
  return parts;
}

function parseSqueueJobs(stdout) {
  const jobs = [];
  for (const line of stripClusterBanner(stdout).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.includes('|')) continue;
    const [id, state, partition, name] = t.split('|').map((s) => s.trim());
    if (!id) continue;
    jobs.push({ id, state: (state || '').toUpperCase(), partition: partition || '', name: name || '' });
  }
  return jobs;
}

function parseSacctFailures(stdout) {
  const fails = [];
  const seen = new Set();
  for (const line of stripClusterBanner(stdout).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.includes('|')) continue;
    const [rawId, jobName, partition, state, exitCode, maxRss, elapsed, workDir] = t.split('|').map((s) => s.trim());
    if (!rawId || rawId.includes('.')) continue; // skip .batch / .extern sub-steps
    if (!/^(FAILED|TIMEOUT|OUT_OF_MEMORY|NODE_FAIL)/i.test(state || '')) continue;
    if (seen.has(rawId)) continue;
    seen.add(rawId);
    fails.push({
      slurmJobId: rawId,
      jobName: jobName || rawId,
      partition: partition || '',
      state: (state || '').toUpperCase(),
      exitCode: exitCode || '',
      maxRss: maxRss || '',
      elapsed: elapsed || '',
      workDir: workDir || '',
    });
  }
  return fails;
}

function buildSbatchScript({
  jobName = 'ame_job',
  partition = 'normal',
  nodes = 1,
  ntasks = 1,
  gpus = 0,
  remoteWorkDir = '~/ame-hpc-jobs',
  command = '',
} = {}) {
  const safeName = String(jobName || 'ame_job').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60) || 'ame_job';
  const lines = [
    '#!/bin/bash',
    `#SBATCH -J ${safeName}`,
    `#SBATCH -p ${cleanStr(partition, 80) || 'normal'}`,
    `#SBATCH -N ${Math.max(1, Math.trunc(Number(nodes) || 1))}`,
    `#SBATCH -n ${Math.max(1, Math.trunc(Number(ntasks) || 1))}`,
    gpus > 0 ? `#SBATCH --gres=gpu:${Math.trunc(Number(gpus))}` : null,
    // the job's working directory as Slurm records it (the SCNet job page opens this folder); #SBATCH does not
    // expand ~, so callers pass the absolute path resolved on the cluster
    `#SBATCH -D ${remoteWorkDir}`,
    `#SBATCH -o ${remoteWorkDir}/slurm-%j.out`,
    `#SBATCH -e ${remoteWorkDir}/slurm-%j.err`,
    '',
    'set -eo pipefail',
    `cd ${remoteWorkDir}`,
    String(command || ''),
    '',
  ].filter((x) => x !== null);
  return lines.join('\n');
}

function parseSbatchJobId(stdout) {
  const m = /Submitted\s+batch\s+job\s+(\d+)/i.exec(stripClusterBanner(stdout));
  return m ? m[1] : '';
}

async function fetchOpenApiToken(cfg, fetchFn = global.fetch) {
  const res = await fetchFn(`${cfg.baseUrl}/ac/openapi/v2/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      user: cfg.user,
      password: cfg.password,
      ...(cfg.orgid ? { orgid: cfg.orgid } : {}),
    },
    body: JSON.stringify({}),
  });
  const data = await res.json();
  if (!res.ok || !data || (data.code && String(data.code) !== '0' && String(data.code) !== '200')) {
    throw new Error((data && (data.msg || data.message)) || `HTTP ${res.status}`);
  }
  const list = Array.isArray(data.data) ? data.data : (data.data ? [data.data] : []);
  const picked = (cfg.clusterId && list.find((x) => String(x.clusterId) === cfg.clusterId)) || list[0] || data;
  const token = picked.token || data.token || '';
  if (!token) throw new Error('曙光 OpenAPI 未返回有效 token');
  return { token, clusterId: String(picked.clusterId || cfg.clusterId || ''), clusterName: String(picked.clusterName || '') };
}

async function probeSingleProfile(profile, { execFn = defaultExec, fetchFn = global.fetch, nowMs = Date.now() } = {}) {
  const keyDaysLeft = computeKeyExpiryDays(profile.keyExpireAt, nowMs);
  const keyExpired = keyDaysLeft !== null && keyDaysLeft <= 0;
  const keyExpiringSoon = keyDaysLeft !== null && keyDaysLeft <= KEY_EXPIRY_WARN_DAYS;
  const base = {
    id: profile.id,
    label: profile.label,
    region: profile.region,
    account: profile.account,
    mode: profile.mode,
    host: profile.mode === 'ssh' ? profile.sshHost : profile.baseUrl,
    defaultPartition: profile.defaultPartition,
    remoteWorkDir: profile.remoteWorkDir,
    hasRayfile: Boolean(profile.rayfile),
    rayfileSummary: summarizeRayfile(profile.rayfile),
    keyExpireAt: profile.keyExpireAt || '',
    keyDaysLeft,
    keyExpired,
    keyExpiringSoon,
    keyAuthFailed: false,
    ...(profile.maxConcurrent != null ? { maxConcurrent: profile.maxConcurrent } : {}),
  };

  if (profile.mode === 'ssh') {
    if (!profile.sshHost) return { ...base, available: false, partitions: [], activeJobs: 0, runningJobs: 0, queuedJobs: 0, error: '缺少 sshHost 配置' };
    const r = await execFn('ssh', await muxFor(execFn).ssh(profile.sshHost,
      "sinfo -h -o '%P|%a|%D' 2>/dev/null | head -n 12; echo '---JOBS---'; squeue -u $USER -h -o '%i|%T|%P|%j' 2>/dev/null | head -n 30",
      { connectTimeout: 8 }), { timeoutMs: 12000 });
    if (!r.ok) {
      const cleanedErr = cleanStr(stripClusterBanner(r.stderr || '').trim() || r.error || 'SSH 探测失败', 160);
      return {
        ...base,
        available: false,
        keyAuthFailed: isKeyAuthError(cleanedErr),
        partitions: [],
        activeJobs: 0,
        runningJobs: 0,
        queuedJobs: 0,
        error: cleanedErr,
      };
    }
    const [partRaw, jobRaw] = stripClusterBanner(r.stdout).split('---JOBS---');
    const partitions = parseSinfoPartitions(partRaw);
    const jobs = parseSqueueJobs(jobRaw);
    const runningJobs = jobs.filter((j) => j.state === 'RUNNING' || j.state === 'R').length;
    const queuedJobs = jobs.filter((j) => j.state === 'PENDING' || j.state === 'PD').length;
    return {
      ...base,
      available: true,
      partitions: partitions.map((p) => p.name),
      activeJobs: jobs.length,
      runningJobs,
      queuedJobs,
    };
  }

  if (!profile.baseUrl || !profile.user || !profile.password) {
    return { ...base, available: false, partitions: [], activeJobs: 0, runningJobs: 0, queuedJobs: 0, error: '缺少 baseUrl/user/password 配置' };
  }
  try {
    const auth = await fetchOpenApiToken(profile, fetchFn);
    return {
      ...base,
      available: true,
      clusterId: auth.clusterId,
      clusterName: auth.clusterName,
      partitions: [profile.defaultPartition],
      activeJobs: 0,
      runningJobs: 0,
      queuedJobs: 0,
    };
  } catch (e) {
    return { ...base, available: false, partitions: [], activeJobs: 0, runningJobs: 0, queuedJobs: 0, error: cleanStr(e && e.message, 160) };
  }
}

async function probeSugonStatus({ configPath = DEFAULT_CONFIG_PATH, execFn = defaultExec, fetchFn = global.fetch, nowMs = Date.now() } = {}) {
  const cfg = loadSugonConfig(configPath);
  if (!cfg) return null;
  const at = nowMs;
  const list = Array.isArray(cfg.profiles) && cfg.profiles.length ? cfg.profiles : [cfg];
  const probed = await Promise.all(list.map((p) => probeSingleProfile(p, { execFn, fetchFn, nowMs })));
  const online = probed.filter((p) => p.available);
  const primary = probed.find((p) => p.id === cfg.defaultProfile) || online[0] || probed[0];
  const runningJobs = probed.reduce((s, p) => s + (p.runningJobs || 0), 0);
  const queuedJobs = probed.reduce((s, p) => s + (p.queuedJobs || 0), 0);
  const activeJobs = probed.reduce((s, p) => s + (p.activeJobs || 0), 0);
  const expiringKeys = probed
    .filter((p) => p.keyExpiringSoon || p.keyExpired)
    .map((p) => ({
      id: p.id,
      label: p.label,
      keyExpireAt: p.keyExpireAt,
      keyDaysLeft: p.keyDaysLeft,
      keyExpired: Boolean(p.keyExpired),
    }));

  return {
    available: online.length > 0,
    mode: primary.mode,
    host: primary.host,
    ...(primary.clusterId ? { clusterId: primary.clusterId, clusterName: primary.clusterName || '' } : {}),
    defaultProfile: primary.id,
    ...(cfg.defaultMaxConcurrent != null ? { maxConcurrent: cfg.defaultMaxConcurrent } : {}),
    defaultPartition: primary.defaultPartition,
    partitions: primary.partitions || [],
    onlineCount: online.length,
    totalCount: probed.length,
    activeJobs,
    runningJobs,
    queuedJobs,
    expiringKeys,
    profiles: probed,
    ...(online.length === 0 && primary.error ? { error: primary.error } : {}),
    at,
  };
}

// Zero-token periodic watcher: detects newly failed Slurm jobs across all SSH profiles
async function scanSugonFailures({
  configPath = DEFAULT_CONFIG_PATH,
  seenFailedIds = new Set(),
  lookbackMinutes = 20,
  execFn = defaultExec,
} = {}) {
  const cfg = loadSugonConfig(configPath);
  if (!cfg) return [];
  const list = (Array.isArray(cfg.profiles) ? cfg.profiles : [cfg]).filter((p) => p.mode === 'ssh' && p.sshHost);
  if (!list.length) return [];

  const alerts = [];
  const startIso = new Date(Date.now() - Math.max(5, lookbackMinutes) * 60000).toISOString().slice(0, 19);
  for (const prof of list) {
    const r = await execFn('ssh', await muxFor(execFn).ssh(prof.sshHost,
      `sacct -u $USER -S ${startIso} -n -P -o JobID,JobName,Partition,State,ExitCode,MaxRSS,Elapsed,WorkDir 2>/dev/null | head -n 40`,
      { connectTimeout: 8 }), { timeoutMs: 12000 });
    if (!r.ok) continue;
    const fails = parseSacctFailures(r.stdout);
    for (const f of fails) {
      const key = `${prof.id}:${f.slurmJobId}`;
      if (seenFailedIds.has(key)) continue;
      seenFailedIds.add(key);
      let logTail = '';
      if (f.workDir && /^\/[A-Za-z0-9._\/-]+$/.test(f.workDir)) {
        const logRes = await execFn('ssh', await muxFor(execFn).ssh(prof.sshHost,
          `tail -n 100 "${f.workDir}/slurm-${f.slurmJobId}.err" "${f.workDir}/slurm-${f.slurmJobId}.out" 2>/dev/null || true`,
          { connectTimeout: 8 }), { timeoutMs: 10000 });
        logTail = stripClusterBanner(logRes.stdout).slice(-3500);
      }
      alerts.push({
        profileId: prof.id,
        profileLabel: prof.label,
        region: prof.region,
        account: prof.account,
        sshHost: prof.sshHost,
        ...f,
        logTail,
        detectedAt: Date.now(),
      });
    }
  }
  return alerts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runSugonJob({
  jobId = '',
  profile = '',
  label = '',
  partition = '',
  nodes = 1,
  ntasks = 1,
  gpus = 0,
  command = '',
  remoteWorkDir = '',
  uploadPaths = [],
  downloadPath = '',
  outputDir = '',
  pollIntervalMs = POLL_INTERVAL_MS,
  pollDir = undefined,
  sacctRetries = 6,
  onHeartbeat = () => {},
  signal = null,
  configPath = DEFAULT_CONFIG_PATH,
  execFn = defaultExec,
  fetchFn = global.fetch,
  fsExists = fs.existsSync,
  sshPlatform = undefined,
} = {}) {
  const startMs = Date.now();
  const cfg = loadSugonConfig(configPath);
  if (!cfg) {
    return { ok: false, exitCode: 1, durationMs: 0, error: `未找到曙光超算配置文件 ${configPath}` };
  }
  const prof = resolveSugonProfile(cfg, profile);
  if (!prof) {
    return { ok: false, exitCode: 1, durationMs: 0, error: `未找到曙光超算配置档: ${profile || 'default'}` };
  }
  const part = cleanStr(partition, 80) || prof.defaultPartition || 'normal';
  const workDir = cleanStr(remoteWorkDir, 1000) || `${prof.remoteWorkDir}/${jobId || ('job_' + Date.now())}`;
  // Only the gateway knows the resolved profile. Its limit is a patrol default, never a scheduler deadline.
  function reportState(slurmJobId, slurmState, pollFails = 0) {
    try {
      onHeartbeat({ slurmJobId, profileId: prof.id, maxWalltime: prof.maxWalltime, slurmState,
        ...(pollFails ? { pollError: `合并轮询连续失败 ${pollFails} 次` } : {}) });
    } catch {}
  }

  if (prof.mode === 'ssh') {
    const host = prof.sshHost;
    const mux = muxFor(execFn, sshPlatform);
    const remote = async (cmd, opts) => execFn('ssh', await mux.ssh(host, cmd), opts);
    // 1. Ensure the remote working directory and learn its absolute path (#SBATCH lines do not expand ~)
    const mk = await remote(`mkdir -p ${workDir} && cd ${workDir} && echo "__AME_WD=$(pwd)"`);
    if (!mk.ok) return { ok: false, exitCode: 1, durationMs: Date.now() - startMs, error: `创建远端目录失败: ${mk.stderr || mk.error}` };
    const wdM = /__AME_WD=(\/[^\r\n]*)/.exec(String(mk.stdout || ''));
    const absWorkDir = wdM ? wdM[1].trim() : workDir;

    // 2. Upload local files if specified (prefer rsync --partial, fallback to scp)
    for (const lp of (Array.isArray(uploadPaths) ? uploadPaths : [])) {
      const p = cleanStr(lp, 1000);
      if (!p) continue;
      let up = await execFn('rsync', ['-az', '--partial', '-e', await mux.rsyncShell(host), p, `${host}:${absWorkDir}/`], { timeoutMs: 300000 });
      if (!up.ok) {
        up = await execFn('scp', ['-r', ...(await mux.scpOpts(host)), p, `${host}:${absWorkDir}/`], { timeoutMs: 300000 });
      }
      if (!up.ok) return { ok: false, exitCode: 1, durationMs: Date.now() - startMs, error: `上传 ${p} 失败: ${up.stderr || up.error}` };
    }

    // 3. Submit sbatch script
    const script = buildSbatchScript({
      jobName: label || jobId || 'ame_hpc',
      partition: part,
      nodes,
      ntasks,
      gpus,
      remoteWorkDir: absWorkDir,
      command,
    });
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const sub = await remote(`echo '${b64}' | base64 -d > ${absWorkDir}/run.sbatch && sbatch ${absWorkDir}/run.sbatch`);
    const slurmJobId = parseSbatchJobId(sub.stdout);
    if (!sub.ok || !slurmJobId) {
      return { ok: false, exitCode: 1, durationMs: Date.now() - startMs, error: `sbatch 提交失败: ${sub.stderr || sub.stdout || sub.error}` };
    }
    const submittedAt = Date.now();

    const cancelNow = async () => {
      await remote(`scancel ${slurmJobId}`);
      return { ok: false, exitCode: 130, slurmJobId, profileId: prof.id, durationMs: Date.now() - startMs, error: '已通过 scancel 中止曙光作业' };
    };

    // 4. Wait on the center's merged queue snapshot (one squeue per center per interval, shared by all its jobs).
    //    A failed query is retried, never read as "finished": only a good snapshot without the job ends the wait.
    let seenAt = submittedAt;
    reportState(slurmJobId, 'SUBMITTED');
    let pollFails = 0;
    while (true) {
      if (signal && signal.aborted) return cancelNow();
      const r = await waitForSlurmState({
        key: prof.id || host, slurmJobId, notBefore: seenAt, signal,
        intervalMs: Math.max(10, pollIntervalMs), stripBanner: stripClusterBanner,
        ...(pollDir ? { dir: pollDir } : {}),
        runQuery: (cmd) => remote(cmd, { timeoutMs: 30000 }),
      });
      if (r.aborted) continue;
      seenAt = Math.max(seenAt, r.at) + 1;
      pollFails = r.ok ? 0 : pollFails + 1;
      reportState(slurmJobId, r.ok ? r.state.toUpperCase() || 'GONE' : 'UNKNOWN', pollFails);
      if (!r.ok) continue;
      if (!r.state || SLURM_TERMINAL.has(r.state.toUpperCase())) break;
    }

    // 5. Final state from accounting: retry until it reports a terminal state; unknown is a failure, never exit 0
    let sacctLine = '';
    let finalState = '';
    for (let i = 0; i < Math.max(1, sacctRetries); i++) {
      if (signal && signal.aborted) return cancelNow();
      const ac = await remote(`sacct -j ${slurmJobId} -X -n -P -o State,ExitCode,MaxRSS,Elapsed 2>/dev/null | head -n 1`);
      const line = cleanStr(stripClusterBanner(ac.stdout).split(/\r?\n/).find((l) => l.includes('|')) || '', 160);
      const st = (line.split('|')[0] || '').trim().toUpperCase().split(/\s+/)[0];
      if (ac.ok && SLURM_TERMINAL.has(st)) { sacctLine = line; finalState = st; break; }
      if (i < sacctRetries - 1) await abortableSleep(Math.min(20000, Math.max(10, pollIntervalMs / 3)), signal);
    }
    const logRes = await remote(`tail -n 120 ${absWorkDir}/slurm-${slurmJobId}.err ${absWorkDir}/slurm-${slurmJobId}.out 2>/dev/null || true`);
    const failed = !finalState || finalState !== 'COMPLETED';
    const exitM = /\|(\d+):\d+/.exec(sacctLine);
    const rawExit = exitM ? Number(exitM[1]) : 0;
    // a cancelled / timed-out / OOM job often records ExitCode 0:15 or 0:9: still a failure
    const exitCode = failed ? (rawExit || 1) : rawExit;
    if (!finalState) sacctLine = `作业 ${slurmJobId} 已离开队列，但 ${sacctRetries} 次 sacct 都没取到最终状态，按失败处理，请人工核对`;

    // 6. Download artifacts directly into outputDir (prefer rayfile-c 720Mbps, fallback to rsync/scp)
    let transferMethod = '';
    let transferWarning = '';
    if (!failed && downloadPath && outputDir) {
      try { fs.mkdirSync(outputDir, { recursive: true }); } catch {}
      const remoteSrc = downloadPath.startsWith('/') ? downloadPath : `${absWorkDir}/${downloadPath}`;
      let rfPlan = buildRayfileDownloadPlan(prof, remoteSrc, outputDir, cfg.rayfileBin);
      let downloaded = false;
      if (rfPlan && fsExists(rfPlan.bin)) {
        let rfRes = await execFn(rfPlan.bin, rfPlan.args, { timeoutMs: 3600000 });
        let rfText = `${rfRes.stdout}\n${rfRes.stderr}`;
        if ((!rfRes.ok || /Authentication error/i.test(rfText)) && prof.rayfile && prof.rayfile.shareUrl) {
          const refreshed = await resolveEfileShareRayfile({
            shareUrl: prof.rayfile.shareUrl,
            shareCode: prof.rayfile.shareCode || '',
          }).catch(() => null);
          if (refreshed && refreshed.ok && refreshed.rayfile && refreshed.rayfile.token) {
            prof.rayfile.token = refreshed.rayfile.token;
            try {
              const rawSave = JSON.parse(fs.readFileSync(configPath, 'utf8'));
              const targetSave = Array.isArray(rawSave.profiles)
                ? rawSave.profiles.find((p) => p && (p.id === prof.id || p.sshHost === prof.sshHost))
                : rawSave;
              if (targetSave && targetSave.rayfile) {
                targetSave.rayfile.token = refreshed.rayfile.token;
                const tmpSave = configPath + '.tmp-' + process.pid;
                fs.writeFileSync(tmpSave, JSON.stringify(rawSave, null, 2) + '\n', { mode: 0o600 });
                fs.renameSync(tmpSave, configPath);
              }
            } catch {}
            rfPlan = buildRayfileDownloadPlan(prof, remoteSrc, outputDir, cfg.rayfileBin);
            if (rfPlan) {
              rfRes = await execFn(rfPlan.bin, rfPlan.args, { timeoutMs: 3600000 });
              rfText = `${rfRes.stdout}\n${rfRes.stderr}`;
            }
          }
        }
        if (rfRes.ok && !/Authentication error/i.test(rfText)) {
          downloaded = true;
          transferMethod = 'rayfile-c';
        } else {
          transferWarning = /Authentication error/i.test(rfText)
            ? 'rayfile-c 令牌已过期或越界，已降级为 SSH 传输'
            : `rayfile-c 下载异常，已降级为 SSH 传输`;
        }
      }
      if (!downloaded) {
        const rs = await execFn('rsync', ['-az', '--partial', '-e', await mux.rsyncShell(host), `${host}:${remoteSrc}`, outputDir], { timeoutMs: 3600000 });
        if (rs.ok) {
          transferMethod = 'rsync';
        } else {
          await execFn('scp', ['-r', ...(await mux.scpOpts(host)), `${host}:${remoteSrc}`, outputDir], { timeoutMs: 3600000 });
          transferMethod = 'scp';
        }
      }
    }

    return {
      ok: exitCode === 0,
      exitCode,
      slurmJobId,
      profileId: prof.id,
      transferMethod,
      ...(transferWarning ? { transferWarning } : {}),
      durationMs: Date.now() - startMs,
      tail: stripClusterBanner(logRes.stdout).slice(-3500),
      ...(exitCode !== 0 ? { error: sacctLine || `Slurm exit ${exitCode}` } : {}),
    };
  }

  // OpenAPI v2 mode
  try {
    const auth = await fetchOpenApiToken(prof, fetchFn);
    const subRes = await fetchFn(`${prof.baseUrl}${prof.submitPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', token: auth.token },
      body: JSON.stringify({
        clusterId: auth.clusterId,
        jobName: label || jobId || 'ame_hpc',
        queue: part,
        nodes: Math.max(1, Number(nodes) || 1),
        ntasks: Math.max(1, Number(ntasks) || 1),
        gpus: Math.max(0, Number(gpus) || 0),
        workDir,
        command,
      }),
    });
    const subJson = await subRes.json();
    const slurmJobId = String((subJson && subJson.data && (subJson.data.jobId || subJson.data.id)) || subJson.jobId || '');
    if (!subRes.ok || !slurmJobId) {
      return { ok: false, exitCode: 1, durationMs: Date.now() - startMs, error: (subJson && (subJson.msg || subJson.message)) || 'OpenAPI 提交作业失败' };
    }

    let finalState = 'COMPLETED';
    while (true) {
      if (signal && signal.aborted) {
        await fetchFn(`${prof.baseUrl}${prof.statusPath}/${encodeURIComponent(slurmJobId)}`, {
          method: 'DELETE',
          headers: { token: auth.token },
        }).catch(() => {});
        return { ok: false, exitCode: 130, slurmJobId, profileId: prof.id, durationMs: Date.now() - startMs, error: '已通过 OpenAPI 中止曙光作业' };
      }
      const stRes = await fetchFn(`${prof.baseUrl}${prof.statusPath}/${encodeURIComponent(slurmJobId)}`, {
        method: 'GET',
        headers: { token: auth.token },
      });
      const stJson = await stRes.json();
      const st = String((stJson && stJson.data && (stJson.data.jobStatus || stJson.data.state)) || stJson.state || '').toUpperCase();
      reportState(slurmJobId, st || 'UNKNOWN');
      if (['COMPLETED', 'DONE', 'SUCCESS', 'FAILED', 'CANCELLED', 'TIMEOUT', 'ERROR'].includes(st)) {
        finalState = st;
        break;
      }
      await sleep(Math.max(10, pollIntervalMs));
    }
    const ok = ['COMPLETED', 'DONE', 'SUCCESS'].includes(finalState);
    return {
      ok,
      exitCode: ok ? 0 : 1,
      slurmJobId,
      profileId: prof.id,
      durationMs: Date.now() - startMs,
      tail: `Sugon OpenAPI Job ${slurmJobId}: ${finalState}`,
      ...(!ok ? { error: `Sugon OpenAPI ${finalState}` } : {}),
    };
  } catch (e) {
    return { ok: false, exitCode: 1, durationMs: Date.now() - startMs, error: cleanStr(e && e.message, 200) };
  }
}

async function querySugonHistory({
  profile = '',
  days = 30,
  limit = 20,
  configPath = DEFAULT_CONFIG_PATH,
  execFn = defaultExec,
} = {}) {
  const cfg = loadSugonConfig(configPath);
  if (!cfg) return { ok: false, msg: `未找到曙光超算配置文件 ${configPath}` };
  const allSsh = (Array.isArray(cfg.profiles) ? cfg.profiles : [cfg]).filter((p) => p.mode === 'ssh' && p.sshHost);
  const targets = profile
    ? allSsh.filter((p) => p.id === profile || p.sshHost === profile || p.label === profile)
    : allSsh;
  if (!targets.length) return { ok: false, msg: `未找到匹配的 SSH 超算入口：${profile || '(无)'}` };

  const d = Math.min(180, Math.max(1, Math.trunc(Number(days) || 30)));
  const lim = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
  const sinceDate = new Date(Date.now() - d * 86400e3).toISOString().slice(0, 10);

  const results = await Promise.all(targets.map(async (prof) => {
    const r = await execFn('ssh', await muxFor(execFn).ssh(prof.sshHost,
      `sacct -u $USER -S ${sinceDate} -X -n -P -o JobID,JobName,Partition,State,Start,Elapsed,AllocCPUS,MaxRSS 2>/dev/null | tail -n ${lim}`),
    { timeoutMs: 15000 });
    if (!r.ok) {
      return { profileId: prof.id, label: prof.label, region: prof.region, account: prof.account, ok: false, error: cleanStr(r.stderr || r.error, 140), jobs: [] };
    }
    const jobs = [];
    for (const line of stripClusterBanner(r.stdout).split(/\r?\n/)) {
      const t = line.trim();
      if (!t || !t.includes('|')) continue;
      const [jobId, jobName, partition, state, start, elapsed, allocCpus, maxRss] = t.split('|').map((s) => s.trim());
      if (!jobId) continue;
      jobs.push({ jobId, jobName, partition, state, start, elapsed, allocCpus: Number(allocCpus) || 0, maxRss });
    }
    return { profileId: prof.id, label: prof.label, region: prof.region, account: prof.account, ok: true, count: jobs.length, jobs: jobs.reverse() };
  }));

  return { ok: true, since: sinceDate, days: d, clusters: results };
}

async function readSugonJobLogs({
  profile = '',
  slurmJobId = '',
  workDir = '',
  lines = 80,
  configPath = DEFAULT_CONFIG_PATH,
  execFn = defaultExec,
} = {}) {
  const cfg = loadSugonConfig(configPath);
  if (!cfg) return { ok: false, msg: `未找到曙光超算配置文件 ${configPath}` };
  const prof = resolveSugonProfile(cfg, profile);
  if (!prof || prof.mode !== 'ssh' || !prof.sshHost) return { ok: false, msg: '未找到可用的 SSH 超算入口' };
  const jid = String(slurmJobId || '').trim();
  if (!/^\d{1,20}$/.test(jid)) return { ok: false, msg: 'slurmJobId 必须是数字' };
  const nLines = Math.min(300, Math.max(10, Math.trunc(Number(lines) || 80)));

  let dir = cleanStr(workDir, 300);
  if (!dir) {
    const wdRes = await execFn('ssh', await muxFor(execFn).ssh(prof.sshHost,
      `sacct -j ${jid} -X -n -P -o WorkDir 2>/dev/null | head -n 1`), { timeoutMs: 12000 });
    dir = cleanStr(stripClusterBanner(wdRes.stdout), 300).split('|')[0].trim();
  }
  if (!dir || !/^\/[A-Za-z0-9._\/-]+$/.test(dir)) {
    return { ok: false, msg: `无法定位作业 ${jid} 的工作目录，请手动提供 workDir` };
  }
  const logRes = await execFn('ssh', await muxFor(execFn).ssh(prof.sshHost,
    `tail -n ${nLines} "${dir}/slurm-${jid}.err" "${dir}/slurm-${jid}.out" 2>/dev/null || ls -la "${dir}" | head -n 20`),
  { timeoutMs: 12000 });
  return {
    ok: true,
    profileId: prof.id,
    slurmJobId: jid,
    workDir: dir,
    tail: stripClusterBanner(logRes.stdout).slice(-6000),
  };
}

function parseKeyExpireFromFilename(filename = '') {
  const m = /RsaKeyExpireTime_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/i.exec(String(filename || ''));
  return m ? `${m[1]} ${m[2]}:${m[3]}:${m[4]}` : '';
}

async function updateSugonProfileKey({
  profileId = '',
  keyContent = '',
  keyFileName = '',
  keyExpireAt = '',
  rayfileToken = '',
  configPath = DEFAULT_CONFIG_PATH,
  sshDir = path.join(os.homedir(), '.ssh', 'scnet'),
  sshConfPath = path.join(os.homedir(), '.ssh', 'config.d', 'scnet.conf'),
  execFn = defaultExec,
} = {}) {
  const cfg = loadSugonConfig(configPath);
  if (!cfg) return { ok: false, msg: `未找到曙光超算配置文件 ${configPath}` };
  const prof = resolveSugonProfile(cfg, profileId);
  if (!prof || prof.mode !== 'ssh' || !prof.sshHost) {
    return { ok: false, msg: `未找到可用的 SSH 超算入口：${profileId || '(空)'}` };
  }

  const rawJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const targetObj = Array.isArray(rawJson.profiles)
    ? rawJson.profiles.find((p) => p && (p.id === prof.id || p.sshHost === prof.sshHost))
    : rawJson;
  if (!targetObj) return { ok: false, msg: `配置中找不到入口 ${prof.id}` };

  let updatedKey = false;
  let updatedToken = false;
  let resolvedExpire = cleanStr(keyExpireAt, 40) || parseKeyExpireFromFilename(keyFileName);

  if (typeof keyContent === 'string' && keyContent.trim()) {
    const cleanPem = keyContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim() + '\n';
    if (!/^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/m.test(cleanPem) || !/-----END [A-Z0-9 ]*PRIVATE KEY-----/m.test(cleanPem)) {
      return { ok: false, msg: '上传的内容不是有效的 PEM 私钥文件（缺少 BEGIN/END PRIVATE KEY）' };
    }
    const safeName = (path.basename(String(keyFileName || '')).replace(/[^A-Za-z0-9._-]/g, '_') || `${prof.id}_rsa_${Date.now()}.txt`).slice(0, 120);
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(sshDir, safeName);
    const tmpKey = keyPath + '.tmp-' + process.pid;
    fs.writeFileSync(tmpKey, cleanPem, { mode: 0o600 });
    fs.renameSync(tmpKey, keyPath);
    try { fs.chmodSync(keyPath, 0o600); } catch {}

    // Update IdentityFile in ~/.ssh/config.d/scnet.conf for this Host
    if (fs.existsSync(sshConfPath)) {
      const confLines = fs.readFileSync(sshConfPath, 'utf8').split(/\r?\n/);
      let inHost = false;
      let replaced = false;
      const tildePath = keyPath.startsWith(os.homedir() + path.sep)
        ? '~/' + keyPath.slice(os.homedir().length + 1).replace(/\\/g, '/')
        : keyPath;
      for (let i = 0; i < confLines.length; i++) {
        const mHost = /^\s*Host\s+(.+)$/i.exec(confLines[i]);
        if (mHost) {
          inHost = mHost[1].trim().split(/\s+/).includes(prof.sshHost);
          continue;
        }
        if (inHost && /^\s*IdentityFile\s+/i.test(confLines[i])) {
          confLines[i] = `  IdentityFile ${tildePath}`;
          replaced = true;
          break;
        }
      }
      if (replaced) {
        const tmpConf = sshConfPath + '.tmp-' + process.pid;
        fs.writeFileSync(tmpConf, confLines.join('\n'), { mode: 0o600 });
        fs.renameSync(tmpConf, sshConfPath);
      }
    }
    if (resolvedExpire) targetObj.keyExpireAt = resolvedExpire;
    updatedKey = true;
  }

  const cleanTok = cleanStr(rayfileToken, 200);
  if (cleanTok) {
    if (!targetObj.rayfile || typeof targetObj.rayfile !== 'object') {
      return { ok: false, msg: `入口 ${prof.id} 尚未配置 rayfile 基础信息，无法仅更新令牌` };
    }
    targetObj.rayfile.token = cleanTok;
    updatedToken = true;
  }

  if (!updatedKey && !updatedToken) {
    return { ok: false, msg: '请上传新的私钥文件或填写新的快传令牌' };
  }

  const tmpCfg = configPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpCfg, JSON.stringify(rawJson, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpCfg, configPath);

  // Immediately verify SSH connectivity if key was updated
  let verified = true;
  let verifyMsg = '';
  if (updatedKey) {
    // ControlPath=none: a key check must log in afresh, never ride an existing shared connection (ssh config may set one)
    const chk = await execFn('ssh', ['-n', '-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', '-o', 'ControlPath=none', prof.sshHost, 'echo AME_KEY_OK'], { timeoutMs: 14000 });
    verified = Boolean(chk.ok && /AME_KEY_OK/.test(chk.stdout));
    verifyMsg = verified ? 'SSH 免密实测通过' : cleanStr(stripClusterBanner(chk.stderr || '').trim() || chk.error || 'SSH 验证未通过', 160);
  }

  return {
    ok: verified,
    profileId: prof.id,
    label: prof.label,
    updatedKey,
    updatedToken,
    keyExpireAt: targetObj.keyExpireAt || '',
    verified,
    msg: verified
      ? `已更新 ${prof.label}${updatedKey ? ' SSH 私钥' : ''}${updatedToken ? ' 快传令牌' : ''}${verifyMsg ? '（' + verifyMsg + '）' : ''}`
      : `密钥已写入，但连接验证失败：${verifyMsg}`,
  };
}

function validateSshToken(val, label) {
  const s = cleanStr(val, 160);
  if (!s) return { ok: false, msg: `请填写${label}` };
  if (/[\s"'`$;|&<>\\]/.test(s)) return { ok: false, msg: `${label}不能包含空格或特殊控制字符` };
  return { ok: true, value: s };
}

function upsertSshConfigHost(confText, sshHost, blockLines) {
  const lines = String(confText || '').split(/\r?\n/);
  const out = [];
  let skipping = false;
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const mHost = /^\s*Host\s+(.+)$/i.exec(lines[i]);
    if (mHost) {
      const tokens = mHost[1].trim().split(/\s+/);
      if (tokens.includes(sshHost)) {
        if (!replaced) {
          out.push(...blockLines);
          replaced = true;
        }
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) out.push(lines[i]);
  }
  if (!replaced) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(...blockLines);
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

async function addSugonProfile({
  id = '',
  label = '',
  region = '',
  account = '',
  hostName = '',
  port = 22,
  sshHost = '',
  defaultPartition = '',
  remoteWorkDir = '',
  maxWalltime = '24:00:00',
  keyContent = '',
  keyFileName = '',
  keyExpireAt = '',
  configPath = DEFAULT_CONFIG_PATH,
  sshDir = path.join(os.homedir(), '.ssh', 'scnet'),
  sshConfPath = path.join(os.homedir(), '.ssh', 'config.d', 'scnet.conf'),
  sshMainConfigPath = path.join(os.homedir(), '.ssh', 'config'),
  execFn = defaultExec,
} = {}) {
  const parsedFile = parseSugonKeyFilename(keyFileName);
  const accChk = validateSshToken(account || parsedFile.account, 'SSH 用户名');
  if (!accChk.ok) return accChk;
  const hostChk = validateSshToken(hostName || parsedFile.hostName, 'SSH 主机地址');
  if (!hostChk.ok) return hostChk;

  const portNum = Math.trunc(Number(port) || 22);
  if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
    return { ok: false, msg: 'SSH 端口必须是 1–65535 之间的整数' };
  }

  const rawId = cleanStr(id, 60) || `${cleanStr(region, 20) || hostChk.value.split('.')[0]}-${accChk.value}`;
  const cleanId = rawId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  if (!cleanId) return { ok: false, msg: '入口 ID 不能为空（建议使用字母、数字和短横线，如 hf-huatan）' };

  const rawSshHost = cleanStr(sshHost, 80) || `scnet-${cleanId}`;
  const sshHostChk = validateSshToken(rawSshHost, 'SSH Host 别名');
  if (!sshHostChk.ok) return sshHostChk;

  if (typeof keyContent !== 'string' || !keyContent.trim()) {
    return { ok: false, msg: '请上传 PEM 私钥文件' };
  }
  const cleanPem = keyContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim() + '\n';
  if (!/^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/m.test(cleanPem) || !/-----END [A-Z0-9 ]*PRIVATE KEY-----/m.test(cleanPem)) {
    return { ok: false, msg: '上传的内容不是有效的 PEM 私钥文件（缺少 BEGIN/END PRIVATE KEY）' };
  }

  // Load or initialize sugon.json
  let rawJson = null;
  if (fs.existsSync(configPath)) {
    try {
      rawJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return { ok: false, msg: `读取配置文件失败：${configPath}` };
    }
    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
      return { ok: false, msg: `配置文件格式异常：${configPath}` };
    }
    if (!Array.isArray(rawJson.profiles)) {
      const legacy = normalizeProfile(rawJson, 'default');
      rawJson = {
        defaultProfile: legacy ? legacy.id : cleanId,
        ...(rawJson.rayfileBin ? { rayfileBin: rawJson.rayfileBin } : {}),
        profiles: legacy ? [rawJson] : [],
      };
    }
  } else {
    rawJson = {
      defaultProfile: cleanId,
      profiles: [],
    };
  }

  if (rawJson.profiles.some((p) => p && p.id === cleanId)) {
    return { ok: false, msg: `入口 ID「${cleanId}」已存在，请更换 ID 或切到「更新已有密钥」` };
  }
  if (rawJson.profiles.some((p) => p && p.sshHost === sshHostChk.value)) {
    return { ok: false, msg: `SSH 别名「${sshHostChk.value}」已被其他入口占用，请更换别名` };
  }

  // Write private key atomically (0600)
  const safeName = (path.basename(String(keyFileName || '')).replace(/[^A-Za-z0-9._-]/g, '_') || `${cleanId}_rsa_${Date.now()}.txt`).slice(0, 120);
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(sshDir, safeName);
  const tmpKey = keyPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpKey, cleanPem, { mode: 0o600 });
  fs.renameSync(tmpKey, keyPath);
  try { fs.chmodSync(keyPath, 0o600); } catch {}

  const tildePath = keyPath.startsWith(os.homedir() + path.sep)
    ? '~/' + keyPath.slice(os.homedir().length + 1).replace(/\\/g, '/')
    : keyPath;

  // Ensure ~/.ssh/config includes config.d/*.conf
  try {
    fs.mkdirSync(path.dirname(sshMainConfigPath), { recursive: true, mode: 0o700 });
    const mainTxt = fs.existsSync(sshMainConfigPath) ? fs.readFileSync(sshMainConfigPath, 'utf8') : '';
    if (!/^\s*Include\s+config\.d\/\*\.conf\b/mi.test(mainTxt)) {
      const tmpMain = sshMainConfigPath + '.tmp-' + process.pid;
      fs.writeFileSync(tmpMain, `Include config.d/*.conf\n\n${mainTxt}`, { mode: 0o600 });
      fs.renameSync(tmpMain, sshMainConfigPath);
    }
  } catch {}

  // Upsert Host entry in ~/.ssh/config.d/scnet.conf
  fs.mkdirSync(path.dirname(sshConfPath), { recursive: true, mode: 0o700 });
  const existingConf = fs.existsSync(sshConfPath) ? fs.readFileSync(sshConfPath, 'utf8') : '';
  const hostBlock = [
    `Host ${sshHostChk.value}`,
    `  HostName ${hostChk.value}`,
    `  Port ${portNum}`,
    `  User ${accChk.value}`,
    `  IdentityFile ${tildePath}`,
    '  IdentitiesOnly yes',
    '  StrictHostKeyChecking accept-new',
    '  ServerAliveInterval 30',
  ];
  const nextConf = upsertSshConfigHost(existingConf, sshHostChk.value, hostBlock);
  const tmpConf = sshConfPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpConf, nextConf, { mode: 0o600 });
  fs.renameSync(tmpConf, sshConfPath);
  try { fs.chmodSync(sshConfPath, 0o600); } catch {}

  const cleanRegion = cleanStr(region, 60);
  const cleanLabel = cleanStr(label, 80) || (cleanRegion ? `${cleanRegion} · ${accChk.value}` : `${cleanId} (${accChk.value})`);
  const resolvedExpire = cleanStr(keyExpireAt, 40) || parsedFile.keyExpireAt;
  const initPart = cleanStr(defaultPartition, 80);
  const cleanWorkDir = cleanStr(remoteWorkDir, 300) || '~/ame-jobs';
  const cleanWalltime = cleanStr(maxWalltime, 32) || '24:00:00';

  const newProfile = {
    id: cleanId,
    label: cleanLabel,
    region: cleanRegion,
    account: accChk.value,
    mode: 'ssh',
    sshHost: sshHostChk.value,
    defaultPartition: initPart || 'normal',
    remoteWorkDir: cleanWorkDir,
    maxWalltime: cleanWalltime,
    ...(resolvedExpire ? { keyExpireAt: resolvedExpire } : {}),
  };

  rawJson.profiles.push(newProfile);
  if (!rawJson.defaultProfile) rawJson.defaultProfile = cleanId;
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmpCfg = configPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpCfg, JSON.stringify(rawJson, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpCfg, configPath);

  // Immediately verify SSH connectivity and auto-detect default partition if not specified
  const chk = await execFn('ssh', [
    '-n', '-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', '-o', 'ControlPath=none', // fresh login, see updateSugonProfileKey
    sshHostChk.value,
    "echo AME_KEY_OK; sinfo -h -o '%P' 2>/dev/null | head -n 1",
  ], { timeoutMs: 14000 });
  const cleanOut = stripClusterBanner(chk.stdout || '');
  const verified = Boolean(chk.ok && /AME_KEY_OK/.test(cleanOut));
  const verifyErr = cleanStr(stripClusterBanner(chk.stderr || '').trim() || chk.error || 'SSH 验证未通过', 160);

  if (verified && !initPart) {
    const lines = cleanOut.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const idx = lines.findIndex((x) => /AME_KEY_OK/.test(x));
    const detectedPart = idx >= 0 && lines[idx + 1] ? lines[idx + 1].replace(/\*$/, '').trim() : '';
    if (detectedPart && /^[A-Za-z0-9._-]+$/.test(detectedPart)) {
      newProfile.defaultPartition = detectedPart;
      const tmpCfg2 = configPath + '.tmp-' + process.pid;
      fs.writeFileSync(tmpCfg2, JSON.stringify(rawJson, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmpCfg2, configPath);
    }
  }

  return {
    ok: verified,
    added: true,
    profileId: newProfile.id,
    label: newProfile.label,
    sshHost: newProfile.sshHost,
    defaultPartition: newProfile.defaultPartition,
    keyExpireAt: newProfile.keyExpireAt || '',
    verified,
    msg: verified
      ? `已添加超算入口「${newProfile.label}」并实测 SSH 免密通过（分区：${newProfile.defaultPartition}）`
      : `入口「${newProfile.label}」已写入配置，但 SSH 验证失败：${verifyErr}`,
  };
}

function parseEfileShareLink(rawInput = '', explicitCode = '') {
  const txt = String(rawInput || '').trim();
  const mUrl = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/efile\/(?:s\/w\/|#\/share\/)([A-Za-z0-9=_%+-]+)/i.exec(txt);
  if (!mUrl) return null;
  const hostPort = mUrl[1];
  const host = hostPort.split(':')[0];
  const scheme = /^http:\/\//i.test(mUrl[0]) ? 'http' : 'https';
  const origin = `${scheme}://${hostPort}`;
  const lockFileName = decodeURIComponent(mUrl[2]).replace(/[&?#].*$/, '');
  if (!lockFileName) return null;

  let code = cleanStr(explicitCode, 40);
  if (!code) {
    const mPwd = /[?&](?:pwd|code|shareCode)=([A-Za-z0-9]+)/i.exec(txt)
      || /(?:密码|提取码)[：:\s]*([A-Za-z0-9]{2,16})/.exec(txt);
    if (mPwd) code = mPwd[1];
  }
  return {
    origin,
    host,
    lockFileName,
    shareUrl: `${origin}/efile/s/w/${lockFileName}`,
    shareCode: code,
  };
}

function defaultEfileRequest(urlStr, { method = 'GET', cookies = '', timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: {
        ...(cookies ? { Cookie: cookies } : {}),
        Accept: 'application/json, text/plain, */*',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const setCookie = Array.isArray(res.headers['set-cookie'])
          ? res.headers['set-cookie'].map((c) => c.split(';')[0]).filter(Boolean)
          : [];
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ status: res.statusCode || 0, setCookie, body, json });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('请求 E-File 接口超时')); });
    req.on('error', reject);
    req.end();
  });
}

async function resolveEfileShareRayfile({ shareUrl = '', shareCode = '', requestFn = defaultEfileRequest } = {}) {
  const parsed = parseEfileShareLink(shareUrl, shareCode);
  if (!parsed) {
    return { ok: false, msg: '无法识别 E-File 分享链接（格式应类似 https://<host>:65014/efile/s/w/...）' };
  }
  const cookieMap = new Map();
  const absorb = (arr) => {
    for (const pair of (arr || [])) {
      const idx = pair.indexOf('=');
      if (idx > 0) cookieMap.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  };
  const cookieHeader = () => [...cookieMap.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  try {
    const rInfo = await requestFn(
      `${parsed.origin}/efile/share/fileinfo.action?lockFileName=${encodeURIComponent(parsed.lockFileName)}`,
      { method: 'GET', cookies: cookieHeader() }
    );
    absorb(rInfo.setCookie);
    const infoData = rInfo.json && rInfo.json.data;
    if (!rInfo.json || String(rInfo.json.code) !== '0' || !infoData || infoData.isValid === false) {
      return { ok: false, msg: (rInfo.json && rInfo.json.msg) || '分享链接已失效或不存在' };
    }

    if (parsed.shareCode) {
      const rCode = await requestFn(
        `${parsed.origin}/efile/share/code.action?shareCode=${encodeURIComponent(parsed.shareCode)}&lockFileName=${encodeURIComponent(parsed.lockFileName)}`,
        { method: 'GET', cookies: cookieHeader() }
      );
      absorb(rCode.setCookie);
      if (!rCode.json || String(rCode.json.code) !== '0' || rCode.json.data === false) {
        return { ok: false, msg: (rCode.json && rCode.json.msg) || '分享提取码校验失败' };
      }
    }

    const rList = await requestFn(
      `${parsed.origin}/efile/list.action?path=%2F&start=0&limit=10`,
      { method: 'GET', cookies: cookieHeader() }
    );
    absorb(rList.setCookie);
    const files = (rList.json && rList.json.data && Array.isArray(rList.json.data.fileList))
      ? rList.json.data.fileList
      : [];
    const first = files[0];
    if (!first || !first.path || !first.downloadPath) {
      return { ok: false, msg: '未能从分享链接读取到共享目录信息（请确认提取码是否正确）' };
    }

    const rTok = await requestFn(
      `${parsed.origin}/efile/getUserToken.action`,
      { method: 'POST', cookies: cookieHeader() }
    );
    absorb(rTok.setCookie);
    const tokData = rTok.json && rTok.json.data;
    if (!rTok.json || String(rTok.json.code) !== '0' || !tokData || !tokData.token) {
      return { ok: false, msg: (rTok.json && rTok.json.msg) || '未能从 E-File 获取快传令牌' };
    }

    let rfHost = parsed.host;
    if (tokData.raySyncServerUrl) {
      try { rfHost = new URL(tokData.raySyncServerUrl).hostname || rfHost; } catch {}
    }
    const rfPort = Math.trunc(Number(tokData.raySyncUdpPort) || 65012);
    const rfUser = cleanStr(tokData.clusterUserName || infoData.shareUser, 80);
    return {
      ok: true,
      rayfile: {
        host: rfHost,
        port: rfPort,
        user: rfUser,
        token: cleanStr(tokData.token, 200),
        shareRoot: cleanStr(first.downloadPath, 200).replace(/\/+$/, ''),
        remoteRoot: cleanStr(first.path, 300).replace(/\/+$/, ''),
        shareUrl: parsed.shareUrl,
        ...(parsed.shareCode ? { shareCode: parsed.shareCode } : {}),
        ...(first.expireTime ? { expireAt: cleanStr(first.expireTime, 40) } : {}),
      },
    };
  } catch (e) {
    return { ok: false, msg: `解析 E-File 分享链接失败：${cleanStr(e && e.message, 160)}` };
  }
}

async function updateSugonRayfile({
  profileId = '',
  action = 'save',
  shareUrl = '',
  shareCode = '',
  host = '',
  port = 0,
  user = '',
  token = '',
  shareRoot = '',
  remoteRoot = '',
  expireAt = '',
  configPath = DEFAULT_CONFIG_PATH,
  execFn = defaultExec,
  requestFn = defaultEfileRequest,
  fsExists = fs.existsSync,
} = {}) {
  const cfg = loadSugonConfig(configPath);
  if (!cfg) return { ok: false, msg: `未找到曙光超算配置文件 ${configPath}` };
  const prof = resolveSugonProfile(cfg, profileId);
  if (!prof) return { ok: false, msg: `未找到超算入口：${profileId || '(空)'}` };

  const rawJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const targetObj = Array.isArray(rawJson.profiles)
    ? rawJson.profiles.find((p) => p && (p.id === prof.id || p.sshHost === prof.sshHost))
    : rawJson;
  if (!targetObj) return { ok: false, msg: `配置中找不到入口 ${prof.id}` };

  if (action === 'clear') {
    delete targetObj.rayfile;
    const tmpCfg = configPath + '.tmp-' + process.pid;
    fs.writeFileSync(tmpCfg, JSON.stringify(rawJson, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmpCfg, configPath);
    return { ok: true, profileId: prof.id, label: prof.label, cleared: true, msg: `已清空 ${prof.label} 的快传配置` };
  }

  let nextRf = null;
  let fromShare = false;
  if (cleanStr(shareUrl, 400)) {
    const resolved = await resolveEfileShareRayfile({ shareUrl, shareCode, requestFn });
    if (!resolved.ok) return resolved;
    nextRf = {
      ...resolved.rayfile,
      ...(cleanStr(host, 160) ? { host: cleanStr(host, 160) } : {}),
      ...(Number(port) > 0 ? { port: Math.trunc(Number(port)) } : {}),
      ...(cleanStr(user, 80) ? { user: cleanStr(user, 80) } : {}),
      ...(cleanStr(shareRoot, 200) ? { shareRoot: cleanStr(shareRoot, 200).replace(/\/+$/, '') } : {}),
      ...(cleanStr(remoteRoot, 300) ? { remoteRoot: cleanStr(remoteRoot, 300).replace(/\/+$/, '') } : {}),
      ...(cleanStr(expireAt, 40) ? { expireAt: cleanStr(expireAt, 40) } : {}),
    };
    fromShare = true;
  } else {
    const prev = (targetObj.rayfile && typeof targetObj.rayfile === 'object') ? targetObj.rayfile : {};
    const merged = {
      host: cleanStr(host, 160) || cleanStr(prev.host, 160),
      port: Math.trunc(Number(port) || Number(prev.port) || 65012),
      user: cleanStr(user, 80) || cleanStr(prev.user, 80) || prof.account,
      token: cleanStr(token, 200) || cleanStr(prev.token, 200),
      shareRoot: (cleanStr(shareRoot, 200) || cleanStr(prev.shareRoot, 200)).replace(/\/+$/, ''),
      remoteRoot: (cleanStr(remoteRoot, 300) || cleanStr(prev.remoteRoot, 300)).replace(/\/+$/, ''),
      ...(cleanStr(expireAt, 40) || prev.expireAt ? { expireAt: cleanStr(expireAt, 40) || cleanStr(prev.expireAt, 40) } : {}),
      ...(prev.shareUrl ? { shareUrl: prev.shareUrl } : {}),
      ...(prev.shareCode ? { shareCode: prev.shareCode } : {}),
    };
    nextRf = normalizeRayfile(merged);
    if (!nextRf) {
      return { ok: false, msg: '快传配置不完整：请粘贴 E-File 分享链接，或手动填齐 host / port / user / token / shareRoot / remoteRoot' };
    }
  }

  targetObj.rayfile = nextRf;
  const tmpCfg = configPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpCfg, JSON.stringify(rawJson, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpCfg, configPath);

  // Verify connectivity via rayfile-c -o list if client binary exists
  const rfBin = cfg.rayfileBin || DEFAULT_RAYFILE_BIN;
  let verified = true;
  let verifyNote = '';
  if (fsExists(rfBin)) {
    const chk = await execFn(rfBin, [
      '-a', nextRf.host,
      '-P', String(nextRf.port),
      '-u', nextRf.user,
      '-w', nextRf.token,
      '-o', 'list',
      '-d', nextRf.shareRoot,
    ], { timeoutMs: 12000 });
    const outTxt = `${chk.stdout}\n${chk.stderr}`;
    if (chk.ok && !/Authentication error|Failed|Error:/i.test(outTxt)) {
      verified = true;
      verifyNote = 'rayfile-c 列表实测通过';
    } else if (!fromShare && /Authentication error/i.test(outTxt)) {
      // Legacy static share tokens (e.g. 5306a83256...) allow download even when list returns Authentication error
      verified = true;
      verifyNote = '配置已保存（旧式静态令牌跳过 list 校验，下载时生效）';
    } else {
      verified = false;
      verifyNote = cleanStr(outTxt.trim() || chk.error || 'rayfile-c 校验未通过', 160);
    }
  } else {
    verifyNote = '配置已保存（网关机未找到 rayfile-c 二进制，跳过在线校验）';
  }

  return {
    ok: verified,
    profileId: prof.id,
    label: prof.label,
    verified,
    rayfileSummary: summarizeRayfile(nextRf),
    msg: verified
      ? `已更新 ${prof.label} 快传配置（${nextRf.shareRoot} → ${nextRf.remoteRoot}${nextRf.expireAt ? `，有效期至 ${nextRf.expireAt.slice(0, 10)}` : ''}；${verifyNote}）`
      : `快传配置已写入，但实测失败：${verifyNote}`,
  };
}

// Mini-Slurm per-center slot caps in sugon.json. defaultMax -> top-level maxConcurrent (all centers);
// perProfile[id] -> that profile's own maxConcurrent. Empty / null / 0 removes the key (falls back);
// an omitted key is left unchanged.
async function updateSugonConcurrency({ defaultMax, perProfile = {}, configPath = DEFAULT_CONFIG_PATH } = {}) {
  if (!loadSugonConfig(configPath)) return { ok: false, msg: `未找到曙光超算配置文件 ${configPath}` };
  const parse = (v, what) => {
    if (v === null || v === '' || v === 0 || v === '0') return { clear: true };
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 256) return { error: `${what} 必须是 1–256 的整数（留空表示不单独设置）` };
    return { value: n };
  };
  const rawJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const list = Array.isArray(rawJson.profiles) ? rawJson.profiles : null;
  const apply = (obj, r) => { if (r.clear) delete obj.maxConcurrent; else obj.maxConcurrent = r.value; };
  const changes = [];
  const entries = Object.entries(perProfile && typeof perProfile === 'object' ? perProfile : {});
  // single-profile file: the top-level key is that profile's own cap; its explicit value wins over defaultMax
  const singleOwn = !list && entries.find(([, v]) => v !== null && v !== '' && v !== undefined);
  if (defaultMax !== undefined && !singleOwn) {
    const r = parse(defaultMax, '全部中心默认上限');
    if (r.error) return { ok: false, msg: r.error };
    apply(rawJson, r);
    changes.push(`默认 ${r.clear ? '清除' : r.value}`);
  }
  for (const [id, v] of entries) {
    const target = list ? list.find((p) => p && (p.id === id || p.sshHost === id)) : rawJson;
    if (!target) return { ok: false, msg: `配置中找不到入口 ${id}` };
    const r = parse(v, `${id} 的上限`);
    if (r.error) return { ok: false, msg: r.error };
    if (!list && !singleOwn) continue;
    apply(target, r);
    changes.push(`${id} ${r.clear ? '清除' : r.value}`);
  }
  const tmpCfg = configPath + '.tmp-' + process.pid;
  fs.writeFileSync(tmpCfg, JSON.stringify(rawJson, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpCfg, configPath);
  return { ok: true, msg: changes.length ? `已更新并发上限：${changes.join('，')}` : '并发上限无变化' };
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  DEFAULT_RAYFILE_BIN,
  stripClusterBanner,
  loadSugonConfig,
  resolveSugonProfile,
  computeKeyExpiryDays,
  isKeyAuthError,
  parseKeyExpireFromFilename,
  parseSugonKeyFilename,
  parseEfileShareLink,
  resolveEfileShareRayfile,
  buildRayfileDownloadPlan,
  parseSinfoPartitions,
  parseSqueueJobs,
  parseSacctFailures,
  parseSbatchJobId,
  buildSbatchScript,
  probeSugonStatus,
  scanSugonFailures,
  querySugonHistory,
  readSugonJobLogs,
  updateSugonProfileKey,
  addSugonProfile,
  updateSugonRayfile,
  updateSugonConcurrency,
  runSugonJob,
};
