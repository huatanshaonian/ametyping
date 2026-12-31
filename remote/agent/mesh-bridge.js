'use strict';
// Local loopback bridge (127.0.0.1:3941) for AmeMesh CLI/MCP tools, Windose MCP proxy,
// offline event queue, and folder file-ready triggers.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { collectGitAudit } = require('./worktree');
const { extractToolHint, resolveSessionByPids, createToolCallTracker } = require('./caller-identity');

const MCP_MAX = 100 * 1024 * 1024;
const IGNORED_WATCH_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.idea', '.vs']);

function globToRegex(glob = '*') {
  const normalized = String(glob || '*').replace(/\\/g, '/');
  if (!normalized || normalized === '*') return /^.*$/;
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function scanDirFiles(dirPath, globRe, maxDepth = 4, maxFiles = 5000, matchRelPath = false) {
  const depthLimit = Math.max(1, Math.min(6, Math.floor(+maxDepth || 4)));
  const fileLimit = Math.max(1, Math.floor(+maxFiles || 5000));
  const useRelPath = matchRelPath || globRe.source.includes('/');
  const result = [];

  function walk(curDir, relPrefix, depth) {
    if (result.length >= fileLimit || depth > depthLimit) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (result.length >= fileLimit) break;
      const fullPath = path.join(curDir, ent.name);
      const relPath = relPrefix ? path.join(relPrefix, ent.name) : ent.name;
      if (ent.isFile()) {
        const target = useRelPath ? relPath.replace(/\\/g, '/') : ent.name;
        if (globRe.test(target)) {
          try {
            const st = fs.statSync(fullPath);
            result.push({ relPath, size: st.size, mtimeMs: st.mtimeMs });
          } catch {}
        }
      } else if (ent.isDirectory() && !IGNORED_WATCH_DIRS.has(ent.name) && depth < depthLimit) {
        walk(fullPath, relPath, depth + 1);
      }
    }
  }
  walk(dirPath, '', 1);
  return result;
}

function createMeshBridge({
  name,
  controlEnabled,
  mcpEnabled,
  meshPort,
  meshTokenFile,
  stateList,
  petMap = null,
  refreshPet = null,
  getHarness = null,
  sendJSON,
  isOnline,
  gitBaselines = null, // git-baselines.js store: per-node HEAD at launch / task claim (diff base for in-place nodes)
}) {
  const meshPending = new Map();
  const mcpPending = new Map();
  const voicePending = new Map();
  const todoPending = new Map();
  const toolHints = createToolCallTracker();
  const MESH_TOKEN = crypto.randomBytes(24).toString('hex');

  let meshFolderTriggers = [];
  const folderWatchState = new Map();

  function savePendingMeshEvent(evt) {
    try {
      const dir = path.join(os.homedir(), '.ametyping');
      fs.mkdirSync(dir, { recursive: true });
      const pendingFile = path.join(dir, 'pending-mesh-events.json');
      let list = [];
      try {
        list = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
        if (!Array.isArray(list)) list = [];
      } catch {}
      list.push(evt);
      const tmpFile = `${pendingFile}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmpFile, JSON.stringify(list, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpFile, pendingFile);
    } catch {}
  }

  function flushPendingMeshEvents() {
    if (!isOnline()) return;
    const pendingFile = path.join(os.homedir(), '.ametyping', 'pending-mesh-events.json');
    if (!fs.existsSync(pendingFile)) return;
    const flushingFile = `${pendingFile}.flushing-${Date.now()}`;
    try {
      fs.renameSync(pendingFile, flushingFile);
    } catch {
      return;
    }
    try {
      const events = JSON.parse(fs.readFileSync(flushingFile, 'utf8'));
      if (Array.isArray(events) && events.length > 0) {
        if (!isOnline()) {
          // Connection dropped mid-flush: restore queue file instead of dropping events
          try { fs.renameSync(flushingFile, pendingFile); } catch {}
          return;
        }
        for (const evt of events) {
          const rid = 'evt_' + crypto.randomBytes(4).toString('hex');
          sendJSON({ ...evt, t: 'mesh-req', rid, op: 'event', fromMachine: name });
        }
      }
    } catch {}
    try { fs.unlinkSync(flushingFile); } catch {}
  }

  function mcpCall(req, res, out) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch { return out(400, { ok: false, msg: 'invalid json' }); }
      if (!mcpEnabled) return out(200, { ok: false, msg: '这台电脑的 agent 关掉了 MCP 转发（agent.json 里 "mcp": false）' });
      if (!['literature', 'research', 'hpc', 'memory'].includes(d.service) || !['info', 'call', 'pdf', 'prefetch'].includes(d.op)) {
        return out(400, { ok: false, msg: '不支持的请求' });
      }
      if (!isOnline()) return out(200, { ok: false, msg: '本机 agent 还没连上看板服务器' });
      const rid = 'mcp-' + crypto.randomBytes(8).toString('hex');
      const timer = setTimeout(() => {
        if (mcpPending.delete(rid)) out(200, { ok: false, msg: '看板服务器响应超时' });
      }, d.op === 'pdf' ? 600e3 : d.op === 'prefetch' ? 2500 : 120e3);
      if (timer.unref) timer.unref();
      mcpPending.set(rid, {
        parts: [],
        size: 0,
        done: (r) => {
          clearTimeout(timer);
          const { t, rid: _r, file, ...rest } = r;
          const p = mcpPending.get(rid);
          mcpPending.delete(rid);
          if (file && p) {
            const buf = Buffer.concat(p.parts);
            if (buf.length !== file.bytes) return out(200, { ok: false, msg: 'PDF 传到一半断了' });
            res.writeHead(200, {
              'Content-Type': 'application/pdf',
              'Content-Length': buf.length,
              'X-Job': encodeURIComponent(JSON.stringify(file.job || null)),
            });
            return res.end(buf);
          }
          out(200, rest);
        },
      });
      sendJSON({
        t: 'mcp-req',
        rid,
        service: d.service,
        op: d.op,
        args: d.args && typeof d.args === 'object' ? d.args : {},
        client: String(d.client || '').slice(0, 40),
      });
    });
  }

  function mcpFromServer(d) {
    const p = mcpPending.get(d.rid);
    if (!p) return;
    if (d.t === 'mcp-chunk') {
      const b = Buffer.from(String(d.b64 || ''), 'base64');
      p.size += b.length;
      if (p.size > MCP_MAX) return p.done({ ok: false, msg: '文件太大' });
      p.parts.push(b);
    } else {
      p.done(d);
    }
  }

  function onMeshRes(d) {
    const f = meshPending.get(d.rid);
    if (f) {
      meshPending.delete(d.rid);
      f(d);
    }
  }

  function onClippyVoiceRes(d) {
    const f = voicePending.get(d.rid);
    if (f) {
      voicePending.delete(d.rid);
      f(d);
    }
  }

  function onPetTodosRes(d) {
    const f = todoPending.get(d.rid);
    if (f) {
      todoPending.delete(d.rid);
      f(d);
    }
  }

  function petTodosCall(req, res, out) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 262144) req.destroy(); });
    req.on('end', () => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch { return out(400, { ok: false, msg: 'invalid json' }); }
      if (!isOnline()) return out(200, { ok: false, msg: '本机 agent 尚未连接上群晖服务器' });
      const rid = 'td-' + crypto.randomBytes(8).toString('hex');
      const timer = setTimeout(() => {
        if (todoPending.delete(rid)) out(200, { ok: false, msg: '重要计划同步超时' });
      }, 25000);
      if (timer.unref) timer.unref();
      todoPending.set(rid, (reply) => {
        clearTimeout(timer);
        const { t, rid: _r, ...rest } = reply;
        out(200, rest);
      });
      sendJSON({
        t: 'pet-todos-req',
        rid,
        op: typeof d.op === 'string' ? d.op : 'list',
        data: d.data && typeof d.data === 'object' ? d.data : {},
      });
    });
  }

  function clippyVoiceCall(req, res, out) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 6 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      let d = {};
      try { d = JSON.parse(body || '{}'); } catch { return out(400, { ok: false, msg: 'invalid json' }); }
      if (!isOnline()) return out(200, { ok: false, msg: '本机 agent 尚未连接上群晖服务器' });
      const rid = 'cv-' + crypto.randomBytes(8).toString('hex');
      const timer = setTimeout(() => {
        if (voicePending.delete(rid)) out(200, { ok: false, msg: 'Clippy 语音响应超时' });
      }, 90000);
      if (timer.unref) timer.unref();
      voicePending.set(rid, (reply) => {
        clearTimeout(timer);
        const { t, rid: _r, ...rest } = reply;
        out(200, rest);
      });
      sendJSON({
        t: 'clippy-voice-req',
        rid,
        machine: name,
        op: typeof d.op === 'string' ? d.op : '',
        classify: d.classify && typeof d.classify === 'object' ? d.classify : null,
        ...(Array.isArray(d.titles) ? { titles: d.titles.slice(0, 32) } : {}),
        audioBase64: typeof d.audioBase64 === 'string' ? d.audioBase64 : '',
        mimeType: typeof d.mimeType === 'string' ? d.mimeType : 'audio/webm',
        text: typeof d.text === 'string' ? d.text : '',
        conversationId: typeof d.conversationId === 'string' ? d.conversationId : '',
        history: Array.isArray(d.history) ? d.history.slice(-12) : [],
        petState: d.petState && typeof d.petState === 'object' ? d.petState : {},
      });
    });
  }

  function onDisconnect() {
    for (const p of [...mcpPending.values()]) p.done({ ok: false, msg: '和看板服务器的连接断了' });
    for (const [rid, f] of [...meshPending.entries()]) {
      meshPending.delete(rid);
      f({ ok: false, msg: '和看板服务器的连接断了' });
    }
    for (const [rid, f] of [...voicePending.entries()]) {
      voicePending.delete(rid);
      f({ ok: false, msg: '和看板服务器的连接断了' });
    }
    for (const [rid, f] of [...todoPending.entries()]) {
      todoPending.delete(rid);
      f({ ok: false, msg: '和看板服务器的连接断了' });
    }
  }

  function sendMcpStatus() {
    let clients = [];
    const h = typeof getHarness === 'function' ? getHarness() : null;
    const checkInstalled = (id, fallback) => {
      if (!h || typeof h.find !== 'function') return undefined;
      try { return Boolean(h.find(id)); } catch { return Boolean(fallback); }
    };
    try {
      clients = require('../../install-mesh-mcp')
        .status()
        .map(({ id, label, present, servers, error }) => {
          const inst = checkInstalled(id, present);
          return { id, label, present, ...(typeof inst === 'boolean' ? { installed: inst } : {}), servers, error };
        });
    } catch {}
    sendJSON({
      t: 'mcp-status',
      clients,
      forward: mcpEnabled,
      auto: controlEnabled && !process.env.AME_NO_MCP_INSTALL && meshPort === 3941,
    });
  }

  function startMeshBridge() {
    const srv = http.createServer((req, res) => {
      const out = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers.origin || req.headers['x-ame-mesh'] !== MESH_TOKEN) return out(403, { ok: false, msg: 'unauthorized' });
      if (req.method === 'GET' && req.url === '/mesh/local-info') {
        return out(200, {
          ok: true,
          machine: name,
          online: isOnline(),
          sessions: stateList().map((s) => ({ id: s.id, label: s.label, project: s.project, state: s.state })),
        });
      }
      if (req.method === 'POST' && req.url === '/mcp/call') return mcpCall(req, res, out);
      if (req.method === 'POST' && req.url === '/clippy/voice') return clippyVoiceCall(req, res, out);
      if (req.method === 'POST' && req.url === '/pet/todos') return petTodosCall(req, res, out);
      if (req.method === 'POST' && req.url === '/mesh/tool-hint') {
        let hBody = '';
        req.setEncoding('utf8');
        req.on('data', (c) => { hBody += c; if (hBody.length > 16384) req.destroy(); });
        req.on('end', () => {
          let h = {};
          try { h = JSON.parse(hBody || '{}'); } catch { return out(400, { ok: false }); }
          const recorded = toolHints.record(h);
          return out(200, { ok: recorded });
        });
        return;
      }
      if (req.method !== 'POST' || req.url !== '/mesh/rpc') return out(404, { ok: false });
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on('end', async () => {
        let d = {};
        try { d = JSON.parse(body || '{}'); } catch { return out(400, { ok: false, msg: 'invalid json' }); }
        if (!isOnline()) {
          if (d.op === 'event') {
            savePendingMeshEvent(d);
            return out(200, { ok: true, queued: true, msg: 'agent 离线，事件已加入暂存队列，将在重新连接时自动上报' });
          }
          return out(200, { ok: false, msg: '本机 agent 尚未连接上群晖服务器' });
        }
        const callerPids = Array.isArray(d.callerPids) ? d.callerPids : [];
        delete d.callerPids;
        const rawSid = String(d.sessionId || d.fromSessionId || '').trim();
        if (!rawSid && d.op && !['event', 'launch_stage', 'bind_session', 'session_roles'].includes(d.op)) {
          let resolvedSid = callerPids.length ? resolveSessionByPids(callerPids, petMap) : '';
          if (!resolvedSid && callerPids.length && typeof refreshPet === 'function') {
            try { await Promise.race([Promise.resolve(refreshPet()), new Promise((r) => setTimeout(r, 800))]); } catch {}
            resolvedSid = resolveSessionByPids(callerPids, petMap);
          }
          if (!resolvedSid) {
            resolvedSid = toolHints.match({ op: d.op, cwd: d.callerCwd || '', hint: extractToolHint(d.op, d) });
          }
          if (resolvedSid) {
            d.sessionId = resolvedSid;
            if (!d.fromSessionId) d.fromSessionId = resolvedSid;
          }
        }
        const callerNodeId = String(d.fromNodeId || d.nodeId || '');
        const hasCwd = typeof d.callerCwd === 'string' && d.callerCwd.trim();
        if ((d.op === 'report' || (d.op === 'board_post' && d.done === true)) && hasCwd) {
          const baseSha = gitBaselines ? gitBaselines.headOf(callerNodeId) : '';
          if (!d.gitAudit) {
            d.gitAudit = collectGitAudit(d.callerCwd.trim(), { baseSha });
          } else if (d.gitAudit.isGit && (!Array.isArray(d.gitAudit.committedFiles) || !d.gitAudit.repoRoot)) {
            // A caller-built audit may lack the repo root (absolute boundaries then cannot be made relative)
            // or the commits since the node's baseline: fill them in from the local repository.
            const fresh = collectGitAudit(d.callerCwd.trim(), { baseSha });
            if (fresh && fresh.isGit) {
              if (!d.gitAudit.headSha && fresh.headSha) d.gitAudit.headSha = fresh.headSha;
              if (!d.gitAudit.repoRoot && fresh.repoRoot) d.gitAudit.repoRoot = fresh.repoRoot;
              if (!Array.isArray(d.gitAudit.committedFiles) && Array.isArray(fresh.committedFiles)) d.gitAudit.committedFiles = fresh.committedFiles;
            }
          }
        }
        // Claiming a task starts a new unit of work: snapshot the tree so the next audit only counts what
        // this task changes (the server stores it as the node's new gitBaseline).
        if (d.op === 'task' && d.action === 'claim' && hasCwd) {
          const snap = collectGitAudit(d.callerCwd.trim());
          if (snap && snap.isGit) {
            d.gitBaseline = snap;
            if (gitBaselines && snap.headSha) gitBaselines.record(callerNodeId, snap.headSha);
          }
        }
        const rid = 'mrpc-' + crypto.randomBytes(8).toString('hex');
        const timer = setTimeout(() => {
          if (meshPending.delete(rid)) out(200, { ok: false, msg: '群晖服务器响应超时' });
        }, 20000);
        if (timer.unref) timer.unref();
        meshPending.set(rid, (reply) => {
          clearTimeout(timer);
          const { t, rid: _r, ...rest } = reply;
          out(200, rest);
        });
        sendJSON({ ...d, t: 'mesh-req', rid, fromMachine: d.fromMachine || name });
      });
    });
    srv.on('error', () => {});
    srv.listen(meshPort, '127.0.0.1', () => {
      try {
        const boundPort = (srv.address() && srv.address().port) || meshPort;
        fs.mkdirSync(path.dirname(meshTokenFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(meshTokenFile, JSON.stringify({ port: boundPort, token: MESH_TOKEN, machine: name }), { mode: 0o600 });
      } catch {}
      if (controlEnabled && !process.env.AME_NO_MCP_INSTALL && meshPort === 3941) {
        try { require('../../install-mesh-mcp').installAll({ quiet: true }); } catch {}
      }
      sendMcpStatus();
    });
    srv.unref();

    const folderPollMs = +process.env.AME_FOLDER_POLL_MS || 15000;
    const folderTimer = setInterval(pollFolderTriggers, folderPollMs);
    if (folderTimer.unref) folderTimer.unref();
    return srv;
  }

  function pollFolderTriggers() {
    for (const trig of meshFolderTriggers) {
      if (!trig || !trig.path) continue;
      let state = folderWatchState.get(trig.id);
      if (!state) {
        state = { initialized: false, files: new Map() };
        folderWatchState.set(trig.id, state);
      }
      const globStr = trig.glob || '*';
      const globRe = globToRegex(globStr);
      const matchRelPath = /[\\/]/.test(globStr);
      const maxDepth = Math.max(1, Math.min(6, Math.floor(+(trig.maxDepth || 4))));
      const scanned = scanDirFiles(trig.path, globRe, maxDepth, 5000, matchRelPath);
      const scannedKeys = new Set();
      const readyFiles = [];

      if (!state.initialized) {
        for (const f of scanned) state.files.set(f.relPath, { size: f.size, mtimeMs: f.mtimeMs, stableCount: 2 });
        state.initialized = true;
        continue;
      }

      for (const f of scanned) {
        scannedKeys.add(f.relPath);
        const prev = state.files.get(f.relPath);
        if (!prev || prev.size !== f.size || prev.mtimeMs !== f.mtimeMs) {
          state.files.set(f.relPath, { size: f.size, mtimeMs: f.mtimeMs, stableCount: 1 });
        } else if (prev.stableCount === 1) {
          prev.stableCount = 2;
          readyFiles.push(f.relPath);
        }
      }

      for (const key of state.files.keys()) {
        if (!scannedKeys.has(key)) state.files.delete(key);
      }

      if (readyFiles.length > 0) {
        const rid = 'evt_' + crypto.randomBytes(4).toString('hex');
        sendJSON({
          t: 'mesh-req',
          rid,
          op: 'event',
          fromMachine: name,
          projectId: trig.projectId,
          triggerId: trig.id,
          source: 'folder',
          kind: 'files_ready',
          path: trig.path,
          files: readyFiles,
          label: trig.label,
        });
      }
    }
  }

  function updateMeshFolderTriggers(triggers) {
    meshFolderTriggers = Array.isArray(triggers) ? triggers : [];
    const curIds = new Set(meshFolderTriggers.map((t) => t.id));
    for (const id of folderWatchState.keys()) {
      if (!curIds.has(id)) folderWatchState.delete(id);
    }
  }

  return {
    startMeshBridge,
    onMeshRes,
    onClippyVoiceRes,
    onPetTodosRes,
    mcpFromServer,
    sendMcpStatus,
    updateMeshFolderTriggers,
    flushPendingMeshEvents,
    onDisconnect,
  };
}

module.exports = { createMeshBridge, globToRegex, scanDirFiles };
