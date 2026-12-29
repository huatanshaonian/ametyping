// Things made in sessions outside a tracked repository -- scripts, plots, notes -- so they can be found again.
// The daily summary asks each machine's agent to check the files its sessions wrote (agent/artifacts.js); what is
// not committed to a repository with a remote is listed here, and files up to maxBytes are copied to the NAS.
//   <dir>/index.json    [{ machine, path, sessions: [id], first, last (report dates), size, mtime, exists, sha, backed,
//                          repo: { root, remote, tracked } | null, note, checkedAt? }]
//   <dir>/files/<sha>   the copies, named by their sha256
//
// Hygiene (purely deterministic, no LLM):
//   - normKey deduplicates Windows slash/case variants of the same path
//   - isIgnored filters assistant private dirs, scratch/build dirs and user-configured ignore rules
//   - recheckMachine asks online agents for lightweight metadata-only status (maxBytes=0): files that have since been
//     committed to a remote git repo graduate out of the index; deleted files without a NAS copy are removed
//   - gcFiles deletes unreferenced sha copies from files/ while preserving copies referenced by index.json or reports
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonSafe, writeJsonAtomic, writeFileAtomic } = require('./lib/json-store');

const TIMEOUT_MS = 120e3;
const SHA_RE = /^[0-9a-f]{64}$/;
const REPORT_FILE_RE = /^(\d{4}-\d{2}-\d{2}|week-\d{4}-\d{2}-\d{2}|draft)\.json$/;
const DEFAULT_IGNORE = /[\\/](\.claude|\.codex|\.gemini|\.opencode|\.kiro|\.agy|appdata|tmp|temp|node_modules|__pycache__|\.git|\.pytest_cache|\.mypy_cache|\.venv|venv|scratch|_smoke|logs?|cache|dist|build)([\\/]|$)/i;
const ASSISTANT_CFG_IGNORE = /[\\/]\.config[\\/](claude|codex|opencode|gemini|kiro|agy)([\\/]|$)/i;
const RECHECK_BATCH = 80;
const AGENT_HYGIENE_VER = 2;
const DEFAULT_STALE_MS = 20 * 3600e3;
const DEFAULT_GC_MIN_AGE_MS = 10 * 60e3;

const isWinPath = (p) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
function normPath(p) {
  const s = String(p || '');
  if (!s) return '';
  if (isWinPath(s)) return s.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  return s.replace(/\/+/g, '/');
}
const normKey = (machine, filePath) => `${String(machine || '')}|${normPath(filePath)}`;
// Any file living inside any git repository (tracked, untracked, or local-only) is owned by that repo, not this index.
const isInGitRepo = (a) => Boolean(a && a.repo);

function compileIgnore(extra) {
  const rules = [];
  for (const raw of Array.isArray(extra) ? extra : []) {
    const s = String(raw || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!s) continue;
    rules.push({ raw: s, hasSlash: s.includes('/') });
  }
  return function isIgnored(filePath) {
    const p = String(filePath || '');
    if (!p) return true;
    if (DEFAULT_IGNORE.test(p) || ASSISTANT_CFG_IGNORE.test(p)) return true;
    if (!rules.length) return false;
    const low = p.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
    const segs = low.split('/').filter(Boolean);
    for (const r of rules) {
      if (r.hasSlash) {
        if (low === r.raw || low.startsWith(r.raw + '/') || low.includes('/' + r.raw + '/') || low.endsWith('/' + r.raw)) return true;
      } else if (segs.includes(r.raw)) {
        return true;
      }
    }
    return false;
  };
}

function mergeEntry(dst, src) {
  for (const id of src.sessions || src.sessionIds || []) {
    if (id && !dst.sessions.includes(id)) dst.sessions.push(id);
  }
  if (src.first && (!dst.first || src.first < dst.first)) dst.first = src.first;
  if (src.last && (!dst.last || src.last > dst.last)) dst.last = src.last;
  const srcNewer = (src.checkedAt || 0) > (dst.checkedAt || 0)
    || ((src.checkedAt || 0) === (dst.checkedAt || 0) && String(src.last || '') >= String(dst.last || ''));
  if (srcNewer) {
    if (src.path) dst.path = src.path;
    if (src.exists !== undefined && src.exists !== null) {
      dst.size = src.size; dst.mtime = src.mtime; dst.exists = src.exists; dst.repo = src.repo || null;
    }
    if (src.checkedAt) dst.checkedAt = src.checkedAt;
  } else {
    if ((dst.exists === undefined || dst.exists === null) && src.exists !== undefined && src.exists !== null) {
      dst.size = src.size; dst.mtime = src.mtime; dst.exists = src.exists; dst.repo = src.repo || null;
    }
  }
  if (src.sha && src.backed && (!dst.backed || srcNewer)) { dst.sha = src.sha; dst.backed = true; }
  if (src.note && (!dst.note || srcNewer)) dst.note = src.note;
  return dst;
}

function createArtifacts({ dir, machines, reportsDir = null, ignore = [], managedDirs = null, onChange = null, log = () => {} }) {
  const filesDir = path.join(dir, 'files');
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  const indexFile = path.join(dir, 'index.json');
  let index = readJsonSafe(indexFile, []);
  if (!Array.isArray(index)) index = [];
  const pending = new Map();                          // rid -> { machine, resolve, timer, results, want: Map sha -> [base64], off }
  const rechecking = new Set();                       // machines currently running a metadata recheck
  const onlineTriggered = new Set();                  // machines already given a startup catch-up recheck
  const isIgnored = compileIgnore(ignore);

  function loadManagedMap() {
    const byMachine = new Map();
    let list = [];
    try { list = typeof managedDirs === 'function' ? managedDirs() : (Array.isArray(managedDirs) ? managedDirs : []); }
    catch { return byMachine; }
    for (const d of Array.isArray(list) ? list : []) {
      if (!d || !d.machine || !d.path) continue;
      const root = normPath(d.path).replace(/\/+$/, '');
      // Guard against overly broad roots like "/" or "c:"
      if (!root || root.length <= 3) continue;
      if (!byMachine.has(d.machine)) byMachine.set(d.machine, []);
      byMachine.get(d.machine).push(root);
    }
    return byMachine;
  }
  function isManagedPath(machine, filePath, managedMap) {
    const roots = (managedMap || loadManagedMap()).get(machine);
    if (!roots || !roots.length) return false;
    const np = normPath(filePath);
    if (!np) return false;
    for (const root of roots) {
      if (np === root || np.startsWith(root + '/')) return true;
    }
    return false;
  }
  const isExcluded = (machine, filePath, managedMap) => isIgnored(filePath) || isManagedPath(machine, filePath, managedMap);

  const saveIndex = () => writeJsonAtomic(indexFile, index, { mode: 0o600 });
  const notifyChange = () => { if (typeof onChange === 'function') try { onChange(); } catch {} };
  const has = (sha) => SHA_RE.test(sha) && fs.existsSync(path.join(filesDir, sha));

  // ask a machine about files its sessions wrote: [{ id, ids?, path }] -> [{ id, path, ok, exists, size, mtime, repo, sha, backed }]
  // maxBytes <= 0 performs a lightweight metadata-only check with no file transfer; returns null when offline
  function check(machine, items, { maxBytes = 5e6 } = {}) {
    const m = machines.get(machine);
    if (!m || !m.online || !m.sockets || !m.sockets.size || !items.length) return Promise.resolve(null);
    const rid = crypto.randomBytes(12).toString('hex');
    const backup = +maxBytes > 0 ? { maxBytes: +maxBytes } : null;
    return new Promise((resolve) => {
      const p = { machine, resolve, results: null, want: new Map(), off: false, ver: 1 };
      p.timer = setTimeout(() => finish(rid), TIMEOUT_MS);
      pending.set(rid, p);
      try { [...m.sockets].pop().send(JSON.stringify({ t: 'art-check', rid, items, backup })); }
      catch { clearTimeout(p.timer); pending.delete(rid); resolve(null); }
    });
  }
  function finish(rid) {
    const p = pending.get(rid); if (!p) return;
    pending.delete(rid); clearTimeout(p.timer);
    if (p.off || p.results === null) { p.resolve(null); return; }
    // a copy counts only once it is on disk (a timeout leaves the rest un-backed)
    const out = p.results.map((r) => ({ ...r, backed: !!(r.sha && has(r.sha)) }));
    out.agentVer = p.ver || 1;
    p.resolve(out);
  }

  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  function fromAgent(m, d) {
    const p = pending.get(d.rid);
    if (!p || p.machine !== m.name) return;
    if (d.t === 'art-res') {
      if (d.off || d.error) { p.off = true; finish(d.rid); return; }
      p.ver = Number.isFinite(+d.v) && +d.v > 0 ? +d.v : 1;
      p.results = (Array.isArray(d.items) ? d.items : []).slice(0, 300).map((r) => ({
        id: str(r.id, 80), path: str(r.path, 1000), ok: r.ok === true, why: str(r.why, 60), exists: r.exists === true,
        size: +r.size || 0, mtime: +r.mtime || 0, sha: SHA_RE.test(r.sha) ? r.sha : '',
        repo: r.repo && typeof r.repo === 'object' ? { root: str(r.repo.root, 1000), remote: str(r.repo.remote, 300), tracked: r.repo.tracked === true ? true : r.repo.tracked === false ? false : null, ignored: r.repo.ignored === true } : null,
      }));
      for (const r of p.results) if (r.sha && d.items.find((x) => x.sha === r.sha && x.backed) && !has(r.sha)) p.want.set(r.sha, []);
      if (!p.want.size) finish(d.rid);
    } else if (d.t === 'art-chunk' && p.want.has(d.sha) && typeof d.data === 'string') {
      const parts = p.want.get(d.sha);
      parts.push(d.data);
      if (parts.reduce((n, s) => n + s.length, 0) > 30e6) { p.want.delete(d.sha); }      // more than promised: drop it
      else if (d.last) {
        const buf = Buffer.concat(parts.map((s) => Buffer.from(s, 'base64')));
        p.want.delete(d.sha);
        if (crypto.createHash('sha256').update(buf).digest('hex') === d.sha) writeFileAtomic(path.join(filesDir, d.sha), buf, { mode: 0o600 });
        else log(`产出物副本校验失败：${m.name} ${d.sha.slice(0, 12)}`);
      }
      if (!p.want.size && p.results) finish(d.rid);
    }
  }

  // a report's artifacts go into the index (one entry per normalized machine + path; the latest facts win)
  function record(date, items) {
    const now = Date.now();
    let changed = false;
    const managedMap = loadManagedMap();
    const byKey = new Map(index.map((e) => [normKey(e.machine, e.path), e]));
    for (const a of items || []) {
      if (!a || !a.machine || !a.path) continue;
      if (isExcluded(a.machine, a.path, managedMap) || isInGitRepo(a)) continue;
      const k = normKey(a.machine, a.path);
      let e = byKey.get(k);
      if (!e) {
        e = { machine: a.machine, path: a.path, sessions: [], first: date };
        index.push(e);
        byKey.set(k, e);
      } else {
        e.path = a.path;
      }
      for (const id of a.sessionIds || a.sessions || []) if (id && !e.sessions.includes(id)) e.sessions.push(id);
      if (!e.first || date < e.first) e.first = date;
      if (!e.last || date > e.last) e.last = date;
      if (!a.unchecked) Object.assign(e, { size: a.size, mtime: a.mtime, exists: a.exists, repo: a.repo || null, checkedAt: now, checkedVer: a.agentVer || AGENT_HYGIENE_VER });
      if (a.sha && a.backed) Object.assign(e, { sha: a.sha, backed: true });
      if (a.note) e.note = a.note;
      changed = true;
    }
    if (changed) { saveIndex(); notifyChange(); }
  }

  // Deterministic local cleanup: deduplicate Windows slash/case variants, drop ignored / project-managed dirs,
  // any git-repo entries, and deleted entries without a NAS copy. No network I/O.
  function pruneLocal() {
    const out = [];
    const byKey = new Map();
    const managedMap = loadManagedMap();
    const res = { deduped: 0, ignored: 0, managed: 0, graduated: 0, removedGone: 0, totalBefore: index.length, totalAfter: 0 };
    for (const raw of index) {
      if (!raw || !raw.machine || !raw.path) { res.ignored++; continue; }
      if (isIgnored(raw.path)) { res.ignored++; continue; }
      if (isManagedPath(raw.machine, raw.path, managedMap)) { res.managed++; continue; }
      if (isInGitRepo(raw)) { res.graduated++; continue; }
      if (raw.exists === false && !(raw.backed && raw.sha && has(raw.sha))) { res.removedGone++; continue; }
      const k = normKey(raw.machine, raw.path);
      const prev = byKey.get(k);
      if (prev) {
        mergeEntry(prev, raw);
        res.deduped++;
      } else {
        const copy = { ...raw, sessions: Array.isArray(raw.sessions) ? [...new Set(raw.sessions.filter(Boolean))] : [] };
        if (copy.backed && (!copy.sha || !has(copy.sha))) copy.backed = false;
        out.push(copy);
        byKey.set(k, copy);
      }
    }
    // Merging may promote newer metadata that makes an entry eligible for graduation/removal.
    const final = [];
    for (const e of out) {
      if (isInGitRepo(e)) { res.graduated++; continue; }
      if (e.exists === false && !e.backed) { res.removedGone++; continue; }
      final.push(e);
    }
    res.totalAfter = final.length;
    const changed = res.deduped > 0 || res.ignored > 0 || res.managed > 0 || res.graduated > 0 || res.removedGone > 0 || final.length !== index.length;
    if (changed) {
      index = final;
      saveIndex();
      notifyChange();
    }
    return res;
  }

  // Ask an online machine's agent for lightweight metadata-only status on stored entries (no file bytes transferred).
  // Entries that are now committed in a remote git repo graduate out; deleted files that were git-tracked (e.g.
  // removed worktrees) or have no NAS copy are removed; deleted untracked/no-repo files with a NAS copy stay marked gone.
  async function recheckMachine(machine, { maxItems = 150, onlyStaleMs = DEFAULT_STALE_MS, onlyUnchecked = false, minVer = AGENT_HYGIENE_VER, all = false } = {}) {
    const res = { machine, checked: 0, graduated: 0, removedGone: 0, markedGone: 0, removedSecret: 0, skipped: 0, offline: false, agentVer: 0 };
    const m = machines.get(machine);
    if (!m || !m.online || !m.sockets || !m.sockets.size) { res.offline = true; return res; }
    if (rechecking.has(machine)) return res;
    rechecking.add(machine);
    try {
      const now = Date.now();
      const prio = (e) => (e.repo && !e.repo.remote ? 0 : e.repo && e.repo.tracked === false ? 1 : !e.checkedAt ? 2 : 3);
      const needsCheck = (e) => (onlyUnchecked
        ? (!e.checkedAt || (e.checkedVer || 0) < minVer)
        : (!e.checkedAt || (e.checkedVer || 0) < minVer || now - e.checkedAt >= onlyStaleMs));
      const candidates = index
        .filter((e) => e.machine === machine && needsCheck(e))
        .sort((a, b) => prio(a) - prio(b) || (a.checkedAt || 0) - (b.checkedAt || 0));
      const todo = all ? candidates : candidates.slice(0, maxItems);
      if (!todo.length) return res;

      for (let off = 0; off < todo.length; off += RECHECK_BATCH) {
        const chunk = todo.slice(off, off + RECHECK_BATCH);
        const payload = chunk.map((e) => ({ id: (e.sessions && e.sessions[0]) || '', ids: e.sessions || [], path: e.path }));
        const reply = await check(machine, payload, { maxBytes: 0 });
        if (!reply) { res.offline = true; break; }
        const ver = reply.agentVer || 1;
        res.agentVer = Math.max(res.agentVer, ver);
        const byPath = new Map(reply.map((r) => [normPath(r.path), r]));
        const ts = Date.now();
        const toRemove = new Set();
        let dirty = false;
        for (const e of chunk) {
          const r = byPath.get(normPath(e.path));
          if (!r) continue;
          res.checked++;
          e.checkedAt = ts;
          e.checkedVer = ver;
          dirty = true;
          if (!r.ok) {
            if (r.why === 'secret') { toRemove.add(e); res.removedSecret++; }
            else res.skipped++;
            continue;
          }
          if (!r.exists) {
            e.exists = false;
            const wasTracked = Boolean(e.repo && e.repo.tracked === true);
            if (wasTracked || !(e.backed && e.sha && has(e.sha))) { toRemove.add(e); res.removedGone++; }
            else res.markedGone++;
            continue;
          }
          e.exists = true;
          e.size = r.size;
          e.mtime = r.mtime;
          e.repo = r.repo ? { root: r.repo.root, remote: r.repo.remote, tracked: r.repo.tracked } : null;
          if (isInGitRepo(e)) { toRemove.add(e); res.graduated++; }
        }
        if (toRemove.size) index = index.filter((e) => !toRemove.has(e));
        if (dirty || toRemove.size) { saveIndex(); notifyChange(); }
        // Don't waste work scanning hundreds of legacy worktree entries with an outdated agent
        if (ver < minVer) break;
      }
      return res;
    } finally {
      rechecking.delete(machine);
    }
  }

  // Delete sha copies in files/ that are referenced neither by index.json nor by any saved daily/weekly report.
  function gcFiles({ minAgeMs = DEFAULT_GC_MIN_AGE_MS } = {}) {
    const res = { checked: 0, deleted: 0, freedBytes: 0, skipped: false };
    const live = new Set();
    for (const e of index) if (e && SHA_RE.test(e.sha)) live.add(e.sha);
    if (reportsDir && fs.existsSync(reportsDir)) {
      let names;
      try { names = fs.readdirSync(reportsDir); }
      catch { res.skipped = true; return res; }
      for (const n of names) {
        if (!REPORT_FILE_RE.test(n)) continue;
        const r = readJsonSafe(path.join(reportsDir, n), null);
        if (!r || typeof r !== 'object') { res.skipped = true; return res; }
        for (const a of r.artifacts || []) if (a && SHA_RE.test(a.sha)) live.add(a.sha);
      }
    }
    let files;
    try { files = fs.readdirSync(filesDir); } catch { return res; }
    const now = Date.now();
    for (const name of files) {
      if (!SHA_RE.test(name)) continue;
      res.checked++;
      if (live.has(name)) continue;
      const fp = path.join(filesDir, name);
      try {
        const st = fs.statSync(fp);
        if (now - st.mtimeMs < minAgeMs) continue;
        fs.unlinkSync(fp);
        res.deleted++;
        res.freedBytes += st.size;
      } catch {}
    }
    return res;
  }

  // Full deterministic maintenance pass: local prune -> online agent metadata recheck -> orphan copy GC.
  async function maintain({ recheck = true, gc = true, batchPerMachine = 150, onlyStaleMs = DEFAULT_STALE_MS, all = false, minAgeMs = DEFAULT_GC_MIN_AGE_MS } = {}) {
    const local = pruneLocal();
    const rechecked = [];
    if (recheck) {
      const names = [...new Set(index.map((e) => e.machine))];
      for (const name of names) {
        const m = machines.get(name);
        if (!m || !m.online || !m.sockets || !m.sockets.size) continue;
        rechecked.push(await recheckMachine(name, { maxItems: batchPerMachine, onlyStaleMs, all }));
      }
    }
    const gcRes = gc ? gcFiles({ minAgeMs }) : { checked: 0, deleted: 0, freedBytes: 0, skipped: true };
    const grad = local.graduated + rechecked.reduce((n, r) => n + r.graduated, 0);
    const gone = local.removedGone + rechecked.reduce((n, r) => n + r.removedGone, 0);
    const sec = rechecked.reduce((n, r) => n + r.removedSecret, 0);
    const changed = local.deduped + local.ignored + local.managed + grad + gone + sec + gcRes.deleted;
    if (changed > 0) {
      log(`产出物自洁完成：去重 ${local.deduped}、忽略 ${local.ignored + sec}、项目纳管 ${local.managed}、Git 仓库退表 ${grad}、清理已删 ${gone}、回收副本 ${gcRes.deleted} 个（${(gcRes.freedBytes / 1048576).toFixed(2)} MB），剩余 ${index.length} 条`);
    }
    return { local, rechecked, gc: gcRes, total: index.length };
  }

  // When a machine comes online, catch up any legacy unchecked or pre-v2 entries (non-blocking).
  // If interrupted mid-way or answered by an outdated agent (v < 2), allow a retry after the agent reconnects/updates.
  function onMachineOnline(machine, { delayMs = 10e3 } = {}) {
    if (!machine || onlineTriggered.has(machine)) return false;
    const hasPending = index.some((e) => e.machine === machine && (!e.checkedAt || (e.checkedVer || 0) < AGENT_HYGIENE_VER));
    if (!hasPending) return false;
    onlineTriggered.add(machine);
    const run = () => {
      recheckMachine(machine, { onlyUnchecked: true, minVer: AGENT_HYGIENE_VER, all: true })
        .then((r) => {
          if (r.offline || (r.checked > 0 && r.agentVer < AGENT_HYGIENE_VER)) {
            onlineTriggered.delete(machine);
          }
          const gcRes = gcFiles();
          const cleaned = r.graduated + r.removedGone + r.removedSecret + gcRes.deleted;
          if (cleaned > 0 || r.checked > 0) {
            log(`产出物上线复检（${machine}，agent v${r.agentVer || '?'}）：复检 ${r.checked}、已入库退表 ${r.graduated}、清理已删 ${r.removedGone}、保留已删副本 ${r.markedGone}、回收副本 ${gcRes.deleted} 个${r.offline ? '（中断待续）' : ''}`);
          }
        })
        .catch(() => { onlineTriggered.delete(machine); });
    };
    if (delayMs > 0) { const t = setTimeout(run, delayMs); if (t.unref) t.unref(); }
    else run();
    return true;
  }

  function stats() {
    let backed = 0, gone = 0, unchecked = 0, localRepo = 0, untracked = 0, noRepo = 0;
    for (const e of index) {
      if (e.backed) backed++;
      if (e.exists === false) gone++;
      else if (e.exists === null || e.exists === undefined) unchecked++;
      else if (!e.repo) noRepo++;
      else if (!e.repo.remote) localRepo++;
      else if (e.repo.tracked === false) untracked++;
    }
    return { total: index.length, backed, gone, unchecked, localRepo, untracked, noRepo };
  }

  const list = () => index;
  const fileOf = (sha) => (has(sha) ? path.join(filesDir, sha) : null);
  return { check, fromAgent, record, list, fileOf, isIgnored, isExcluded, normKey, pruneLocal, recheckMachine, gcFiles, maintain, onMachineOnline, stats };
}

module.exports = { createArtifacts, DEFAULT_IGNORE, normPath, normKey };
