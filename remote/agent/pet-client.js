'use strict';
// Loopback client for the local AmeTyping pet / headless service (127.0.0.1:3940/control/*).

const fs = require('fs');
const http = require('http');
const { cleanMeshEnv } = require('../../app/cli-common');
const { cleanModelId, normalizeEffort } = require('../../app/cli-effort');
const agyRecords = require('../../app/agy-records');
const codexRecords = require('../../app/codex-records');
const kiroRecords = require('../../app/kiro-records');
const records = require('./records');
const { createGitWorktree, checkGitWorktree, removeGitWorktree, collectGitAudit } = require('./worktree');

function resolveResumeModel(sessionId, sessionEntry, requestedModel) {
  const sid = String(sessionId || '');
  if (sid.startsWith('opencode:')) return ''; // OpenCode persists model in its own DB; TUI has no --model flag
  const rawReq = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (sid.startsWith('agy:')) {
    const local = sessionEntry && sessionEntry.file ? agyRecords.resumeModelOf(sessionEntry.file) : '';
    return local || agyRecords.agyDisplayToSlug(rawReq) || '';
  }
  if (sid.startsWith('codex:')) {
    const local = sessionEntry && sessionEntry.file ? codexRecords.resumeModelOf(sessionEntry.file) : '';
    const req = /^[A-Za-z0-9._:/-]{1,120}$/.test(rawReq) ? rawReq : '';
    return local || req || '';
  }
  if (sid.startsWith('kiro:')) {
    const local = sessionEntry && sessionEntry.file ? kiroRecords.resumeModelOf(sessionEntry.file) : '';
    const req = rawReq && rawReq.toLowerCase() !== 'auto' && /^[A-Za-z0-9._:/-]{1,120}$/.test(rawReq) ? rawReq : '';
    return local || req || '';
  }
  // Claude Code: use explicit node/server model when specified (transcript message.model may carry gateway backend IDs)
  return /^[A-Za-z0-9._:/-]{1,120}$/.test(rawReq) ? rawReq : '';
}

function apiOf(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const id = /^[A-Za-z0-9._-]{1,40}$/.test(String(v.id || '')) ? String(v.id) : '';
  return id && v.local === true ? { id, local: true } : null;
}

function createPetClient({
  controlEnabled,
  petPort,
  petTokenFile,
  browse,
  sessionFile,
  sendJSON,
  isOnline,
  onPollDone = () => {},
  onAfterControl = () => {},
  gitBaselines = null,
}) {
  const pet = new Map();
  let petUp = false;
  let petAllows = false;
  const sentCliUpdates = new Map();

  const controlOn = () => controlEnabled && petUp && petAllows;
  const isPetUp = () => petUp;

  function petCall(method, p, body) {
    let token;
    try { token = fs.readFileSync(petTokenFile, 'utf8').trim(); } catch { return Promise.resolve(null); }
    return new Promise((resolve) => {
      let settled = false;
      let req = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        resolve(val);
      };
      const hardTimer = setTimeout(() => {
        if (req) { try { req.destroy(); } catch {} }
        done(null);
      }, 9000);
      if (hardTimer.unref) hardTimer.unref();

      const data = body ? JSON.stringify(body) : '';
      req = http.request({
        host: '127.0.0.1',
        port: petPort,
        method,
        path: p,
        timeout: 8000,
        headers: {
          'X-Ame-Control': token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          b += c;
          if (b.length > 4e6) {
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
            done(null);
          }
        });
        res.on('error', () => done(null));
        res.on('end', () => {
          try { done(res.statusCode === 200 ? JSON.parse(b) : null); } catch { done(null); }
        });
        res.on('close', () => done(null));
      });
      req.on('timeout', () => { try { req.destroy(); } catch {} done(null); });
      req.on('error', () => done(null));
      req.end(data);
    });
  }

  async function pollPet() {
    const r = controlEnabled ? await petCall('GET', '/control/state') : null;
    pet.clear();
    petUp = !!r;
    petAllows = !!r && r.control !== false;
    if (r && Array.isArray(r.sessions)) {
      for (const s of r.sessions) {
        if (s && typeof s.id === 'string') pet.set(s.id, s);
      }
    }
    if (r && Array.isArray(r.cliUpdates) && isOnline()) {
      for (const u of r.cliUpdates) {
        if (!u || typeof u.tool !== 'string' || !u.tool) continue;
        const at = Number(u.at) || 0;
        if (sentCliUpdates.get(u.tool) === at) continue;
        sentCliUpdates.set(u.tool, at);
        sendJSON({ t: 'cli-update', tool: u.tool, detail: String(u.detail || '').slice(0, 160), at });
      }
    }
    onPollDone();
  }

  async function control(d) {
    if (!controlEnabled) return { ok: false, msg: '这台机器没开远程控制（agent.json 里设 "control": true）' };
    const api = apiOf(d.api);
    if (d.api && !api && d.tool !== 'codex' && d.tool !== 'agy' && d.tool !== 'kiro' && !/^(codex|agy|kiro):/.test(String(d.id || ''))) {
      return { ok: false, msg: '启动入口格式已更新，请刷新看板后再试' };
    }
    let r;
    let wtMeta = null;
    let wtFallbackMsg = '';
    let gitBaseline = null;

    if (d.t === 'send' && typeof d.id === 'string' && typeof d.text === 'string' && d.text.trim() && d.text.length <= 8000) {
      r = await petCall('POST', '/control/send', {
        id: d.id,
        text: d.text,
        ...(d.deferIfBusy === true ? { deferIfBusy: true } : {}),
        ...(d.allowQueueWhileBusy === true ? { allowQueueWhileBusy: true } : {}),
        ...(d.interrupt === true ? { interrupt: true } : {}),
        ...(d.noHeadless === true ? { noHeadless: true } : {}),
      });
    } else if (d.t === 'key' && typeof d.id === 'string' && typeof d.key === 'string' && /^(up|down|left|right|enter|esc|tab|btab|bksp|ctrlxs|ctrl[abe-y]|btwfork|c:[^\x00-\x1f\x7f]{1,200})$/.test(d.key)) {
      r = await petCall('POST', '/control/key', { id: d.id, key: d.key, screen: d.screen === true, hl: d.hl === true });
    } else if (d.t === 'screen' && typeof d.id === 'string') {
      r = await petCall('POST', '/control/screen', { id: d.id, hl: d.hl === true });
    } else if (d.t === 'launch' && typeof d.cwd === 'string' && typeof d.prompt === 'string' && d.prompt.length <= 8000) {
      if (!browse.enabled) return { ok: false, msg: '这台电脑没开放文件浏览' };
      let cwd;
      try { cwd = await browse.folder(d.cwd); } catch (e) { return { ok: false, msg: e.message }; }
      if (d.workspaceMode === 'worktree') {
        const wt = createGitWorktree(cwd, d.worktreeAlias || 'worker', d.worktreeBranch || '', d.worktreeBaseRef || '');
        if (!wt.ok) {
          if (d.worktreeFallback === true && /不是 Git 仓库/.test(String(wt.msg || ''))) {
            wtFallbackMsg = wt.msg;
          } else {
            return { ok: false, msg: wt.msg };
          }
        } else {
          cwd = wt.worktreePath;
          wtMeta = {
            worktreePath: wt.worktreePath,
            worktreeBranch: wt.worktreeBranch,
            worktreeParentRepo: wt.worktreeParentRepo,
            ...(wt.worktreeBaseBranch ? { worktreeBaseBranch: wt.worktreeBaseBranch } : {}),
            ...(wt.worktreeBaseSha ? { worktreeBaseSha: wt.worktreeBaseSha } : {}),
          };
        }
      }
      gitBaseline = collectGitAudit(cwd);
      const meshEnv = cleanMeshEnv(d.meshEnv);
      const tool = ['codex', 'opencode', 'agy', 'kiro'].includes(d.tool) ? d.tool : 'claude';
      const model = cleanModelId(d.model) || undefined;
      const effort = normalizeEffort(d.effort) || undefined;
      r = await petCall('POST', '/control/launch', {
        cwd,
        prompt: d.prompt,
        tool,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        api: ['codex', 'opencode', 'agy', 'kiro'].includes(d.tool) ? undefined : api || undefined,
        ...(meshEnv ? { meshEnv } : {}),
      });
    } else if (d.t === 'resume' && typeof d.id === 'string' && (/^opencode:ses_[A-Za-z0-9]{6,80}$/.test(d.id) || /^(codex:|agy:|kiro:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(d.id))) {
      const f = sessionFile(d.id);
      let cwd = !f ? '' : (f.codex || f.opencode || f.agy || f.kiro) ? f.cwd || '' : records.lastCwd(f.file);
      if (!cwd && typeof d.cwd === 'string' && d.cwd.trim() && browse.enabled) {
        try { cwd = await browse.folder(d.cwd); } catch {}
      }
      if (!cwd) return { ok: false, msg: '这台电脑上找不到这个会话的记录' };
      const meshEnv = cleanMeshEnv(d.meshEnv);
      const resumeModel = resolveResumeModel(d.id, f, d.model);
      const effort = normalizeEffort(d.effort) || undefined;
      r = await petCall('POST', '/control/launch', {
        cwd,
        resume: d.id,
        ...(resumeModel ? { model: resumeModel } : {}),
        ...(effort ? { effort } : {}),
        api: /^(codex|opencode|agy|kiro):/.test(d.id) ? undefined : api || undefined,
        ...(meshEnv ? { meshEnv } : {}),
      });
    } else if (d.t === 'decide' && typeof d.id === 'string' && typeof d.perm === 'string' && ['allow', 'always', 'deny', 'defer', 'answer', 'chat'].includes(d.choice)) {
      r = await petCall('POST', '/control/decide', { session: d.id, id: d.perm, choice: d.choice, answers: d.choice === 'answer' ? d.answers : undefined });
    } else if (d.t === 'worktree-check') {
      if (typeof d.worktreePath !== 'string' || !d.worktreePath.trim()) return { ok: false, msg: '缺少 worktreePath 参数' };
      return checkGitWorktree(d.worktreePath, d.worktreeParentRepo || d.parentRepo || '', d.worktreeBranch || d.branch || '');
    } else if (d.t === 'worktree-remove') {
      if (typeof d.worktreePath !== 'string' || !d.worktreePath.trim()) return { ok: false, msg: '缺少 worktreePath 参数' };
      return removeGitWorktree(d.worktreePath, d.worktreeParentRepo || d.parentRepo || '', d.worktreeBranch || d.branch || '', d.force === true);
    } else if (d.t === 'check-run') {
      const pid = Number.isInteger(+d.pid) && +d.pid > 0 ? +d.pid : 0;
      const logFile = typeof d.logFile === 'string' ? d.logFile.trim() : '';
      const exitFile = typeof d.exitFile === 'string' && d.exitFile.trim() ? d.exitFile.trim() : (logFile ? `${logFile}.exit` : '');
      const readTail = (p) => {
        try {
          if (!p || !fs.existsSync(p)) return '';
          const st = fs.statSync(p);
          const sz = Math.min(st.size, 8192);
          const fd = fs.openSync(p, 'r');
          const buf = Buffer.alloc(sz);
          try { fs.readSync(fd, buf, 0, sz, Math.max(0, st.size - sz)); } finally { fs.closeSync(fd); }
          return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).slice(-15).join('\n');
        } catch { return ''; }
      };
      if (exitFile && fs.existsSync(exitFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(exitFile, 'utf8'));
          return {
            ok: true,
            exited: true,
            fromExitFile: true,
            exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : (parsed.ok ? 0 : 1),
            durationMs: Number(parsed.durationMs) || 0,
            endedAt: Number(parsed.endedAt) || 0,
            label: String(parsed.label || ''),
            tail: String(parsed.tail || '') || readTail(logFile),
          };
        } catch {}
      }
      let alive = null;
      if (pid > 0) {
        try { process.kill(pid, 0); alive = true; }
        catch (e) { alive = Boolean(e && e.code === 'EPERM'); }
      }
      return {
        ok: true,
        exited: alive === false,
        pidAlive: alive,
        tail: readTail(logFile),
      };
    } else {
      return { ok: false, msg: '无效请求' };
    }

    if (!r) return { ok: false, msg: '本机糖糖没在运行，没法操作' };
    if (r.ok === false && !petAllows) return { ok: false, msg: '糖糖菜单里没勾「允许远程控制」' };
    if (r.ok && d.t === 'launch' && gitBaselines) {
      const env = cleanMeshEnv(d.meshEnv);
      const baseSha = (typeof d.baselineHeadSha === 'string' && /^[0-9a-f]{40}$/i.test(d.baselineHeadSha))
        ? d.baselineHeadSha
        : (gitBaseline && gitBaseline.headSha ? gitBaseline.headSha : '');
      if (env && env.AME_NODE_ID && baseSha) gitBaselines.record(env.AME_NODE_ID, baseSha);
    }
    onAfterControl();
    return {
      ok: !!r.ok,
      ...(r.busy === true ? { busy: true } : {}),
      ...(r.gone === true ? { gone: true } : {}),
      ...(r.alreadyRunning === true ? { alreadyRunning: true } : {}),
      msg: typeof r.msg === 'string' ? r.msg.slice(0, 200) : '',
      mode: typeof r.mode === 'string' ? r.mode : undefined,
      screen: typeof r.screen === 'string' ? r.screen.slice(0, 9000) : undefined,
      ...(typeof r.output === 'string' && r.output ? { output: r.output.slice(0, 12000) } : {}),
      ...(r.picker && typeof r.picker === 'object' ? { picker: r.picker } : {}),
      ...(r.ok && wtMeta ? wtMeta : {}),
      ...(r.ok && wtFallbackMsg ? { worktreeFallback: true, worktreeFallbackReason: wtFallbackMsg } : {}),
      ...((r.ok || r.alreadyRunning === true) && (d.t === 'launch' || d.t === 'resume') && Number.isInteger(r.pid) && r.pid > 0 ? { launchPid: r.pid } : {}),
      ...(r.ok && gitBaseline && gitBaseline.isGit ? { gitBaseline } : {}),
    };
  }

  return { pet, controlOn, isPetUp, petCall, pollPet, control };
}

module.exports = { createPetClient, apiOf, resolveResumeModel };
