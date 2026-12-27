// 设备更新 & 一键配置: every computer's agent version, the update after a deploy pushed over the agent's own
// connection (no SSH), and its coding agents pointed at Magpie with a gateway key of its own.
//   the bundle   <dataDir>/fleet/bundle/{manifest.json, files/...}: what an agent machine runs at the deployed commit,
//                put there by remote/deploy/deploy.js (manifest: { commit, files: { path: blob }, headless: [paths],
//                known: [every blob id these paths ever had] -- a file with another id was edited on that machine)
//   agent -> server  fleet-version { mode, commit, auto, why, last, control, magpieKey, clientReconcile, harnesses, proxy }   on connecting
//                    fleet-have / fleet-ack / fleet-result / agent-config-result / harness-result  answers (by rid)
//   server -> agent  fleet-check { files } -> fleet-files { items } ... -> fleet-apply { commit, mode, files, headless }
//                    agent-config { gateway, key?, models, manageModels, targets, proxy, template, reconcile }
//                    harness-run { id, action: install|update, proxy }   Claude Code / Codex / OpenCode / Antigravity
// Harnesses: Claude Code and OpenCode use Magpie on the LAN (no proxy); Codex keeps its ChatGPT sign-in and goes through
// the computer's proxy (per computer, else settings.proxy), as do the downloads of an install or update.
// The update goes out by itself (settings.auto) when the bundle changes and when a machine behind it connects -- once
// a commit and machine: a failure waits for 「更新」 in the panel. A machine whose agent says it is a development copy
// (agent/fleet.js: several worktrees, a branch, uncommitted changes, "autoUpdate": false) is never updated.
//   GET  /api/fleet                         the picture
//   POST /api/fleet/settings   (code)       { auto, gateway, models }
//   POST /api/fleet/update     (code)       { machine, force }      force: also over files edited on that machine
//   POST /api/fleet/configure  (code)       { machine, targets, reissue, proxy }
//   POST /api/fleet/harness    (code)       { machine | '*', id | '*', action }   '*': every installed one, one after
//                                           another on a computer (all computers at once); answers at once, the
//                                           outcome comes with the 'fleet' broadcast
//   POST /api/fleet/check      (code)       the daily harness check now
//   POST /api/fleet/netprobe   (code)       { machine }  that computer looks again for its way out
// The daily harness check (settings.daily { on, at: 'HH:MM' }, before the daily report at 04:30): the newest version of
// each harness and what changed (releases.js), then every online computer that allows it updates what it has behind
// that -- on Windows not a harness with a session open there (its files are in use); never one set off in the panel.
// What happened goes into the next daily report (digest()), the major changes marked.
// A computer's proxy: set for it in the panel, else the one its agent found works (harness.js detectNet), else the default.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { createMagpieKeys } = require('./magpie-keys');
const { portable } = require('../../agent/client-template');
const skillPackage = require('../../agent/skill-package');
const { isDeepStrictEqual } = require('node:util');
const { planClientModels, WINDOSE_MODELS } = require('./client-models');
const { createReleases, cmp } = require('./releases');
const { createEgress } = require('../egress');
const { readJsonSafe, writeJsonAtomic } = require('../lib/json-store');
const { DEFAULT_POLICY, normalizePolicy, policyHash, effectivePolicyHash, cleanMachineNotes, cleanTrustedDirs, TARGETS: PERM_TARGETS } = require('../../agent/permissions-sync');

// an OpenCode configuration to hand out: the Magpie provider with its models; the key only as a {file:...} reference
function validTemplate(t) {
  const m = t && typeof t === 'object' && !Array.isArray(t) && t.providers && t.providers.magpie;
  if (!m || typeof m !== 'object' || !m.models || typeof m.models !== 'object' || Array.isArray(m.models)) return false;
  const k = m.settings && m.settings.apiKey;
  return k === undefined || (typeof k === 'string' && /^\{file:[^}]+\}$/.test(k));
}
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const TARGETS = ['claude', 'opencode', 'codex'];
const KEYED = ['claude', 'opencode'];                 // (use the computer's Magpie key; Codex only gets the proxy)
const HARNESSES = ['claude', 'codex', 'opencode', 'agy'];
const PROXY = /^https?:\/\/[^\s'"\\]+$/;
const BATCH = 1.5 * 1024 * 1024;
const str = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : '');
const REACH = ['openai', 'npm', 'github', 'claude', 'agy'];
const reachOf = (r) => Object.fromEntries(REACH.map((k) => [k, !!(r && r[k] === true)]));
const toolOf = (id) => (/^(codex|opencode|agy|kiro):/.exec(String(id)) || [, 'claude'])[1];

function createFleet({ dataDir, machines, control = false, audit = () => {}, onChange = () => {}, log = () => {},
  magpieConfig = {}, magpieKeys = createMagpieKeys({ config: magpieConfig }), models = () => [], authAgent = null,
  getSkills = () => [],
  templateFile = path.join(__dirname, '..', '..', 'public', 'downloads', 'opencode-magpie.json'),
  replyTimeoutMs = 60e3, applyTimeoutMs = 15 * 60e3, harnessTimeoutMs = 17 * 60e3, backTimeoutMs = 5 * 60e3, tickMs = 60e3,
  egressProxies = [], aiAsk = null, releases = null, now = () => Date.now(), dailyGraceMs = 15 * 60e3 }) {
  // (the daily check waits until the server has been up this long: a throwaway test server -- remote/test/run.js stops
  // each test within 10 minutes -- never makes its agents update the harnesses installed on the computer running it)
  const startedAt = now();
  const dir = path.join(dataDir, 'fleet'), bundleDir = path.join(dir, 'bundle'), stateFile = path.join(dir, 'state.json');
  // net: { machine: { proxy } }; harness: { machine: { id: { action, status, msg, before, after, notes, log, at } } }
  // harnessLog: [{ at, machine, id, action, before, after, ok, msg, by }] (newest first); daily: { date, at, msg }
  let state = { settings: { auto: true, gateway: '', models: {}, proxy: '', daily: { on: true, at: '03:40' }, harnessOff: {}, permissions: normalizePolicy(DEFAULT_POLICY) },
    keys: {}, runs: {}, net: {}, harness: {}, synced: {}, permissions: {}, harnessLog: [], daily: null,
    // the client configuration: rev goes up with each change (saved in the panel, or following Magpie); applied: the
    // rev each computer last got; missing: models Magpie stopped offering, since when; log: what changed (newest first)
    client: { rev: 0, applied: {}, missing: {}, log: [] } };
  const loaded = readJsonSafe(stateFile);
  if (loaded && typeof loaded === 'object') state = { ...state, ...loaded, settings: { ...state.settings, ...(loaded.settings || {}) } };
  for (const k of ['net', 'harness', 'synced', 'permissions', 'machinePermNotes', 'machineTrustedDirs']) if (!state[k] || typeof state[k] !== 'object') state[k] = {};
  state.settings.permissions = normalizePolicy(state.settings.permissions);
  const notesOf = (name) => cleanMachineNotes(state.machinePermNotes[name]);
  const dirsOf = (name) => cleanTrustedDirs(state.machineTrustedDirs[name]);
  if (!Array.isArray(state.harnessLog)) state.harnessLog = [];
  if (!state.settings.models || typeof state.settings.models !== 'object') state.settings.models = {};
  if (!state.settings.daily || typeof state.settings.daily !== 'object') state.settings.daily = { on: true, at: '03:40' };
  if (!state.settings.harnessOff || typeof state.settings.harnessOff !== 'object') state.settings.harnessOff = {};
  delete state.settings.models.codex;                  // (Codex is not pointed at Magpie any more)
  const rel = releases || createReleases({ dataDir, ask: (...a) => (aiAsk ? aiAsk(...a) : Promise.reject(new Error('AI 没启用'))), log, now,
    egress: Array.isArray(egressProxies) && egressProxies.length ? createEgress({ proxies: egressProxies, log }) : null });
  // set for the computer > found by its agent > the default; with where it came from
  function netOf(name) {
    const set = state.net[name] && state.net[name].proxy;
    if (set) return { proxy: set, source: '为这台电脑设置的' };
    const ws = socketOf(name), d = ws && ws.fleet && ws.fleet.net;
    if (d && d.recommended) return { proxy: d.recommended, source: '自动检测：' + (d.recommendedSource || '') };
    if (d && d.needProxy === false) return { proxy: '', source: '自动检测：直连就能到' };
    return { proxy: state.settings.proxy || '', source: state.settings.proxy ? '默认代理' : '' };
  }
  const proxyOf = (name) => netOf(name).proxy;
  if (!state.settings.gateway) {
    try { const t = JSON.parse(fs.readFileSync(templateFile, 'utf8')); state.settings.gateway = String(t.providers.magpie.settings.baseURL || '').replace(/\/v1\/?$/, ''); } catch {}
  }
  function save() {
    writeJsonAtomic(stateFile, state, { indent: 2, mode: 0o600 });
  }
  // Optional first-boot selection before any sockets connect. An explicit panel choice always wins.
  if (state.settings.clientSource === undefined) {
    const initial = readJsonSafe(path.join(dir, 'client-source.json'))?.machine;
    state.settings.clientSource = initial && NAME.test(initial) ? initial : '';
  }
  // Migrate an unconfigured Windose installation once. A later explicit clear must survive restarts.
  if (control && state.settings.gateway === 'https://magapi.huatan.org' && !client().modelsManaged &&
      !Object.keys(state.settings.models).length) {
    state.settings.models = { ...WINDOSE_MODELS };
    state.settings.pinOpus = true;
    const c = client();
    c.modelsManaged = true;
    c.rev++;
    c.log = [{ at: now(), by: 'init', changes: ['初始化 Claude 四项映射，锁定 Opus 5.5'] }, ...c.log].slice(0, 30);
    save();
  }
  let manifest = null, manifestAt = 0, known = new Set();
  function bundle() {
    let st; try { st = fs.statSync(path.join(bundleDir, 'manifest.json')); } catch { manifest = null; return null; }
    if (st.mtimeMs !== manifestAt) {
      manifestAt = st.mtimeMs;
      try {
        const m = JSON.parse(fs.readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'));
        if (!/^[0-9a-f]{40}$/.test(m.commit) || !m.files) throw new Error('manifest.json 格式不对');
        manifest = m; known = new Set(m.known || []);
      } catch (e) { manifest = null; log('更新包读不了：' + e.message); }
    }
    return manifest;
  }

  // ---- talking to one agent socket: a request and its answer by rid ----
  const pending = new Map();
  function ask(ws, msg, want, timeoutMs = replyTimeoutMs) {
    const rid = 'fl-' + crypto.randomBytes(8).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(rid); resolve({ ok: false, msg: '等这台电脑回答超时' }); }, timeoutMs);
      if (timer.unref) timer.unref();
      pending.set(rid, { ws, want, done: (d) => { clearTimeout(timer); pending.delete(rid); resolve(d); } });
      try { ws.send(JSON.stringify({ ...msg, rid })); } catch { pending.get(rid).done({ ok: false, msg: '发送失败（连接断了）' }); }
    });
  }
  const socketOf = (name) => { const m = machines.get(name); return m && m.sockets && [...m.sockets].reverse().find((s) => s.readyState === 1 && s.fleet) || null; };

  // ---- the update of one machine ----
  const running = new Set();
  function setRun(name, r) { state.runs[name] = { ...r, at: new Date().toISOString() }; try { save(); } catch {} onChange(); }
  async function update(name, { force = false, by = 'auto' } = {}) {
    const b = bundle();
    if (!b) return { ok: false, msg: 'NAS 上还没有更新包：先运行一次 deploy（remote/deploy/deploy.js）' };
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, msg: machines.get(name) && machines.get(name).online ? '这台电脑的 agent 版本太旧，不会自动更新：这一次用 deploy.js --ssh-agents 更新它' : '这台电脑不在线' };
    if (!v.control) return { ok: false, msg: '这台电脑没开远程控制（agent.json "control": true），不能远程更新' };
    if (!v.auto) return { ok: false, msg: v.why || '这台电脑不自动更新' };
    if (v.commit === b.commit) return { ok: true, msg: '已经是这个版本' };
    if (running.has(name)) return { ok: false, msg: '正在更新' };
    running.add(name);
    const run = { commit: b.commit, from: v.commit || '', by }, id = 'run-' + crypto.randomBytes(6).toString('hex');
    try {
      setRun(name, { ...run, status: 'running', msg: '检查文件' });
      let r;
      if (v.mode === 'git') {
        const gb = b.gitBundle && typeof b.gitBundle.file === 'string' && fs.existsSync(path.join(bundleDir, path.basename(b.gitBundle.file)))
          ? { path: '/api/fleet/bundle', sha256: str(b.gitBundle.sha256, 64), size: +b.gitBundle.size || 0 } : undefined;
        setRun(name, { ...run, status: 'running', msg: gb ? '从 NAS 拉取更新' : 'git pull' });
        r = await ask(ws, { t: 'fleet-apply', run: id, mode: 'git', commit: b.commit, ...(gb ? { gitBundle: gb } : {}) }, 'fleet-result', applyTimeoutMs);
      } else {
        const have = await ask(ws, { t: 'fleet-check', files: b.files }, 'fleet-have');
        if (!have.have) { setRun(name, { ...run, status: 'failed', msg: have.msg || '没拿到这台电脑的文件清单' }); return { ok: false, msg: have.msg }; }
        const changed = Object.keys(b.files).filter((p) => have.have[p] !== b.files[p]);
        const local = changed.filter((p) => have.have[p] && !known.has(have.have[p]));
        if (local.length && !force) {
          const msg = `有 ${local.length} 个文件在这台电脑上被直接改过（git 里没有这个版本）：${local.slice(0, 5).join('、')}${local.length > 5 ? ' …' : ''}`;
          setRun(name, { ...run, status: 'blocked', msg, local: local.slice(0, 50) });
          return { ok: false, msg };
        }
        let batch = [], size = 0, sent = 0;
        const flush = async () => {
          if (!batch.length) return true;
          const a = await ask(ws, { t: 'fleet-files', run: id, items: batch }, 'fleet-ack');
          batch = []; size = 0;
          if (a.n == null) { setRun(name, { ...run, status: 'failed', msg: a.msg || '传文件失败' }); return false; }
          setRun(name, { ...run, status: 'running', msg: `传文件 ${sent}/${changed.length}` });
          return true;
        };
        for (const p of changed) {
          const buf = fs.readFileSync(path.join(bundleDir, 'files', p));
          if (size && size + buf.length > BATCH && !(await flush())) return { ok: false, msg: state.runs[name].msg };
          batch.push({ path: p, blob: b.files[p], b64: buf.toString('base64') }); size += buf.length; sent++;
        }
        if (!(await flush())) return { ok: false, msg: state.runs[name].msg };
        setRun(name, { ...run, status: 'running', msg: '写入' });
        r = await ask(ws, { t: 'fleet-apply', run: id, mode: 'files', commit: b.commit, files: changed,
          headless: changed.some((p) => (b.headless || []).includes(p)) }, 'fleet-result', applyTimeoutMs);
      }
      if (!r.ok) { setRun(name, { ...run, status: 'failed', msg: r.msg || '更新失败' }); return { ok: false, msg: r.msg }; }
      if (!r.restart) { setRun(name, { ...run, status: 'ok', msg: r.msg || '完成', notes: r.notes }); return { ok: true, msg: r.msg }; }
      setRun(name, { ...run, status: 'restarting', msg: 'agent 正在重启，等它连回来', notes: r.notes });
      const t = setTimeout(() => {
        const cur = state.runs[name];
        if (cur && cur.status === 'restarting' && cur.commit === b.commit) setRun(name, { ...cur, status: 'failed', msg: `重启后 ${Math.round(backTimeoutMs / 60e3)} 分钟没连回来（看那台电脑的 agent）` });
      }, backTimeoutMs);
      if (t.unref) t.unref();
      audit('fleet-update', name, b.commit.slice(0, 7), by);
      return { ok: true, msg: '已写入，agent 正在重启' };
    } catch (e) {
      setRun(name, { ...run, status: 'failed', msg: '更新出错：' + e.message });     // (e.g. the bundle replaced by a deploy meanwhile)
      return { ok: false, msg: e.message };
    } finally { running.delete(name); }
  }

  // the update by itself: once per machine and commit; also auto-syncs Hooks/MCP & Skills when behind
  const syncing = new Set();
  function skillsSnapshot(want = null) {
    const all = getSkills(want) || [];
    const items = all.filter((s) => s && (!want || want.has(s.name)))
      .map((s) => s.files ? s : skillPackage.pack(s.name, [['SKILL.md', Buffer.from(s.raw)]]))
      .sort((a, b) => a.name.localeCompare(b.name));
    const hash = skillPackage.digest(JSON.stringify(items.map((s) => [s.name, s.hash])));
    return { items, hash };
  }

  async function autoSyncMachine(name, { by = 'auto' } = {}) {
    if (syncing.has(name) || running.has(name)) return { ok: false, skipped: 'busy' };
    const b = bundle(), ws = socketOf(name), v = ws && ws.fleet;
    const permPolicy = normalizePolicy(state.settings.permissions);
    const wantPerms = permPolicy.autoSync === true;
    if (!control || (!state.settings.auto && !wantPerms) || !ws || !v || !v.control) return { ok: false, skipped: 'ineligible' };

    // 1) If agent code itself needs an auto-update, do that first; after restart it will reconnect and sync hooks/skills/permissions.
    if (state.settings.auto && b && v.auto && v.commit !== b.commit) {
      const last = state.runs[name];
      if (!last || last.commit !== b.commit) {
        update(name, { by: 'auto' }).catch((e) => log('自动更新 ' + name + ' 出错：' + e.message));
        return { ok: true, action: 'agent-update' };
      }
    }

    // 2) Agent is up-to-date (or dev checkout skipping code update): catch up Skills, Hooks/MCP & opted-in Permissions by fingerprint.
    syncing.add(name);
    try {
      const prev = (state.synced[name] && typeof state.synced[name] === 'object') ? state.synced[name] : {};
      const next = { ...prev };
      let changed = false;
      const doneParts = [];
      let skillError = '';

      if (state.settings.auto) {
        const snap = skillsSnapshot();
        if (snap.items.length && next.skillsHash !== snap.hash) {
          const sr = await syncSkillsOne(name, snap.items);
          if (sr && sr.ok) {
            next.skillsHash = snap.hash;
            changed = true;
            doneParts.push(`Skills(${snap.items.length})`);
          } else {
            skillError = sr.msg;
            delete next.skillsHash;
            log('Skill 自动同步失败 ' + name + '：' + skillError);
          }
        }

        const targetCommit = (b && b.commit) || v.commit || '';
        const hasMissingHook = Array.isArray(v.hooks) && v.hooks.some((h) => h && h.present && !h.installed);
        if ((targetCommit && next.hooksCommit !== targetCommit) || hasMissingHook) {
          const hr = await syncHooksOne(name);
          if (hr && hr.ok) {
            if (targetCommit) next.hooksCommit = targetCommit;
            changed = true;
            doneParts.push('Hook/MCP');
          }
        }
      }

      if (wantPerms) {
        const pHash = effectivePolicyHash(permPolicy, notesOf(name), dirsOf(name));
        if (next.permissionsHash !== pHash) {
          const pr = await syncPermissionsOne(name, permPolicy, { dryRun: false, saveHash: false });
          if (pr && pr.ok) {
            next.permissionsHash = pHash;
            changed = true;
            doneParts.push('Permissions');
          }
        }
      }

      if (changed) {
        next.at = new Date().toISOString();
        state.synced[name] = next;
        try { save(); } catch {}
        log(`上线自动同步 ${name}（${by}）：已拉齐 ${doneParts.join(' + ')}`);
        onChange();
      }
      return { ok: !skillError, changed, synced: doneParts, ...(skillError ? { msg: skillError } : {}) };
    } catch (e) {
      log(`上线自动同步 ${name} 出错：` + e.message);
      return { ok: false, msg: e.message };
    } finally {
      syncing.delete(name);
    }
  }

  function maybeAuto(name) {
    autoSyncMachine(name, { by: 'auto' }).catch(() => {});
  }
  let lastCommit = (bundle() || {}).commit || '';
  const timer = setInterval(() => {
    const b = bundle();
    if (b && b.commit !== lastCommit) { lastCommit = b.commit; log('更新包换成了 ' + b.commit.slice(0, 7)); onChange(); for (const name of machines.keys()) maybeAuto(name); }
  }, tickMs);
  if (timer.unref) timer.unref();

  // ---- agent messages ----
  function fromAgent(m, d, ws) {
    if (d.t === 'fleet-version') {
      ws.fleet = { mode: d.mode === 'git' ? 'git' : 'files', commit: /^[0-9a-f]{40}$/.test(d.commit) ? d.commit : '', branch: str(d.branch, 80),
        dirty: +d.dirty || 0, dirtyFiles: Array.isArray(d.dirtyFiles) ? d.dirtyFiles.slice(0, 8).map((f) => str(f, 200)) : undefined,
        auto: d.auto === true, why: str(d.why, 300), platform: str(d.platform, 20), node: str(d.node, 20),
        control: d.control === true, pending: d.pending === true,
        last: d.last && typeof d.last === 'object' ? { ok: d.last.ok === true, commit: str(d.last.commit, 40), tried: str(d.last.tried, 40), msg: str(d.last.msg, 300), at: str(d.last.at, 40), notes: Array.isArray(d.last.notes) ? d.last.notes.slice(0, 8).map((n) => str(n, 200)) : [] } : null,
        clientReconcile: d.clientReconcile === true,
        skillPackages: d.skillPackages === true,
        clientTemplateVersion: d.clientTemplateVersion === 1 ? 1 : 0,
        clientTargets: KEYED.filter((id) => Array.isArray(d.clientTargets) ? d.clientTargets.includes(id) :
          Array.isArray(d.harnesses) && d.harnesses.some((x) => x?.id === id && x.installed === true)),
        magpieKey: d.magpieKey && typeof d.magpieKey === 'object' ? { id: str(d.magpieKey.id, 80), name: str(d.magpieKey.name, 120) } : null,
        proxy: PROXY.test(d.proxy || '') ? d.proxy : '',
        harnesses: Array.isArray(d.harnesses) ? d.harnesses.filter((x) => x && HARNESSES.includes(x.id)).map((x) => ({
          id: x.id, label: str(x.label, 40), installed: x.installed === true, version: str(x.version, 80), path: str(x.path, 300),
          method: x.method === 'npm' ? 'npm' : x.method === 'self' ? 'self' : '', line: x.line === 'legacy' ? 'legacy' : undefined })) : null,
        hooks: Array.isArray(d.hooks) ? d.hooks.filter((x) => x && HARNESSES.includes(x.id)).map((x) => ({
          id: x.id, label: str(x.label, 40), present: x.present === true, installed: x.installed === true })) : null,
        // the agent's look for a way out (harness.js detectNet): which proxy works, reached from where
        net: d.net && typeof d.net === 'object' ? { at: +d.net.at || 0, needProxy: d.net.needProxy !== false,
          recommended: PROXY.test(d.net.recommended || '') ? d.net.recommended : '', recommendedSource: str(d.net.recommendedSource, 60),
          direct: d.net.direct && d.net.direct.reach && typeof d.net.direct.reach === 'object' ? reachOf(d.net.direct.reach) : null,
          routes: Array.isArray(d.net.routes) ? d.net.routes.slice(0, 8).filter((r) => r && PROXY.test(r.url || '')).map((r) => ({
            url: r.url, source: str(r.source, 60), ms: +r.ms || 0, reach: reachOf(r.reach) })) : [] } : null };
      m.fleet = ws.fleet;
      // an update that restarted the agent: done when it is back at that commit (or rolled back: the guard says so)
      const run = state.runs[m.name];
      if (run && run.status === 'restarting' && !ws.fleet.pending) {
        const l = ws.fleet.last;
        if (ws.fleet.commit === run.commit || (l && l.ok && l.commit === run.commit)) setRun(m.name, { ...run, status: 'ok', msg: '已更新并重启', notes: l && l.notes || run.notes });
        else if (l && !l.ok && l.tried === run.commit) setRun(m.name, { ...run, status: 'failed', msg: l.msg || '新版本没起来，已回滚' });
      }
      onChange();
      setTimeout(() => maybeAuto(m.name), 3000).unref?.();
      if (!ws.fleet.control || !ws.fleet.clientTargets.length) checkedRevision.delete(ws);
      if (dueClient(m.name)) checkClients();
      return true;
    }
    if (d.t === 'fleet-client-changed') {
      // Only the authenticated machine can request its own current template.
      if (ws === socketOf(m.name) && ws.fleet?.clientReconcile) {
        checkedRevision.delete(ws);
        if (dueClient(m.name)) checkClients();
      }
      return true;
    }
    if (d.t === 'fleet-sync-pull') {
      setTimeout(() => autoSyncMachine(m.name, { by: 'pull' }).catch(() => {}), 1500).unref?.();
      return true;
    }
    if (['fleet-have', 'fleet-ack', 'fleet-result', 'agent-config-result', 'harness-result', 'harness-net-result', 'fleet-sync-hooks-result', 'fleet-sync-skills-result', 'fleet-sync-permissions-result', 'fleet-export-review-policy-result', 'fleet-inspect-permissions-result', 'fleet-import-template-result', 'fleet-client-read-result'].includes(d.t) && typeof d.rid === 'string') {
      const p = pending.get(d.rid);
      if (p && p.ws === ws && (p.want === d.t || d.t === 'fleet-result')) p.done(d);
      return true;
    }
    return false;
  }
  function dropSocket(ws) { for (const [, p] of pending) if (p.ws === ws) p.done({ ok: false, msg: '连接断了' }); }

  // ---- 一键配置 ----
  // the computer's proxy, kept here (it goes along with every 一键配置 and harness run)
  function setProxy(name, proxy) {
    if (proxy && !PROXY.test(proxy)) return false;
    if (proxy) state.net[name] = { proxy }; else delete state.net[name];
    try { save(); } catch {}
    return true;
  }
  // the one OpenCode configuration every computer gets (AI 与额度 › 客户端配置与入口 saves it here); the file served as
  // /downloads/opencode-magpie.json until one is saved
  function clientTemplate() {
    if (validTemplate(state.settings.opencode)) return state.settings.opencode;
    try { const t = JSON.parse(fs.readFileSync(templateFile, 'utf8')); return validTemplate(t) ? t : null; } catch { return null; }
  }
  // ---- the client configuration follows what Magpie offers; every computer configured before gets each change ----
  function client() {
    const c = state.client && typeof state.client === 'object' ? state.client : (state.client = {});
    c.rev = +c.rev || 0; c.applied = c.applied || {}; c.missing = c.missing || {}; c.log = Array.isArray(c.log) ? c.log : [];
    return c;
  }
  // cats: { opencode: ['magpie/<id>', ...] }, labels: { 'opencode|magpie/<id>': name } (mesh-model-catalog's hook)
  function syncClientModels(cats, labels = {}) {
    // A selected machine owns the model versions. Catalog refreshes must not rewrite its files.
    if (state.settings.clientSource) return null;
    const live = ((cats && cats.opencode) || []).map((x) => String(x).replace(/^magpie\//, ''));
    const tpl = clientTemplate();
    if (!live.length || !tpl) return null;
    const lab = {};
    for (const [k, v] of Object.entries(labels || {})) if (k.startsWith('opencode|magpie/')) lab[k.slice('opencode|magpie/'.length)] = v;
    const c = client(), before = JSON.stringify(c.missing);
    const r = planClientModels(tpl, state.settings.models || {}, live, { labels: lab, missing: c.missing, now: now(), pinOpus: state.settings.pinOpus });
    if (!r.opencode && !r.claude) { if (JSON.stringify(c.missing) !== before) try { save(); } catch {} return null; }
    state.settings = { ...state.settings, ...(r.opencode ? { opencode: r.template } : {}), ...(r.claude ? { models: r.models } : {}) };
    if (r.claude) c.modelsManaged = true;
    changedClient(r.changes, 'auto');
    return r;
  }
  function changedClient(changes, by) {
    const c = client();
    c.rev++;
    c.log = [{ at: now(), by, changes: changes.slice(0, 20) }, ...c.log].slice(0, 30);
    try { save(); } catch {}
    log(`客户端配置第 ${c.rev} 版（${by === 'auto' ? '跟随 Magpie' : by === 'source' ? '范本机' : '面板保存'}）：${changes.join('；') || '模型选择有改动'}`);
    audit('fleet-client-models', by, changes.join('；').slice(0, 300));
    onChange();
    pushClient().catch((e) => log('客户端配置下发失败：' + e.message));
  }
  // Multiple inventory reports on one connection must not re-trigger a push.
  // A new revision, a new connection or an explicit drift notification re-arms it.
  const checkedRevision = new WeakMap(), clientErrors = new Map();
  const stamp = (v) => [client().rev, ...v.clientTargets].join(':');
  function dueClient(name) {
    const ws = socketOf(name), v = ws?.fleet;
    if (!control || !state.settings.gateway || !v?.control || !v.clientTargets.length) return false;
    if (name === state.settings.clientSource && !v.clientTemplateVersion) return false;
    return checkedRevision.get(ws) !== stamp(v);
  }
  function checkClients() {
    if (control) return pushClient().catch((e) => log('客户端配置核对失败：' + e.message));
  }
  let pushing = null, pushAgain = false;
  function pushClient() {
    if (pushing) { pushAgain = true; return pushing; }
    pushing = pushOnce().finally(() => { pushing = null; if (pushAgain) { pushAgain = false; pushClient().catch(() => {}); } });
    return pushing;
  }
  async function pushOnce() {
    const source = state.settings.clientSource;
    async function sync(name) {
      if (!dueClient(name)) return;
      const ws = socketOf(name);
      checkedRevision.set(ws, stamp(ws.fleet));
      const r = await configure(name, { targets: ws.fleet.clientTargets, reconcile: true }, 'auto')
        .catch((e) => ({ ok: false, msg: e.message }));
      if (socketOf(name) !== ws) return;
      if (r.ok) clientErrors.delete(name);
      else {
        const msg = r.msg || (r.results || []).filter((x) => !x.ok).map((x) => x.target + ' ' + x.msg).join('，') || '配置未完成';
        clientErrors.set(name, msg);
        log(`${name}：客户端配置没写成：${msg}`);
      }
      onChange();
    }
    if (source) await sync(source);
    await Promise.all([...machines.keys()].filter((n) => n !== source).map(sync));
    return client().rev;
  }
  function behindClient(name) {
    const ws = socketOf(name), v = ws && ws.fleet, c = client();
    return !!(v?.control && v.clientTargets.length &&
      (!v.magpieKey?.id || clientErrors.has(name) || c.applied[name] !== c.rev ||
        !isDeepStrictEqual(c.appliedTargets?.[name], v.clientTargets)));
  }

  // Each authenticated device publishes only its installed clients. Compare against
  // the last acknowledged source snapshot, so an offline edit wins over a stale copy,
  // while an unchanged source can still receive deliberate edits from the panel.
  async function readSource(name, ws) {
    const v = ws?.fleet;
    if (!control || !v?.control || !v.clientTemplateVersion || !v.clientTargets.length) throw new Error('范本机须在线、允许控制并安装 CC 或 OC，请确认 Agent 已更新');
    const targets = v.clientTargets;
    const r = await ask(ws, { t: 'fleet-client-read', targets }, 'fleet-client-read-result');
    if (!r.ok || socketOf(name) !== ws || !ws.fleet.control || !isDeepStrictEqual(targets, ws.fleet.clientTargets))
      throw new Error('无法读取范本，请检查连接、模型列表和 JSON 格式');
    const snapshot = portable(r.template || {});
    if (!isDeepStrictEqual(Object.keys(snapshot), targets)) throw new Error('范本不完整');
    return snapshot;
  }
  function importSource(name, snapshot) {
    const c = client(), s = state.settings, changes = [];
    if (name !== s.clientSource) throw new Error('范本机已切换');
    const seen = c.sourceSeen || {};
    if (snapshot.claude && (seen.claude || Object.keys(snapshot.claude).length) && !isDeepStrictEqual(snapshot.claude, seen.claude) && !isDeepStrictEqual(snapshot.claude, s.models)) {
      s.models = snapshot.claude;
      c.modelsManaged = true;
      changes.push(name + ' 更新 Claude 模型映射');
    }
    if (snapshot.opencode && !isDeepStrictEqual(snapshot.opencode, seen.opencode)) {
      const tpl = clientTemplate(), old = tpl?.providers?.magpie;
      const next = { ...snapshot.opencode, providers: { magpie: {
        name: 'Magpie', package: '@opencode/ai/providers/openai-compatible', ...old, ...snapshot.opencode.providers.magpie,
      } } };
      if (tpl?.$schema) next.$schema = tpl.$schema;
      if (!isDeepStrictEqual(next, tpl)) {
        s.opencode = next;
        changes.push(name + ' 更新 OpenCode 模型配置');
      }
    }
    if (changes.length) changedClient(changes, 'source');
  }

  // every online computer that allows it, with its own key (kept, or one issued when it has none)
  async function configureAll(targets, ip = '') {
    const wanted = (n) => (Array.isArray(targets) ? targets : []).filter((t) => !KEYED.includes(t) || socketOf(n)?.fleet.clientTargets.includes(t));
    const names = [...machines.keys()].filter((n) => socketOf(n)?.fleet.control && wanted(n).length);
    if (!names.length) return { ok: false, msg: '没有在线且开了远程控制的电脑' };
    const each = await Promise.all(names.map((n) => configure(n, { targets: wanted(n) }, ip).catch((e) => ({ ok: false, msg: e.message }))));
    const per = names.map((n, i) => ({ machine: n, ...each[i] }));
    const bad = per.filter((x) => !x.ok);
    return { ok: !bad.length, machines: per, msg: bad.length ? bad.map((x) => `${x.machine}：${x.msg || (x.results || []).filter((r) => !r.ok).map((r) => r.target + ' ' + r.msg).join('，') || '有的没写成'}`).join('；')
      : `已写到 ${names.join('、')}；已经开着的 Claude Code / OpenCode 重开后生效` };
  }
  // Serialize the button and automatic enrollment for a given machine. The key is returned only once.
  const configuring = new Map();
  function configure(name, options, ip) {
    const prior = configuring.get(name) || Promise.resolve();
    const run = prior.catch(() => {}).then(() => configureOne(name, options, ip))
      .finally(() => { if (configuring.get(name) === run) configuring.delete(name); });
    configuring.set(name, run);
    return run;
  }
  async function configureOne(name, { targets, reissue = false, proxy, reconcile = false } = {}, ip = '') {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { ok: false, msg: '这台电脑没开远程控制（agent.json "control": true）' };
    const list = (Array.isArray(targets) ? targets : []).filter((t) => TARGETS.includes(t));
    if (!list.length) return { ok: false, msg: '选一个要配置的 agent' };
    if (typeof proxy === 'string' && !setProxy(name, proxy.trim())) return { ok: false, msg: '代理地址要是 http(s)://… 的形式' };
    const keyed = list.some((t) => KEYED.includes(t));
    if (keyed && !state.settings.gateway) return { ok: false, msg: '先填网关地址' };
    if (list.includes('codex') && !proxyOf(name)) return { ok: false, msg: 'Codex 要走代理：先填这台电脑的代理（或默认代理）' };
    if (reconcile && (!control || !isDeepStrictEqual(list, v.clientTargets))) return { ok: false, msg: '客户端安装状态已变化' };
    let expectedTemplate;
    const source = state.settings.clientSource;
    if (name === source && keyed) {
      expectedTemplate = await readSource(name, ws);
      importSource(name, expectedTemplate);
      expectedTemplate = Object.fromEntries(Object.entries(expectedTemplate).filter(([k]) => list.includes(k)));
    }
    const template = clientTemplate(), rev = client().rev;
    const msg = { t: 'agent-config', gateway: state.settings.gateway, models: state.settings.models || {}, targets: list, template,
      expectedTemplate, manageModels: !!client().modelsManaged || !!Object.keys(state.settings.models).length,
      ...(reconcile ? { reconcile: true } : { proxy: (state.net[name] && state.net[name].proxy) || '', fallback: state.settings.proxy || '' }) };
    let key = null;
    const have = v.magpieKey && v.magpieKey.id;
    if (keyed && (reissue || !have || (!reconcile && !(await magpieKeys.usable(have).catch(() => true))))) {
      try { key = await magpieKeys.issue('windose-' + name, { rotate: reissue }); }
      catch (e) { return { ok: false, msg: e.message }; }
    }
    if (socketOf(name) !== ws || !ws.fleet.control || source !== state.settings.clientSource ||
        (reconcile && !isDeepStrictEqual(list, ws.fleet.clientTargets))) return { ok: false, msg: '连接或配置已变化，未下发' };
    if (reconcile) checkedRevision.set(ws, [rev, ...list].join(':'));
    const r = await ask(ws, key ? { ...msg, key } : msg, 'agent-config-result');
    const results = Array.isArray(r.results) ? r.results.filter((x) => x && list.includes(x.target)) : [];
    if (r.key?.id && socketOf(name) === ws) {
      const info = { id: str(r.key.id, 80), name: str(r.key.name, 120) };
      ws.fleet.magpieKey = info;
      if (state.keys[name]?.id !== info.id || key) {
        state.keys[name] = { ...info, at: new Date().toISOString() };
        save();
        if (key) audit('fleet-client-key', ip, name, key.rotated ? 'rotated' : 'issued');
      }
    }
    if (r.stale) {
      checkedRevision.delete(ws);
      checkClients();
      return { ok: false, msg: '读取期间范本有变动，重新核对' };
    }
    const complete = v.clientTargets.length && v.clientTargets.every((t) => results.some((x) => x.target === t && x.ok && !x.skipped));
    const c = client();
    if (r.ok && complete && c.rev === rev && socketOf(name) === ws) {
      const sourceSeen = expectedTemplate && source === state.settings.clientSource ? portable({
        claude: list.includes('claude') ? msg.models : undefined, opencode: list.includes('opencode') ? msg.template : undefined,
      }) : null;
      c.appliedTargets ||= {};
      if (c.applied[name] !== rev || !isDeepStrictEqual(c.appliedTargets[name], v.clientTargets) ||
          (sourceSeen && !isDeepStrictEqual(sourceSeen, c.sourceSeen))) {
        c.applied[name] = rev;
        c.appliedTargets[name] = v.clientTargets;
        if (sourceSeen) c.sourceSeen = sourceSeen;
        save();
      }
      clientErrors.delete(name);
      onChange();
    }
    if (reconcile) {
      if (!complete && client().applied[name] === rev) {
        delete client().applied[name];
        try { save(); } catch {}
        onChange();
      }
      const repaired = results.filter((x) => x.ok && x.changed).map((x) => x.target);
      if (repaired.length) {
        log(`${name}：已同步客户端配置第 ${rev} 版（${repaired.join('、')}）`);
        audit('fleet-client-reconcile', ip, name, repaired.join(','), String(rev));
      }
      const skipped = results.find((x) => x.skipped);
      return { ok: r.ok === true && complete, msg: r.msg || skipped?.msg, results };
    }
    audit('fleet-configure', ip, name, list.join(','), key ? (key.rotated ? 'key-rotated' : 'key-issued') : 'key-kept');
    onChange();
    return { ok: r.ok === true, msg: r.msg, key: r.key ? { id: r.key.id, name: r.key.name, issued: !!key } : undefined,
      results: results.map((x) => ({ target: str(x.target, 20), ok: x.ok === true, file: str(x.file, 300), backup: str(x.backup, 300), msg: str(x.msg, 300) })) };
  }

  // ---- harnesses: install / update ----
  const harnessBusy = new Set();                        // machine names with a run going (one harness at a time there)
  function setHarness(name, id, r) {
    state.harness[name] = { ...(state.harness[name] || {}), [id]: { ...r, at: new Date().toISOString() } };
    try { save(); } catch {}
    onChange();
  }
  function logHarness(e) { state.harnessLog = [{ ...e, at: now() }, ...state.harnessLog].slice(0, 300); }
  async function runOne(name, id, action, by) {
    const ws = socketOf(name);
    if (!ws) { setHarness(name, id, { action, status: 'failed', msg: '这台电脑不在线，或 agent 版本太旧' }); return false; }
    setHarness(name, id, { action, status: 'running', msg: action === 'install' ? '安装中' : '更新中' });
    audit('fleet-harness', by, name, id, action);
    const set = state.net[name] && state.net[name].proxy;
    // the agent prefers the proxy set for it, then the one it found, then the default (fallback)
    const r = await ask(ws, { t: 'harness-run', id, action, proxy: set || '', fallback: state.settings.proxy || '', target: rel.latestOf(id) },
      'harness-result', harnessTimeoutMs);
    const rec = { action, status: r.ok ? 'ok' : 'failed', msg: str(r.msg, 300) || (r.ok ? '完成' : '失败'),
      before: str(r.before, 80), after: str(r.after, 80), notes: Array.isArray(r.notes) ? r.notes.slice(0, 6).map((n) => str(n, 300)) : [],
      log: str(r.log, 3000) };
    setHarness(name, id, rec);
    logHarness({ machine: name, id, action, before: rec.before, after: rec.after, ok: r.ok === true, msg: rec.msg, by: by === 'daily' ? 'daily' : 'manual' });
    return r.ok === true;
  }
  // the harnesses in use on a Windows computer (a session of it open there): not updated by the daily check -- their
  // files cannot be replaced while running (Linux replaces them under a running program without harm)
  function inUse(name) {
    const m = machines.get(name), v = socketOf(name) && socketOf(name).fleet;
    if (!m || !v || v.platform !== 'win32') return new Set();
    return new Set([...(m.sessions || new Map()).values()].map((s) => toolOf(s.id)));
  }
  // one machine: one harness, or with id '*' every installed one (update only), one after another
  // only: the ids to take (the daily check: those behind the newest)
  function harnessRun(name, id, action, by = '', only = null) {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { ok: false, msg: '这台电脑没开远程控制（agent.json "control": true）' };
    if (action !== 'install' && action !== 'update') return { ok: false, msg: '只能安装或更新' };
    const ids = (id === '*' ? (v.harnesses || []).filter((x) => x.installed).map((x) => x.id) : [id]).filter((x) => !only || only.includes(x));
    if (id === '*' && action !== 'update') return { ok: false, msg: '只能一起更新，不能一起安装' };
    if (!ids.length || !ids.every((x) => HARNESSES.includes(x))) return { ok: false, msg: id === '*' ? (only ? '都是最新版' : '这台电脑没有装任何 harness') : '不认识的 harness' };
    if (harnessBusy.has(name)) return { ok: false, msg: '这台电脑正在安装或更新' };
    harnessBusy.add(name);
    (async () => { try { for (const x of ids) await runOne(name, x, action, by); } finally { harnessBusy.delete(name); onChange(); } })()
      .catch((e) => log('harness ' + name + ' 出错：' + e.message));
    return { ok: true, msg: `已开始${action === 'install' ? '安装' : '更新'}：${ids.join('、')}` };
  }
  // what is behind the newest on a computer: ids (an unknown newest counts as behind: the update finds out)
  function behindOn(v) {
    return (v.harnesses || []).filter((x) => x.installed && (x.line === 'legacy' || !rel.latestOf(x.id) || cmp(x.version, rel.latestOf(x.id)) < 0)).map((x) => x.id);
  }
  // every computer (by: 'daily' -- only what is behind, not what is in use on Windows, not a computer set off)
  function harnessAll(by = '') {
    const started = [], skipped = [];
    for (const name of machines.keys()) {
      const ws = socketOf(name), v = ws && ws.fleet;
      if (!ws || !v.control || !(v.harnesses || []).some((x) => x.installed)) continue;
      let only = null;
      if (by === 'daily') {
        if (state.settings.harnessOff[name]) { skipped.push(name + '（设了不自动更新）'); continue; }
        const busy = inUse(name), behind = behindOn(v);
        only = behind.filter((x) => !busy.has(x));
        for (const x of behind.filter((y) => busy.has(y))) logHarness({ machine: name, id: x, action: 'update', ok: false, by: 'daily', skipped: true, msg: '有会话开着，这次没更新（Windows 上换不了正在用的文件）' });
        if (!only.length) { if (behind.length) skipped.push(name + '（在用）'); continue; }
      }
      const r = harnessRun(name, '*', 'update', by, only);
      if (r.ok) started.push(name); else skipped.push(name + '（' + r.msg + '）');
    }
    return { ok: started.length > 0, msg: started.length ? `已开始更新：${started.join('、')}${skipped.length ? '；没开始：' + skipped.join('、') : ''}` : '没有要更新的电脑' + (skipped.length ? '：' + skipped.join('、') : '') };
  }

  // ---- the daily harness check ----
  let checking = null;
  async function dailyCheck(by = 'daily') {
    if (checking) return checking;
    checking = (async () => {
      // what changed since the oldest version still installed somewhere
      const since = {};
      for (const name of machines.keys()) {
        const v = socketOf(name) && socketOf(name).fleet;
        for (const x of (v && v.harnesses) || []) if (x.installed && x.version && (!since[x.id] || cmp(x.version, since[x.id]) < 0)) since[x.id] = x.version;
      }
      const r = await rel.check({ since });
      const errs = Object.entries(r.errors).map(([k, e]) => `${k}：${e}`);
      const all = control && state.settings.daily.on ? harnessAll('daily') : { ok: false, msg: control ? '自动更新关着' : '服务器只读' };
      const today = new Date(now());
      state.daily = { date: `${today.getFullYear()}-${today.getMonth() + 1}-${today.getDate()}`, at: now(), by,
        msg: `新版本 ${r.fresh.length ? r.fresh.map((f) => `${f.label} ${f.to}`).join('、') : '没有'}；${all.msg}${errs.length ? '；查询出错：' + errs.join('，') : ''}` };
      try { save(); } catch {}
      onChange();
      log('harness 每日检查：' + state.daily.msg);
      return state.daily;
    })().finally(() => { checking = null; });
    return checking;
  }
  // once a day, after settings.daily.at (local time); a NAS that was off then does it when it is back
  function dailyDue() {
    const d = state.settings.daily;
    if (!d.on || now() - startedAt < dailyGraceMs) return false;
    const t = new Date(now()), [hh, mm] = String(d.at || '03:40').split(':').map(Number);
    const at = new Date(t); at.setHours(hh || 0, mm || 0, 0, 0);
    return t >= at && !(state.daily && state.daily.at >= at.getTime());
  }
  const dailyTimer = setInterval(() => { if (dailyDue()) dailyCheck().catch((e) => log('harness 每日检查出错：' + e.message)); }, Math.min(tickMs, 5 * 60e3));
  if (dailyTimer.unref) dailyTimer.unref();

  // for the daily report of [from, to): the new versions found (major changes marked), what each computer updated,
  // and what is still behind -- null when nothing happened
  function digest(from, to) {
    const releasesIn = rel.historyBetween(from, to);
    const updates = state.harnessLog.filter((e) => e.at >= from && e.at < to && e.action === 'update' && (e.before !== e.after || !e.ok || e.skipped))
      .map(({ machine, id, before, after, ok, msg, by, skipped, at }) => ({ machine, id, before, after, ok, msg, by, skipped: !!skipped, at }));
    const installs = state.harnessLog.filter((e) => e.at >= from && e.at < to && e.action === 'install')
      .map(({ machine, id, after, ok, msg, at }) => ({ machine, id, after, ok, msg, at }));
    const behind = [];
    for (const name of machines.keys()) {
      const v = socketOf(name) && socketOf(name).fleet;
      if (!v) continue;
      for (const id of behindOn(v)) if (rel.latestOf(id)) behind.push({ machine: name, id, version: ((v.harnesses || []).find((x) => x.id === id) || {}).version || '', latest: rel.latestOf(id) });
    }
    if (!releasesIn.length && !updates.length && !installs.length) return null;
    return { releases: releasesIn, updates, installs, behind, checkedAt: (state.daily && state.daily.at) || 0 };
  }

  // a computer looks again for its way out
  async function netProbe(name) {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { ok: false, msg: '这台电脑没开远程控制' };
    const r = await ask(ws, { t: 'harness-net-probe' }, 'harness-net-result', 90e3);
    return r.ok ? { ok: true, msg: r.net && r.net.recommended ? '找到能用的代理：' + r.net.recommended : r.net && r.net.needProxy === false ? '直连就能到' : '没找到能到 OpenAI 的代理' } : { ok: false, msg: r.msg || '检测失败' };
  }

  // ---- Hook & MCP 一键同步 ----
  async function syncHooksOne(name) {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { machine: name, ok: false, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { machine: name, ok: false, msg: '这台电脑没开远程控制（agent.json "control": true）' };
    const r = await ask(ws, { t: 'fleet-sync-hooks' }, 'fleet-sync-hooks-result', 60e3);
    if (Array.isArray(r.hooks) && ws.fleet) {
      ws.fleet.hooks = r.hooks.filter((x) => x && HARNESSES.includes(x.id)).map((x) => ({
        id: x.id, label: str(x.label, 40), present: x.present === true, installed: x.installed === true }));
      const m = machines.get(name);
      if (m) m.fleet = ws.fleet;
    }
    if (r.ok === true) {
      const b = bundle();
      const targetCommit = (b && b.commit) || (ws.fleet && ws.fleet.commit) || '';
      if (targetCommit) {
        state.synced[name] = { ...(state.synced[name] || {}), hooksCommit: targetCommit, at: new Date().toISOString() };
        try { save(); } catch {}
      }
    }
    return { machine: name, ok: r.ok === true, msg: str(r.msg, 300) || (r.ok ? '已同步' : '同步失败'),
      results: Array.isArray(r.results) ? r.results.slice(0, 12).map((x) => ({ name: str(x.name, 40), ok: x.ok === true, msg: str(x.msg, 200) })) : [] };
  }
  async function syncHooks(name, ip = '') {
    if (name === '*') {
      const targets = [...machines.keys()].filter((n) => {
        const ws = socketOf(n);
        return ws && ws.fleet && ws.fleet.control;
      });
      if (!targets.length) return { ok: false, msg: '没有在线且开启远程控制的电脑', machines: [] };
      audit('fleet-sync-hooks', ip, '*', targets.join(','));
      const list = await Promise.all(targets.map((n) => syncHooksOne(n)));
      onChange();
      const okCount = list.filter((x) => x.ok).length;
      const fail = list.filter((x) => !x.ok).map((x) => `${x.machine}（${x.msg}）`);
      return {
        ok: okCount === list.length,
        msg: fail.length ? `成功 ${okCount}/${list.length} 台；失败：${fail.join('；')}` : `已同步 ${okCount} 台电脑的 Hook 与 MCP`,
        machines: list,
      };
    }
    audit('fleet-sync-hooks', ip, name);
    const r = await syncHooksOne(name);
    onChange();
    return r;
  }

  // ---- Skill 一键下发 ----
  async function cleanSkills(name, phase, token, ip) {
    if (!['preview', 'retire'].includes(phase) || (phase === 'retire' && (name === '*' || !token)))
      return { ok: false, msg: '请先预览，再逐台确认清理' };
    let active;
    try {
      active = skillsSnapshot().items.flatMap((s) => s.files.map((f) => s.name + '/' + f.path));
    } catch (e) { return { ok: false, msg: e.message }; }
    const names = name === '*' ? [...machines.keys()].filter((n) => socketOf(n)?.fleet.control) : [name];
    if (!names.length) return { ok: false, msg: '没有在线且开启远程控制的电脑' };
    const results = await Promise.all(names.map(async (machine) => {
      const ws = socketOf(machine);
      if (!ws?.fleet.control || !ws.fleet.skillPackages) return { machine, ok: false, msg: '设备离线或需要升级 agent' };
      const r = await ask(ws, { t: 'fleet-sync-skills', skills: { phase, active, token } }, 'fleet-sync-skills-result', 30e3);
      if (phase === 'retire') audit('fleet-retire-skills', ip, machine, r.ok ? String(r.moved) : 'failed');
      return { machine, ok: !!r.ok, msg: r.msg, files: r.files, conflicts: r.conflicts, token: r.token, moved: r.moved, backup: r.backup };
    }));
    return { ok: results.every((r) => r.ok), machines: results };
  }

  async function syncSkillsOne(name, skills, fullHash = '') {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { machine: name, ok: false, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { machine: name, ok: false, msg: '这台电脑没开远程控制' };
    const request = (skills) => ask(ws, { t: 'fleet-sync-skills', skills }, 'fleet-sync-skills-result', 30e3);
    let written = 0, unchanged = 0, targets = [];
    const errors = [];
    for (const pkg of skills) {
      try {
        let r;
        if (v.skillPackages) {
          r = await skillPackage.send(pkg, request, {}, 768 * 1024);
        } else if (pkg.files.length === 1) {
          r = await request([{ name: pkg.name, raw: pkg.contents[0].toString('utf8') }]);
        } else {
          throw new Error('请升级 agent 后下发多文件 Skill');
        }
        if (!r.ok) throw new Error(str(r.msg) || '同步失败');
        targets = Array.isArray(r.targets) ? r.targets.slice(0, 8).map((t) => str(t, 200)) : [];
        written += +r.written || 0;
        unchanged += +r.unchanged || 0;
      } catch (e) { errors.push(pkg.name + '：' + e.message); }
    }
    // A partial push (or failure after a write) invalidates an older full-library fingerprint.
    if (fullHash || state.synced[name]?.skillsHash) {
      state.synced[name] = { ...(state.synced[name] || {}), skillsHash: errors.length ? '' : fullHash, at: new Date().toISOString() };
      try { save(); } catch {}
    }
    return { machine: name, ok: !errors.length, targets, written, unchanged, errors,
      msg: errors.length ? errors.join('；') : '已同步 ' + skills.length + ' 个 Skill，写入 ' + written + '，无变化 ' + unchanged };
  }
  async function syncSkills(name, names = null, ip = '') {
    const want = Array.isArray(names) && names.length ? new Set(names.map((x) => String(x || '').trim()).filter(Boolean)) : null;
    let snap;
    try { snap = skillsSnapshot(want); }
    catch (e) { return { ok: false, msg: e.message, machines: [] }; }
    const picked = snap.items, fullHash = want ? '' : snap.hash;
    if (!picked.length) return { ok: false, msg: want ? '没有找到指定的 Skill' : '当前没有可下发的 Skill', machines: [] };
    if (name === '*') {
      const targets = [...machines.keys()].filter((n) => {
        const ws = socketOf(n);
        return ws && ws.fleet && ws.fleet.control;
      });
      if (!targets.length) return { ok: false, msg: '没有在线且开启远程控制的电脑', machines: [] };
      audit('fleet-sync-skills', ip, '*', `${picked.length} skills -> ${targets.join(',')}`);
      const list = await Promise.all(targets.map((n) => syncSkillsOne(n, picked, fullHash)));
      const okCount = list.filter((x) => x.ok).length;
      const fail = list.filter((x) => !x.ok).map((x) => `${x.machine}（${x.msg}）`);
      return {
        ok: okCount === list.length,
        msg: fail.length
          ? `下发 ${picked.length} 个 Skill：成功 ${okCount}/${list.length} 台；失败：${fail.join('；')}`
          : `已向 ${okCount} 台电脑下发 ${picked.length} 个 Skill`,
        count: picked.length,
        machines: list,
      };
    }
    audit('fleet-sync-skills', ip, name, `${picked.length} skills`);
    return syncSkillsOne(name, picked, fullHash);
  }

  // ---- 权限策略（Permission Mode）一键同步 ----
  const permResultsOf = (list) => (Array.isArray(list) ? list.slice(0, 8).map((x) => ({
    id: str(x && x.id, 20),
    label: str(x && x.label, 40),
    ok: !!(x && x.ok === true),
    status: str(x && x.status, 20),
    file: str(x && x.file, 300),
    backup: str(x && x.backup, 300),
    msg: str(x && x.msg, 300),
    changes: Array.isArray(x && x.changes) ? x.changes.slice(0, 12).map((c) => str(c, 200)) : [],
  })) : []);

  async function syncPermissionsOne(name, policy, { dryRun = false, targets = null, saveHash = true } = {}) {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { machine: name, ok: false, dryRun, msg: '这台电脑不在线，或 agent 版本太旧', results: [] };
    if (!v.control) return { machine: name, ok: false, dryRun, msg: '这台电脑没开远程控制（agent.json "control": true）', results: [] };
    const normPolicy = normalizePolicy(policy);
    const mNotes = notesOf(name);
    const tDirs = dirsOf(name);
    const effHash = effectivePolicyHash(normPolicy, mNotes, tDirs);
    const wantedTargets = Array.isArray(targets) && targets.length ? PERM_TARGETS.filter((t) => targets.includes(t)) : null;
    const msg = { t: 'fleet-sync-permissions', policy: normPolicy, dryRun: dryRun === true, machineNotes: mNotes, trustedDirs: tDirs, ...(wantedTargets ? { targets: wantedTargets } : {}) };
    const r = await ask(ws, msg, 'fleet-sync-permissions-result', 30e3);
    const hash = str(r.hash, 40) || effHash;
    const results = permResultsOf(r.results);
    const out = {
      machine: name,
      ok: r.ok === true,
      dryRun: dryRun === true,
      hash,
      msg: str(r.msg, 300) || (r.ok ? (dryRun ? '预览完成' : '已同步') : '同步失败'),
      results,
      at: new Date().toISOString(),
    };
    if (!dryRun && !wantedTargets) {
      state.permissions[name] = { ok: out.ok, hash: out.hash, msg: out.msg, at: out.at, results: out.results };
      if (out.ok && saveHash && hash === effectivePolicyHash(state.settings.permissions, mNotes, tDirs)) {
        state.synced[name] = { ...(state.synced[name] || {}), permissionsHash: hash, at: out.at };
      }
      try { save(); } catch {}
    }
    return out;
  }

  async function syncPermissions(name, { dryRun = false, targets = null, policy = null } = {}, ip = '') {
    const usePolicy = policy && typeof policy === 'object' ? normalizePolicy(policy) : normalizePolicy(state.settings.permissions);
    const isCustom = !!(policy && typeof policy === 'object' && policyHash(usePolicy) !== policyHash(state.settings.permissions));
    const opts = { dryRun: dryRun === true, targets, saveHash: !isCustom };
    if (name === '*') {
      const targetsMachines = [...machines.keys()].filter((n) => {
        const ws = socketOf(n);
        return ws && ws.fleet && ws.fleet.control;
      });
      if (!targetsMachines.length) return { ok: false, dryRun: opts.dryRun, msg: '没有在线且开启远程控制的电脑', machines: [] };
      audit(opts.dryRun ? 'fleet-preview-permissions' : 'fleet-sync-permissions', ip, '*', targetsMachines.join(','));
      const list = await Promise.all(targetsMachines.map((n) => syncPermissionsOne(n, usePolicy, opts)));
      if (!opts.dryRun) onChange();
      const okCount = list.filter((x) => x.ok).length;
      const fail = list.filter((x) => !x.ok).map((x) => `${x.machine}（${x.msg}）`);
      return {
        ok: okCount === list.length,
        dryRun: opts.dryRun,
        hash: policyHash(usePolicy),
        msg: fail.length
          ? `${opts.dryRun ? '预览' : '权限同步'}：成功 ${okCount}/${list.length} 台；失败：${fail.join('；')}`
          : `${opts.dryRun ? '已预览' : '已同步'} ${okCount} 台电脑的权限策略`,
        machines: list,
      };
    }
    audit(opts.dryRun ? 'fleet-preview-permissions' : 'fleet-sync-permissions', ip, name);
    const r = await syncPermissionsOne(name, usePolicy, opts);
    if (!opts.dryRun) onChange();
    return { ...r, hash: r.hash || policyHash(usePolicy), machines: [r] };
  }

  // Read-only: ask one machine's agent to return its Codex [auto_review].extra_policy with local env sections stripped.
  async function exportReviewPolicy(name, ip = '') {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { ok: false, msg: '这台电脑没开远程控制（agent.json "control": true）' };
    audit('fleet-export-review-policy', ip, name);
    const r = await ask(ws, { t: 'fleet-export-review-policy' }, 'fleet-export-review-policy-result', 30e3);
    if (!r || r.ok !== true) return { ok: false, msg: str(r && r.msg, 300) || '提取失败' };
    return {
      ok: true,
      machine: name,
      text: typeof r.text === 'string' ? r.text.slice(0, 150000) : '',
      originalLength: +r.originalLength || 0,
      length: +r.length || 0,
      removedSections: Array.isArray(r.removedSections) ? r.removedSections.slice(0, 12).map((s) => str(s, 120)) : [],
      remainingLocalHints: +r.remainingLocalHints || 0,
      msg: str(r.msg, 300) || '已提取通用审查规则',
    };
  }

  // Read-only: ask one machine's agent for its sanitized current permission settings + diff against saved policy.
  async function inspectPermissions(name) {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, machine: name, msg: '这台电脑不在线，或 agent 版本太旧', items: [] };
    if (!v.control) return { ok: false, machine: name, msg: '这台电脑没开远程控制（agent.json "control": true）', items: [] };
    const normPolicy = normalizePolicy(state.settings.permissions);
    const mNotes = notesOf(name);
    const tDirs = dirsOf(name);
    const r = await ask(ws, { t: 'fleet-inspect-permissions', policy: normPolicy, machineNotes: mNotes, trustedDirs: tDirs }, 'fleet-inspect-permissions-result', 30e3);
    if (!r || !Array.isArray(r.items)) {
      return { ok: false, machine: name, msg: str(r && r.msg, 300) || '读取失败', items: [] };
    }
    const items = r.items.slice(0, 8).map((x) => ({
      id: str(x && x.id, 20),
      label: str(x && x.label, 40),
      ok: !!(x && x.ok === true),
      present: !!(x && x.present === true),
      status: str(x && x.status, 20),
      file: str(x && x.file, 300),
      diffMsg: str(x && x.diffMsg, 300),
      diffChanges: Array.isArray(x && x.diffChanges) ? x.diffChanges.slice(0, 12).map((c) => str(c, 200)) : [],
      note: str(x && x.note, 200),
      text: typeof (x && x.text) === 'string' ? x.text.slice(0, 20000) : '',
    }));
    return {
      ok: r.ok === true,
      machine: name,
      platform: str(r.platform, 20),
      hash: str(r.hash, 40) || policyHash(normPolicy),
      inspectedAt: str(r.inspectedAt, 40) || new Date().toISOString(),
      msg: str(r.msg, 300) || '',
      items,
    };
  }

  // Read-only: ask one machine's agent to build a portable central policy draft from its 5 CLI configs.
  async function importTemplate(name) {
    const ws = socketOf(name), v = ws && ws.fleet;
    if (!ws) return { ok: false, machine: name, msg: '这台电脑不在线，或 agent 版本太旧' };
    if (!v.control) return { ok: false, machine: name, msg: '这台电脑没开远程控制（agent.json "control": true）' };
    const r = await ask(ws, { t: 'fleet-import-template' }, 'fleet-import-template-result', 30e3);
    if (!r || r.ok !== true || !r.policy) {
      return { ok: false, machine: name, msg: str(r && r.msg, 300) || '生成中心模板草稿失败' };
    }
    const policy = normalizePolicy({ ...r.policy, autoSync: false });
    return {
      ok: true,
      machine: name,
      sourcePlatform: str(r.sourcePlatform, 20),
      hash: policyHash(policy),
      policy,
      imported: Array.isArray(r.imported) ? r.imported.slice(0, 30).map((s) => str(s, 200)) : [],
      dropped: Array.isArray(r.dropped) ? r.dropped.slice(0, 30).map((s) => str(s, 200)) : [],
      notes: Array.isArray(r.notes) ? r.notes.slice(0, 20).map((s) => str(s, 260)) : [],
      msg: str(r.msg, 300) || '已生成中心模板草稿（未保存、未下发）',
    };
  }

  function view() {
    const b = bundle();
    const permPolicy = normalizePolicy(state.settings.permissions);
    const permHash = policyHash(permPolicy);
    const names = new Set([...machines.keys(), ...Object.keys(state.runs)]);
    const list = [...names].filter((n) => n !== 'nas').sort().map((name) => {
      const m = machines.get(name), ws = socketOf(name), v = (ws && ws.fleet) || (m && m.fleet) || null;
      return { name, online: !!(m && m.online), version: v, clientError: clientErrors.get(name) || '', supported: !!ws, run: state.runs[name] || null,
        key: state.keys[name] || null, behind: !!(b && v && v.commit && v.commit !== b.commit),
        proxy: (state.net[name] && state.net[name].proxy) || '', effective: netOf(name), harness: state.harness[name] || {},
        harnessBusy: harnessBusy.has(name), harnessOff: !!state.settings.harnessOff[name], behindHarness: v ? behindOn(v).filter((id) => rel.latestOf(id)) : [],
        permissions: state.permissions[name] || null, permNotes: notesOf(name), trustedDirs: dirsOf(name) };
    });
    let tpl = false; try { fs.accessSync(templateFile); tpl = true; } catch {}
    return { control, bundle: b ? { commit: b.commit, at: b.at || '', files: Object.keys(b.files).length, gitBundle: !!(b.gitBundle && b.gitBundle.file) } : null,
      client: { rev: client().rev, log: client().log.slice(0, 5), behind: [...machines.keys()].filter(behindClient) },
      settings: state.settings, magpie: magpieKeys.available(), template: tpl, models: models(), machines: list, targets: TARGETS, harnesses: HARNESSES,
      permissionsPolicy: permPolicy, permissionsHash: permHash, permissionsTargets: PERM_TARGETS,
      releases: rel.view(), daily: state.daily, checking: !!checking };
  }

  // Agent-authenticated HTTP download of the deployed git bundle (no browser cookie; uses agent Bearer token)
  async function handleAgent(req, res, url, ip) {
    if (req.method !== 'GET' || url.pathname !== '/api/fleet/bundle') return false;
    const agent = typeof authAgent === 'function' ? authAgent(req, url) : null;
    if (!agent) {
      audit('fleet-bundle-reject', ip);
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return true;
    }
    const b = bundle();
    const gb = b && b.gitBundle && typeof b.gitBundle.file === 'string' ? b.gitBundle : null;
    const file = gb ? path.join(bundleDir, path.basename(gb.file)) : '';
    if (!b || !gb || !file || !fs.existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'bundle not found' }));
      return true;
    }
    const want = String(url.searchParams.get('commit') || '');
    if (want && want !== b.commit) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'commit mismatch', commit: b.commit }));
      return true;
    }
    const st = fs.statSync(file);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
      'X-Fleet-Commit': b.commit,
      ...(gb.sha256 ? { 'X-Fleet-Sha256': gb.sha256 } : {}),
    });
    pipeline(fs.createReadStream(file), res, () => {});
    return true;
  }

  async function handle(req, res, url, ip, json, readBody, fresh) {
    const p = url.pathname;
    if (!p.startsWith('/api/fleet')) return false;
    if (req.method === 'GET' && p === '/api/fleet') { json(res, 200, view()); return true; }
    if (req.method === 'GET' && p === '/api/fleet/inspect-permissions') {
      const mName = String(url.searchParams.get('machine') || '');
      if (!NAME.test(mName)) { json(res, 200, { ok: false, msg: '电脑名不对', items: [] }); return true; }
      json(res, 200, await inspectPermissions(mName)); return true;
    }
    if (req.method === 'GET' && p === '/api/fleet/import-template') {
      const mName = String(url.searchParams.get('machine') || '');
      if (!NAME.test(mName)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      json(res, 200, await importTemplate(mName)); return true;
    }
    if (req.method !== 'POST' || !['/api/fleet/settings', '/api/fleet/update', '/api/fleet/configure', '/api/fleet/harness', '/api/fleet/check', '/api/fleet/netprobe', '/api/fleet/sync-hooks', '/api/fleet/sync-skills', '/api/fleet/sync-permissions', '/api/fleet/export-review-policy', '/api/fleet/machine-notes'].includes(p)) return false;
    if (!control) { json(res, 200, { ok: false, msg: '服务器处于只读模式' }); return true; }
    if (!fresh()) { json(res, 200, { ok: false, need: 'totp', msg: '需要再输一次验证码' }); return true; }
    let d = {}; try { d = JSON.parse(await readBody(req, 262144)); } catch { json(res, 200, { ok: false, msg: '请求格式不正确' }); return true; }
    if (p === '/api/fleet/settings') {
      if (Object.hasOwn(d, 'clientSource')) {
        const name = d.clientSource;
        if (typeof name !== 'string' || (name && !NAME.test(name))) { json(res, 200, { ok: false, msg: '范本机名称无效' }); return true; }
        try {
          const snapshot = name ? await readSource(name, socketOf(name)) : null;
          if (snapshot && !snapshot.opencode && !Object.keys(snapshot.claude || {}).length) throw new Error('所选电脑没有可用的模型配置');
          const c = client(), rev = c.rev;
          state.settings.clientSource = name;
          delete c.sourceSeen;
          c.missing = {};
          if (snapshot) importSource(name, snapshot);
          if (rev === c.rev) changedClient([name ? '范本机设为 ' + name : '恢复 NAS 管理'], 'manual');
          audit('fleet-client-source', ip, name || 'NAS');
          json(res, 200, { ok: true, clientSource: name });
        } catch (e) { json(res, 200, { ok: false, msg: e.message }); }
        return true;
      }
      const s = { ...state.settings };
      if (typeof d.auto === 'boolean') s.auto = d.auto;
      if (typeof d.gateway === 'string') {
        if (d.gateway) { try { const u = new URL(d.gateway); if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search) throw 0; s.gateway = u.href.replace(/\/+$/, '').replace(/\/v1$/, ''); } catch { json(res, 200, { ok: false, msg: '网关地址要是 http(s)://… 的形式' }); return true; } }
        else s.gateway = '';
      }
      const manage = d.models !== undefined;
      if (manage) {
        if (!d.models || typeof d.models !== 'object' || Array.isArray(d.models)) { json(res, 200, { ok: false, msg: 'Claude 模型映射格式不正确' }); return true; }
        s.models = {};
        for (const [k, v] of Object.entries(d.models)) {
          if (!['opus', 'sonnet', 'haiku', 'fable'].includes(k) || typeof v !== 'string' || !/^[\w./:@#-]{0,160}$/.test(v)) {
            json(res, 200, { ok: false, msg: 'Claude 模型名称或映射项不正确' }); return true;
          }
          if (v) s.models[k] = v;
        }
      }
      if (d.opencode !== undefined) {
        if (d.opencode === null) delete s.opencode;
        else if (!validTemplate(d.opencode)) { json(res, 200, { ok: false, msg: 'OpenCode 配置要有 providers.magpie.models，且不能带密钥' }); return true; }
        else s.opencode = JSON.parse(JSON.stringify(d.opencode));
      }
      if (s.clientSource && (manage || d.opencode !== undefined)) {
        try { portable({ claude: s.models, opencode: s.opencode }); }
        catch (e) { json(res, 200, { ok: false, msg: e.message }); return true; }
      }
      if (typeof d.pinOpus === 'boolean') s.pinOpus = d.pinOpus;
      const signature = (v) => JSON.stringify([v.gateway, v.opencode || null, v.models || {}, !!v.pinOpus]);
      const clientChanged = signature(s) !== signature(state.settings) || (manage && !client().modelsManaged);
      if (typeof d.proxy === 'string') {
        if (d.proxy.trim() && !PROXY.test(d.proxy.trim())) { json(res, 200, { ok: false, msg: '默认代理要是 http(s)://… 的形式' }); return true; }
        s.proxy = d.proxy.trim();
      }
      if (d.daily && typeof d.daily === 'object') {
        const at = typeof d.daily.at === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.daily.at) ? d.daily.at : s.daily.at;
        s.daily = { on: typeof d.daily.on === 'boolean' ? d.daily.on : s.daily.on, at };
      }
      // a computer set off (or on again) for the daily update: { harnessOff: { machine, off } }
      if (d.harnessOff && typeof d.harnessOff === 'object' && NAME.test(String(d.harnessOff.machine || ''))) {
        s.harnessOff = { ...s.harnessOff };
        if (d.harnessOff.off === true) s.harnessOff[d.harnessOff.machine] = true; else delete s.harnessOff[d.harnessOff.machine];
      }
      if (d.permissions && typeof d.permissions === 'object') {
        s.permissions = normalizePolicy(d.permissions);
      }
      if (manage) client().modelsManaged = true;
      state.settings = s; save(); audit('fleet-settings', ip, s.auto ? 'auto' : 'manual'); onChange();
      if (clientChanged) changedClient([], 'manual');
      else if (manage || d.opencode !== undefined) {
        // "Save and push" also repairs local edits immediately when the template itself did not change.
        for (const name of machines.keys()) checkedRevision.delete(socketOf(name));
        checkClients();
      }
      if (s.auto || (s.permissions && s.permissions.autoSync)) for (const name of machines.keys()) maybeAuto(name);
      json(res, 200, { ok: true, settings: s, client: { rev: client().rev, log: client().log.slice(0, 5) }, permissionsPolicy: s.permissions, permissionsHash: policyHash(s.permissions) }); return true;
    }
    if (p === '/api/fleet/check') {
      if (checking) { json(res, 200, { ok: false, msg: '正在检查' }); return true; }
      audit('fleet-harness-check', ip);
      dailyCheck('manual').catch((e) => log('harness 检查出错：' + e.message));
      json(res, 200, { ok: true, msg: '已开始：先查各 harness 的新版本，再让落后的电脑更新' }); return true;
    }
    const name = String(d.machine || '');
    if (p === '/api/fleet/netprobe') {
      if (!NAME.test(name)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      json(res, 200, await netProbe(name)); return true;
    }
    if (p === '/api/fleet/sync-hooks') {
      if (name !== '*' && !NAME.test(name)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      json(res, 200, await syncHooks(name, ip)); return true;
    }
    if (p === '/api/fleet/sync-skills') {
      const target = name || '*';
      if (target !== '*' && !NAME.test(target)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      const names = Array.isArray(d.names) ? d.names : null;
      if (d.cleanup) {
        json(res, 200, await cleanSkills(target, d.cleanup, d.token, ip)); return true;
      }
      json(res, 200, await syncSkills(target, names, ip)); return true;
    }
    if (p === '/api/fleet/sync-permissions') {
      const target = name || '*';
      if (target !== '*' && !NAME.test(target)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      const targets = Array.isArray(d.targets) ? d.targets : null;
      const policy = d.policy && typeof d.policy === 'object' ? d.policy : null;
      json(res, 200, await syncPermissions(target, { dryRun: d.dryRun === true, targets, policy }, ip)); return true;
    }
    if (p === '/api/fleet/export-review-policy') {
      if (!NAME.test(name)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      json(res, 200, await exportReviewPolicy(name, ip)); return true;
    }
    if (p === '/api/fleet/machine-notes') {
      if (!NAME.test(name)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      if (Array.isArray(d.notes)) {
        const cleaned = cleanMachineNotes(d.notes);
        if (cleaned.length) state.machinePermNotes[name] = cleaned;
        else delete state.machinePermNotes[name];
      }
      if (Array.isArray(d.trustedDirs)) {
        const cleanedDirs = cleanTrustedDirs(d.trustedDirs);
        if (cleanedDirs.length) state.machineTrustedDirs[name] = cleanedDirs;
        else delete state.machineTrustedDirs[name];
      }
      const nowNotes = notesOf(name);
      const nowDirs = dirsOf(name);
      save();
      audit('fleet-machine-notes', ip, name, `notes=${nowNotes.length},dirs=${nowDirs.length}`);
      onChange();
      if (state.settings.permissions && state.settings.permissions.autoSync) maybeAuto(name);
      json(res, 200, { ok: true, machine: name, notes: nowNotes, trustedDirs: nowDirs, hash: effectivePolicyHash(state.settings.permissions, nowNotes, nowDirs) });
      return true;
    }
    if (p === '/api/fleet/harness') {
      const id = String(d.id || ''), action = String(d.action || '');
      if (name === '*') { json(res, 200, action === 'update' && id === '*' ? harnessAll(ip) : { ok: false, msg: '所有电脑只能一起更新全部 harness' }); return true; }
      if (!NAME.test(name)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
      json(res, 200, harnessRun(name, id, action, ip)); return true;
    }
    if (p === '/api/fleet/configure' && name === '*') { json(res, 200, await configureAll(d.targets, ip)); return true; }
    if (!NAME.test(name)) { json(res, 200, { ok: false, msg: '电脑名不对' }); return true; }
    if (p === '/api/fleet/update') {
      audit('fleet-update-request', ip, name, d.force ? 'force' : '');
      json(res, 200, await update(name, { force: d.force === true, by: 'manual' })); return true;
    }
    json(res, 200, await configure(name, { targets: d.targets, reissue: d.reissue === true, proxy: typeof d.proxy === 'string' ? d.proxy : undefined }, ip)); return true;
  }

  return { fromAgent, dropSocket, handle, handleAgent, view, update, configure, configureAll, syncClientModels, harnessRun, harnessAll, dailyCheck, dailyDue, digest, netProbe, syncHooks, syncSkills, syncPermissions, exportReviewPolicy, inspectPermissions, importTemplate, autoSyncMachine, bundle,
    close: () => { clearInterval(timer); clearInterval(dailyTimer); } };
}

module.exports = { createFleet };
