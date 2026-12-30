// AmeTyping's OpenCode plugin (server part).
//
// OpenCode's server knows every session, its messages and its permission prompts, so this plugin needs neither
// terminal scraping nor a hook process. It:
//   * forwards session progress to Ame's local service (127.0.0.1:3940, the same /event endpoints the Claude Code
//     and Codex hooks use), so the pet panel and the Windose dashboard show OpenCode sessions like the others;
//   * appends the conversation to ~/.ametyping/opencode/sessions/<id>.jsonl in the slim record format the dashboard
//     archives (what you and the model said in full, each tool call one line, tool output left out);
//   * offers a loopback control endpoint so Ame can reply into a session, interrupt it, or read its conversation;
//   * asks Ame about permission prompts and answers them through ctx.permission.reply -- the terminal asks at the
//     same time, and either side can answer.
//
// Install with `node install-opencode-plugin.js` (adds this directory to ~/.config/opencode/opencode.json).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { recordsForMessages, mapEvent, screenText, toolLine, projectOf, cut, formToAskInput, answersToFormReply } from './protocol.js';

const AME_PORT = +process.env.AME_PORT || 3940;
const MESH_PORT = +process.env.AME_MESH_PORT || +process.env.AME_MESH_BRIDGE_PORT || 3941;
const HOME = os.homedir();
const ROOT = process.env.OPENCODE_AME_HOME || path.join(HOME, '.ametyping', 'opencode');
const SESSIONS = path.join(ROOT, 'sessions');
const BRIDGES = path.join(ROOT, 'bridges');
const SUBAGENTS = path.join(ROOT, 'subagents');
const PERMISSION_WAIT = 3610e3;   // Ame's card waits an hour; outlive it a little
// the stream carries a delta for every token: only these say something Ame acts on (the mirror is refreshed after them)
const WATCH = new Set([
  'session.created', 'session.inbox.delivered', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted', 'session.compaction.started', 'session.compaction.ended',
  'session.retry.scheduled', 'session.status', 'session.text.ended', 'session.tool.called', 'session.tool.success',
  'session.tool.failed', 'session.renamed', 'session.deleted', 'session.idle', 'session.model.selected',
  'session.usage.updated', 'permission.asked', 'permission.replied',
  'form.created', 'form.replied', 'form.cancelled',
]);
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function writeJson(file, value, mode = 0o600) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value) + '\n', { mode });
    fs.renameSync(tmp, file);
  } catch {}
}
function append(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 });
  } catch {}
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
  });
}

export default {
  id: 'ametyping',
  async setup(ctx) {
    const directory = (ctx.location && ctx.location.directory)
      || (ctx.location && ctx.location.project && ctx.location.project.canonical) || process.cwd();
    const location = norm(directory);
    const token = crypto.randomBytes(32).toString('hex');
    const bridgeId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const state = new Map();          // sessionID -> per-session bookkeeping
    const ownerCache = new Map();     // sessionID -> this instance's location owns it (events without a location)
    const childSessions = new Map();  // childSessionID -> { id, parentID, type, name, desc, state, act, t0, last, end }
    const eventsSeen = new Set();     // de-duplicated event ids (a plugin can be loaded more than once per location)
    const eventOrder = [];

    function writeSubagents(parentID) {
      if (!/^ses_[A-Za-z0-9]{6,100}$/.test(String(parentID || ''))) return;
      const agents = [...childSessions.values()].filter((c) => c.parentID === parentID)
        .map(({ id, type, name, desc, state: st, act, t0, last, end }) => ({ id, type, name, desc, state: st, act, t0, last, end }));
      writeJson(path.join(SUBAGENTS, `${parentID}.json`), { v: 1, parentID, updated: Date.now(), agents });
    }

    // ---------- one session's local files and cached messages ----------
    const mirrorOf = (id) => path.join(SESSIONS, `${id}.jsonl`);
    const metaOf = (id) => path.join(SESSIONS, `${id}.json`);
    const sessionState = (id) => {
      let s = state.get(id);
      if (s) return s;
      s = { id, seen: new Set(), timer: null, msgs: null, lastText: '', doneAt: 0, title: '', cwd: directory, tokens: null, pending: new Map(), pendingForms: new Map(), lastSent: '', metaAt: 0, model: null };
      const file = mirrorOf(id);
      try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          const o = JSON.parse(line);
          if (o && typeof o.uuid === 'string') s.seen.add(o.uuid);
          if (o && o.type === 'meta') { s.title = o.title || s.title; s.cwd = o.cwd || s.cwd; if (o.modelProvider) s.model = { providerID: o.modelProvider, id: o.modelID || '' }; }
          else if (o && o.role === 'title' && o.text) s.title = String(o.text);
        }
      } catch {}
      state.set(id, s);
      return s;
    };

    function writeSessionFile(s, force = false) {
      const now = Date.now();
      if (!force && now - s.metaAt < 1000) return;
      s.metaAt = now;
      writeJson(metaOf(s.id), {
        v: 1, id: s.id, provider: 'opencode', pid: process.pid, bridge: bridgeId, port, token,
        directory, cwd: s.cwd || directory, title: s.title || '', modelProvider: s.model && s.model.providerID, modelID: s.model && s.model.id,
        transcript: mirrorOf(s.id), updated: Date.now(),
      });
    }

    async function refreshMeta(s) {
      try {
        const info = await ctx.session.get({ sessionID: s.id });
        if (info) {
          if (typeof info.title === 'string') s.title = info.title;
          if (info.location && typeof info.location.directory === 'string') s.cwd = info.location.directory;
          if (info.tokens && typeof info.tokens === 'object') s.tokens = info.tokens;
          if (info.model && typeof info.model === 'object' && typeof info.model.providerID === 'string') s.model = { providerID: info.model.providerID, id: String(info.model.id || '') };
        }
      } catch {}
      writeSessionFile(s);
    }

    // ---------- the conversation mirror ----------
    // One mirror file can be written by more than one plugin instance (a plugin loaded again, or another location's
    // instance seeing an event that carries no location). A small lock file plus a look at the file's tail makes
    // "append this record" idempotent: whoever gets there second sees the uuid and skips it.
    let syncing = new Map();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function lock(file, timeout = 3000) {
      const lf = `${file}.lock`, t0 = Date.now();
      for (;;) {
        try {
          const fd = fs.openSync(lf, 'wx');
          try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
          return lf;
        } catch (e) {
          if (e.code !== 'EEXIST') return null;
          try {
            const st = fs.statSync(lf);
            if (Date.now() - st.mtimeMs > 15000) { fs.unlinkSync(lf); continue; }   // a writer that died
          } catch {}
          if (Date.now() - t0 >= timeout) return null;
          await sleep(25);
        }
      }
    }
    const unlock = (lf) => { try { fs.unlinkSync(lf); } catch {} };
    function tailIds(file, bytes = 2e6) {
      const ids = new Set();
      try {
        const st = fs.statSync(file), n = Math.min(st.size, bytes);
        const buf = Buffer.alloc(n), fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, buf, 0, n, st.size - n); } finally { fs.closeSync(fd); }
        for (const line of buf.toString('utf8').split('\n')) {
          if (!line.includes('"uuid"')) continue;
          try { const o = JSON.parse(line); if (o && typeof o.uuid === 'string') ids.add(o.uuid); } catch {}
        }
      } catch {}
      return ids;
    }
    function scheduleSync(s) {
      clearTimeout(s.timer);
      s.timer = setTimeout(() => sync(s).catch(() => {}), 220);
    }
    async function sync(s) {
      if (syncing.has(s.id)) return syncing.get(s.id);
      const run = (async () => {
        let msgs;
        try { msgs = await ctx.session.context({ sessionID: s.id }); } catch { return; }
        s.msgs = msgs;
        const file = mirrorOf(s.id);
        const recs = recordsForMessages(msgs, s.cwd || directory, Date.now(), s.model).filter((r) => r.uuid && !s.seen.has(r.uuid));
        const titleKey = s.title && s.title !== s.lastSent ? `title:${s.title}` : '';
        s.lastSent = s.title || '';
        let empty = true;
        try { empty = fs.statSync(file).size === 0; } catch {}
        if (!empty && !recs.length && (!titleKey || s.seen.has(titleKey))) return;
        const lf = await lock(file);
        if (!lf) {                                             // another instance is writing: look again in a moment
          clearTimeout(s.retry);
          s.retry = setTimeout(() => scheduleSync(s), 400);
          s.retry.unref?.();
          return;
        }
        try {
          let stillEmpty = true;
          try { stillEmpty = fs.statSync(file).size === 0; } catch {}
          if (stillEmpty) append(file, { v: 1, type: 'meta', id: s.id, cwd: s.cwd || directory, title: s.title || '', modelProvider: s.model && s.model.providerID, modelID: s.model && s.model.id, timestamp: new Date().toISOString() });
          const have = tailIds(file);
          if (titleKey && !have.has(titleKey) && !s.seen.has(titleKey)) {
            s.seen.add(titleKey);
            append(file, { v: 1, uuid: titleKey, timestamp: new Date().toISOString(), cwd: s.cwd || directory, role: 'title', text: s.title });
          }
          for (const rec of recs) {
            if (have.has(rec.uuid)) { s.seen.add(rec.uuid); continue; }   // written by another instance meanwhile
            append(file, rec);
            s.seen.add(rec.uuid);
            have.add(rec.uuid);
          }
        } finally { unlock(lf); }
      })();
      syncing.set(s.id, run);
      try { await run; } finally { syncing.delete(s.id); }
    }

    // ---------- Ame's local endpoints ----------
    function ame(method, p, body, timeout = 1200, signal) {
      return new Promise((resolve) => {
        const data = body ? JSON.stringify(body) : '';
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        let req;
        try {
          req = http.request({ host: '127.0.0.1', port: AME_PORT, method, path: p, timeout,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
            let b = ''; res.setEncoding('utf8');
            res.on('data', (c) => { b += c; if (b.length > 4e6) req.destroy(); });
            res.on('end', () => { try { finish(res.statusCode === 200 ? JSON.parse(b) : null); } catch { finish(null); } });
          });
        } catch { return finish(null); }
        req.on('timeout', () => req.destroy());
        req.on('error', () => finish(null));
        if (signal) signal.addEventListener('abort', () => { try { req.destroy(); } catch {} finish(null); }, { once: true });
        req.end(data);
      });
    }
    function sendEvent(s, name, extra = {}) {
      const body = {
        provider: 'opencode', session: s.id, cwd: s.cwd || directory, project: projectOf(s.cwd || directory),
        title: s.title || undefined, transcript: mirrorOf(s.id), pid: process.pid, eventAt: Date.now(), text: extra.text || '',
        hookEvent: extra.hookEvent, modelProvider: s.model && s.model.providerID, modelID: s.model && s.model.id,
        ...(extra.turnEnded === true ? { turnEnded: true } : {}),
        ...(extra.compacting === true ? { compacting: true } : {}),
        ...(extra.forceIdle === true ? { forceIdle: true } : {}),
        ...(typeof extra.asking === 'boolean' ? { asking: extra.asking } : {}),
        ...(extra.replyWaiting === true ? { replyWaiting: true } : {}),
      };
      ame('POST', `/event/${name}`, body, 1500).catch(() => {});
    }
    function reportMeshToolHint(sessionId, toolName, input, cwd = '') {
      const m = /(?:^|__|[_./:-])mesh_(board_post|board_read|status|scope|tree|note|spawn|send|report|review|transfer|run|trigger|task|decision|channel|workspace|track|queue)$/i.exec(String(toolName || '').trim());
      if (!m) return;
      const op = m[1].toLowerCase();
      let token = '';
      let port = MESH_PORT;
      try {
        const auth = JSON.parse(fs.readFileSync(path.join(HOME, '.ametyping', `mesh-token-${MESH_PORT}`), 'utf8'));
        token = String(auth.token || '');
        if (Number(auth.port) > 0) port = Number(auth.port);
      } catch { return; }
      if (!token) return;
      const d = input && typeof input === 'object' ? input : {};
      const cl = (v, n = 60) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
      const norm = (p) => {
        const s = String(p || '').trim().replace(/[\\/]+$/, '');
        return /^[A-Za-z]:/.test(s) ? s.replace(/[\\/]+/g, '\\').toLowerCase() : s.replace(/\/+/g, '/');
      };
      const hint = op === 'spawn' ? [cl(d.machine, 40), norm(d.cwd), cl(d.alias, 40), cl(d.mode, 16)].filter(Boolean).join('|')
        : op === 'send' ? [cl(d.toNodeId || d.toSessionId, 60), cl(d.text, 48)].filter(Boolean).join('|')
        : op === 'board_post' ? [cl(d.projectId, 40), cl(d.channel, 24), cl(d.text, 48)].filter(Boolean).join('|')
        : cl(d.projectId || d.nodeId || d.title || d.action, 48);
      const data = JSON.stringify({ sessionId, op, cwd: String(cwd || '').slice(0, 500), hint, ts: Date.now() });
      try {
        const req = http.request({
          host: '127.0.0.1', port, method: 'POST', path: '/mesh/tool-hint', timeout: 400,
          headers: { 'X-Ame-Mesh': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        }, (res) => { res.resume(); });
        req.on('timeout', () => { try { req.destroy(); } catch {} });
        req.on('error', () => {});
        req.end(data);
      } catch {}
    }

    // ---------- permissions: the card waits in Ame, the terminal's own prompt stays usable ----------
    function askPermission(s, d) {
      const controller = new AbortController();
      s.pending.set(d.id, controller);
      const body = {
        provider: 'opencode', session: s.id, tool: String(d.action || 'permission'), input: { resources: d.resources || [], message: d.message, metadata: d.metadata },
        suggestions: Array.isArray(d.save) ? d.save : [], project: projectOf(s.cwd || directory), cwd: s.cwd || directory,
        transcript: mirrorOf(s.id), pid: process.pid, agentId: '', subagent: '',
      };
      (async () => {
        const answer = await ame('POST', '/permission', body, PERMISSION_WAIT, controller.signal);
        s.pending.delete(d.id);
        const choice = answer && answer.choice;
        const decision = choice === 'deny' ? 'reject' : choice === 'always' ? 'always' : choice === 'allow' ? 'once' : null;
        if (!decision) return;                        // timed out / answered in the terminal: OpenCode's own prompt decides
        try { await ctx.permission.reply({ sessionID: s.id, requestID: d.id, decision }); } catch {}
      })().catch(() => s.pending.delete(d.id));
    }

    function askForm(s, form) {
      if (!form || !form.id) return;
      const input = formToAskInput(form);
      if (!input) return;
      const controller = new AbortController();
      s.pendingForms.set(form.id, controller);
      const body = {
        provider: 'opencode', session: s.id, tool: 'AskUserQuestion', ask: true, input,
        suggestions: [], project: projectOf(s.cwd || directory), cwd: s.cwd || directory,
        transcript: mirrorOf(s.id), pid: process.pid, agentId: '', subagent: '',
      };
      (async () => {
        const answer = await ame('POST', '/permission', body, PERMISSION_WAIT, controller.signal);
        s.pendingForms.delete(form.id);
        const choice = answer && answer.choice;
        const formApi = ctx.form || (ctx.session && ctx.session.form);
        if (choice === 'answer' && answer.answers && formApi && typeof formApi.reply === 'function') {
          try { await formApi.reply({ sessionID: s.id, formID: form.id, answer: answersToFormReply(form, answer.answers) }); } catch {}
        } else if ((choice === 'deny' || choice === 'chat') && formApi && typeof formApi.cancel === 'function') {
          try { await formApi.cancel({ sessionID: s.id, formID: form.id }); } catch {}
        }
      })().catch(() => s.pendingForms.delete(form.id));
    }

    // ---------- the event stream ----------
    async function onEvent(ev) {
      if (!ev || typeof ev.type !== 'string') return;
      if (ev.location && ev.location.directory && norm(ev.location.directory) !== location) return;
      if (ev.id) {
        if (eventsSeen.has(ev.id)) return;
        eventsSeen.add(ev.id); eventOrder.push(ev.id);
        if (eventOrder.length > 2000) eventsSeen.delete(eventOrder.shift());
      }
      const d = ev.data || {};
      const sid = d.sessionID || (d.form && d.form.sessionID);
      if (!sid) return;
      // Most events carry their location; a few do not, and every plugin instance of this server would then handle
      // them. Ask the server which location the session belongs to, and leave it to that instance.
      if (!(ev.location && ev.location.directory)) {
        let ours = ownerCache.get(sid);
        if (ours === undefined) {
          try {
            const info = await ctx.session.get({ sessionID: sid });
            const dir = info && info.location && info.location.directory;
            ours = !dir || norm(dir) === location;
            ownerCache.set(sid, ours);
          } catch { ours = true; }                         // unknown: the mirror lock still keeps one copy
        }
        if (!ours) return;
      }
      // Full event journal includes deltas and children, after owner/id checks and before the display filter.
      // Foreign tool events are evidence, never a replay queue.
      if(/^ses_[A-Za-z0-9]{6,100}$/.test(sid))append(path.join(ROOT,'events',sid+'.jsonl'),ev);
      if(!WATCH.has(ev.type))return;
      // a child session (the subagent tool): track its lifecycle under its parent for the dashboard's subagents bar
      if (ev.type === 'session.created' && d.parentID) {
        const now = Date.now();
        childSessions.set(sid, {
          id: sid, parentID: d.parentID, type: cut(d.agent || d.type || 'subagent', 40) || 'subagent',
          name: d.title ? cut(d.title, 40) : undefined, desc: cut(d.title || d.description || '', 120),
          state: 'run', act: '启动中', t0: now, last: now,
        });
        writeSubagents(d.parentID);
        return;
      }
      if (childSessions.has(sid)) {
        const c = childSessions.get(sid);
        const now = Date.now();
        c.last = now;
        if (ev.type === 'session.renamed' && d.title) { c.name = cut(d.title, 40); if (!c.desc) c.desc = cut(d.title, 120); }
        else if (ev.type === 'session.execution.started') { c.state = 'run'; c.act = '思考中'; c.end = undefined; }
        else if (ev.type === 'session.tool.called') { c.state = 'run'; c.act = cut(toolLine(d.name || 'tool', d.input || {}), 120); }
        else if (ev.type === 'session.execution.succeeded') { c.state = 'done'; c.act = ''; c.end = now; }
        else if (ev.type === 'session.execution.failed') { c.state = 'stop'; c.act = '出错了'; c.end = now; }
        else if (ev.type === 'session.execution.interrupted') { c.state = 'stop'; c.act = '已中断'; c.end = now; }
        else if (ev.type === 'session.deleted') { c.state = c.state === 'done' ? 'done' : 'stop'; c.end = c.end || now; writeSubagents(c.parentID); childSessions.delete(sid); return; }
        writeSubagents(c.parentID);
        return;
      }
      const s = sessionState(sid);
      writeSessionFile(s);
      if (!s.metaLoaded) { s.metaLoaded = true; refreshMeta(s).catch(() => {}); }

      if (ev.type === 'permission.asked') { askPermission(s, d); scheduleSync(s); return; }
      if (ev.type === 'permission.replied') {
        const p = s.pending.get(d.requestID);
        if (p) { s.pending.delete(d.requestID); p.abort(); }
        scheduleSync(s);
      }
      if (ev.type === 'form.created' && d.form) { askForm(s, d.form); scheduleSync(s); return; }
      if ((ev.type === 'form.replied' || ev.type === 'form.cancelled') && d.id) {
        const p = s.pendingForms.get(d.id);
        if (p) { s.pendingForms.delete(d.id); p.abort(); }
        if (ev.type === 'form.cancelled') {
          sendEvent(s, 'idle', { hookEvent: 'FormCancelled', forceIdle: true, text: '已取消提问' });
        }
        scheduleSync(s);
        return;
      }

      if (ev.type === 'session.created') {
        if (d.location && d.location.directory) s.cwd = d.location.directory;
        if (d.title) s.title = d.title;
        if (d.model && typeof d.model === 'object' && typeof d.model.providerID === 'string') s.model = { providerID: d.model.providerID, id: String(d.model.id || '') };
        writeSessionFile(s, true);
      }
      if (ev.type === 'session.model.selected') {
        if (d.model && typeof d.model === 'object' && typeof d.model.providerID === 'string') {
          s.model = { providerID: d.model.providerID, id: String(d.model.id || '') };
          writeSessionFile(s, true);
          sendEvent(s, 'meta', {});                      // (a provider switch shows in the badge at once)
        }
        scheduleSync(s);
        return;
      }
      if (ev.type === 'session.renamed' && d.title) { s.title = d.title; writeSessionFile(s, true); }
      if (ev.type === 'session.text.ended' && typeof d.text === 'string' && d.text.trim()) s.lastText = d.text;
      if (ev.type === 'session.execution.started') { s.lastText = ''; refreshMeta(s).catch(() => {}); }
      if (ev.type === 'session.execution.succeeded' || ev.type === 'session.execution.failed') {
        s.doneAt = Date.now();
        refreshMeta(s).catch(() => {});
      }
      if (['session.created', 'session.inbox.delivered', 'session.execution.started', 'session.execution.succeeded', 'session.execution.failed',
        'session.compaction.ended', 'session.text.ended', 'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.renamed', 'session.usage.updated'].includes(ev.type)) scheduleSync(s);

      // tool events name only the call id: the tool's name (for the progress line) is in the message that holds it
      let mapped;
      if (ev.type === 'session.tool.called') {
        let text = '正在使用工具';
        try {
          const msgs = s.msgs || await ctx.session.context({ sessionID: s.id });
          for (const m of msgs || []) {
            for (const p of (m && m.content) || []) {
              if (p && p.type === 'tool' && p.id === d.id) {
                const inp = (p.state && p.state.input) || {};
                text = toolLine(p.name, inp);
                reportMeshToolHint(`opencode:${s.id}`, p.name, inp, s.cwd || directory);
              }
            }
          }
        } catch {}
        mapped = { type: 'event', name: 'thinking', text };
      } else mapped = mapEvent(ev, s);
      if (!mapped) return;
      // what was just asked, for the progress line (the inbox event itself carries no text)
      if (mapped.type === 'event' && ev.type === 'session.inbox.delivered') {
        try {
          const msgs = s.msgs || await ctx.session.context({ sessionID: s.id });
          const last = [...(msgs || [])].reverse().find((m) => m && m.type === 'user' && typeof m.text === 'string' && m.text.trim());
          if (last) mapped.text = '收到：' + cut(last.text, 56);
        } catch {}
      }
      if (mapped.name === 'quit') {
        writeSessionFile(s, true);
        ownerCache.delete(sid);
        setTimeout(() => { if (state.get(sid) === s) state.delete(sid); }, 5000).unref?.();
      }
      if (mapped.type === 'event') {
        sendEvent(s, mapped.name, {
          text: mapped.text,
          title: mapped.title, cwd: mapped.cwd, project: mapped.project,
          transcript: mapped.transcript, hookEvent: mapped.hookEvent,
          turnEnded: mapped.turnEnded,
          compacting: mapped.compacting,
          asking: mapped.asking,
          replyWaiting: mapped.replyWaiting,
          forceIdle: mapped.name === 'idle' && ev.type === 'session.idle',
        });
        if (mapped.name === 'meta') writeSessionFile(s, true);
      }
    }

    // ---------- the control endpoint Ame calls (reply / interrupt / screen) ----------
    const control = http.createServer((req, res) => {
      const out = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      const t = Buffer.from(String(req.headers['x-ame-bridge'] || ''));
      if (req.headers.origin || t.length !== token.length || !crypto.timingSafeEqual(t, Buffer.from(token))) return out(403, { ok: false });
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; if (body.length > 256e3) req.destroy(); });
      req.on('end', async () => {
        let d = {}; try { d = JSON.parse(body || '{}'); } catch {}
        if (req.method === 'GET' && req.url === '/health') return out(200, { ok: true, pid: process.pid, directory });
        if (typeof d.sessionID !== 'string' || !d.sessionID) return out(400, { ok: false, msg: '无效请求' });
        const s = sessionState(d.sessionID);
        try {
          if (req.method === 'POST' && req.url === '/prompt') {
            if (typeof d.text !== 'string' || !d.text.trim() || d.text.length > 8000) return out(400, { ok: false, msg: '内容为空或太长' });
            await ctx.session.prompt({ sessionID: d.sessionID, text: d.text });
            s.lastText = '';
            scheduleSync(s);
            return out(200, { ok: true });
          }
          if (req.method === 'POST' && req.url === '/interrupt') {
            await ctx.session.interrupt({ sessionID: d.sessionID, resume: false });
            return out(200, { ok: true });
          }
          if (req.method === 'POST' && req.url === '/screen') {
            let msgs = s.msgs;
            if (!msgs) { try { msgs = await ctx.session.context({ sessionID: d.sessionID }); s.msgs = msgs; } catch {} }
            return out(200, { ok: true, screen: screenText(msgs || []) });
          }
          if (req.method === 'POST' && req.url === '/title') {
            if (typeof d.title !== 'string' || !d.title.trim()) return out(400, { ok: false });
            await ctx.session.update({ sessionID: d.sessionID, title: d.title.trim().slice(0, 80) });
            s.title = d.title.trim().slice(0, 80);
            scheduleSync(s); writeSessionFile(s);
            return out(200, { ok: true });
          }
          if (req.method === 'POST' && req.url === '/background') {
            if (typeof ctx.session.background !== 'function') return out(200, { ok: false, unsupported: true });
            await ctx.session.background({ sessionID: d.sessionID });
            return out(200, { ok: true });
          }
          if (req.method === 'POST' && req.url === '/compact') {
            if (typeof ctx.session.compact !== 'function') return out(200, { ok: false, unsupported: true });
            await ctx.session.compact({ sessionID: d.sessionID });
            return out(200, { ok: true });
          }
          if (req.method === 'POST' && req.url === '/command') {
            if (typeof ctx.session.command !== 'function') return out(200, { ok: false, unsupported: true });
            if (typeof d.name !== 'string' || !d.name.trim()) return out(400, { ok: false, msg: '缺少命令名' });
            await ctx.session.command({ sessionID: d.sessionID, name: d.name.trim(), text: typeof d.text === 'string' ? d.text : '' });
            scheduleSync(s);
            return out(200, { ok: true });
          }
        } catch (e) {
          return out(200, { ok: false, msg: String((e && e.message) || e).slice(0, 200) });
        }
        return out(404, { ok: false });
      });
    });
    const port = await listen(control);
    writeJson(path.join(BRIDGES, `${bridgeId}.json`), { v: 1, pid: process.pid, port, token, directory, started: Date.now() });
    fs.mkdirSync(SESSIONS, { recursive: true, mode: 0o700 });
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });

    const ac = new AbortController();
    (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: ac.signal })) {
          try { await onEvent(ev); } catch {}
        }
      } catch {}
    })();

    // Sessions that already exist (the plugin was just installed, or OpenCode was restarted): register their
    // control endpoint and catch the conversation up once, so "在电脑上继续" and the archive work for them too.
    // Only the newest few, and only when the mirror is older than the session itself, so a reload is cheap.
    (async () => {
      let page;
      try { page = await ctx.session.list({ directory, limit: 10 }); } catch { return; }
      for (const info of (page && page.data) || []) {
        try {
          if (!info || !info.id || info.parentID) {
            if (info && info.id && info.parentID) {
              const t0 = (info.time && info.time.created) || Date.now();
              const last = (info.time && info.time.updated) || t0;
              childSessions.set(info.id, {
                id: info.id, parentID: info.parentID, type: 'subagent',
                name: info.title ? cut(info.title, 40) : undefined, desc: cut(info.title || '', 120),
                state: 'done', act: '', t0, last, end: last,
              });
              writeSubagents(info.parentID);
            }
            continue;
          }
          if (info.location && info.location.directory && norm(info.location.directory) !== location) continue;
          const updated = (info.time && info.time.updated) || 0;
          if (updated && updated < Date.now() - 7 * 86400e3) continue;      // older sessions: only when they speak again
          const s = sessionState(info.id);
          s.cwd = (info.location && info.location.directory) || s.cwd;
          if (info.title) s.title = info.title;
          if (info.model && typeof info.model === 'object' && typeof info.model.providerID === 'string') s.model = { providerID: info.model.providerID, id: String(info.model.id || '') };
          writeSessionFile(s, true);
          let mtime = 0;
          try { mtime = fs.statSync(mirrorOf(s.id)).mtimeMs; } catch {}
          if (updated > mtime) await sync(s);                                 // one at a time: a reload is cheap
        } catch {}
      }
    })();

    return async () => {
      ac.abort();
      for (const s of state.values()) {
        clearTimeout(s.timer);
        for (const c of s.pending.values()) c.abort();
        for (const c of s.pendingForms.values()) c.abort();
        try { const meta = JSON.parse(fs.readFileSync(metaOf(s.id), 'utf8')); if (meta.bridge === bridgeId) fs.unlinkSync(metaOf(s.id)); } catch {}
      }
      try { control.close(); } catch {}
      try { fs.unlinkSync(path.join(BRIDGES, `${bridgeId}.json`)); } catch {}
    };
  },
};
