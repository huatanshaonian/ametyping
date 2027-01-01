#!/usr/bin/env node
// Ame remote dashboard -- server. Shows Claude Code sessions and their conversations from every machine,
// and lets the logged-in user reply to a session or answer a permission card on it:
//   agent (per machine, connects out; token auth)  <--->  server  <--->  browser (login + TOTP)
// Down the agent socket go exactly four actions, `send` (type a reply), `key` (one navigation key for the
// terminal's own menus), `decide` (allow / deny a permission), `launch` (start Claude Code in a folder) and `resume` (open a past
// conversation again on its machine).
// Both need: control enabled here (config "control", default on), enabled on that machine (its agent.json
// "control": true -- off by default), and the pet running there, which does the actual work just like its
// own panel. Every action is written to the audit log (never the text itself).
// Before the login nothing gives away what this is: a plain login box, no art, no names, noindex.
// Agents connect on their own listener (config "agent": {host, port}), meant for a VPN address only.
// The session list lives in memory only. Conversations arrive as slim records and are written to disk by
// store.js (config "dataDir", default data/ next to config.json); memory holds only the ones being looked at.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const auth = require('./auth');
const { createAuthDevices } = require('./auth-devices');
const { createAuthRoutes } = require('./auth-routes');
const { readBody: readUtf8Body } = require('./lib/http-util');
const { VIA, str, resumeCmd, agentRows, createSessionControl } = require('./session-control');
const { createStore, cleanModel, cleanAi } = require('./store');
const { createWalls } = require('./walls');
const { createFsRelay } = require('./fs-relay');
const { createFsCatalog } = require('./fs-catalog');
const { createMesh } = require('./mesh');
const { createInfra } = require('./infra');
const { createResearch } = require('./research/service');
const { createAgentsAdmin } = require('./agents-admin');
const { createSummary } = require('./summary');
const { createMagpie } = require('./magpie');
const { createFleet } = require('./fleet');
const { createPetPackServe } = require('./pet-pack-serve');
const { createArtifacts } = require('./artifacts');
const { createTodos } = require('./todos');
const { createNotes } = require('./notes');
const { createBoards } = require('./board');
const { createMarks } = require('./session-marks');
const { createExport } = require('./session-export');
const searchIdx = require('./search-index');
const embedMod = require('./embed');
const { createGoogle } = require('./google');
const { createCalendarView } = require('./calendar');
const { createBackup } = require('./backup');
const { createMail } = require('./mail');
const { serveVendor } = require('./vendor');
const { createEgress } = require('./egress');
const { createProfiles } = require('../agent/claude-profiles');
const { createProfileRequests, profilesView } = require('./claude-profile-requests');
const { createVaultService } = require('./vault/service');
const { attachLocal } = require('./vault/local');
const { sendFile } = require('./static');
const { createLiterature } = require('./literature');
const { createMcpHub } = require('./mcp-hub');
const { createPush } = require('./push');
const { createPushEvents } = require('./push/events');
const { createOffice } = require('./office');
const googleHttp = require('./google/http');
const { decodeFsFrame, isPrivateLanIp, listLocalLanIps, KIND_UP } = require('../agent/fs-wire');

const CONFIG = process.env.AME_REMOTE_CONFIG || path.join(__dirname, 'config.json');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { console.error(`读不到 ${CONFIG}，先运行 node setup.js init`); process.exit(1); }
const CONTROL = cfg.control !== false;
const reloadAgents = () => { try { cfg.agents = JSON.parse(fs.readFileSync(CONFIG, 'utf8')).agents || []; } catch {} };

const PUBLIC = path.join(__dirname, '..', 'public');
const ASSETS = path.resolve(__dirname, cfg.assetsDir || path.join('..', '..', 'app', 'assets'));
// the only art the page may load (the pet's assets folder also holds things the web has no use for)
const ASSET_OK = /^(dialog\/(windowbase_active\.png|PixelMplus12-Regular\.ttf)|rig\/(head|torso|face_[a-z]+)\.png|icon256\.png)$/;

// ---------- audit log (logins and agent connects; never conversation text) ----------
const AUDIT = path.join(path.dirname(CONFIG), 'audit.log');
function audit(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  try { fs.appendFileSync(AUDIT, line); } catch {}
  if (process.env.AME_VERBOSE) process.stdout.write(line);
}

// ---------- http helpers ----------
const SEC_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
if (cfg.secureCookies) SEC_HEADERS['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
// with https the cookie gets the __Host- prefix: the browser then only accepts it Secure, Path=/, no Domain
const SID = cfg.secureCookies ? '__Host-sid' : 'sid';
const TRUST_COOKIE = cfg.secureCookies ? '__Host-trust' : 'trust';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ttf': 'font/ttf', '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.zip': 'application/zip' };
// the desktop's own files (after login): one level under these folders, plain names only; and the blank documents
// 新建 in Word / Excel / PowerPoint starts from (public/tpl)
const STATIC = /^\/(?:(css|js|js\/apps|icons|icons-gothic|img|wall|vendor|sounds)\/[A-Za-z0-9][A-Za-z0-9._-]*\.(js|css|png|webp|jpg|svg|wav|mp3)|tpl\/blank\.(docx|xlsx|pptx)|downloads\/(opencode-magpie\.json|opencode-magpie-usage\.(zip|json)))$/;

// Behind the proxy, the client IP is the LAST X-Forwarded-For entry -- the one the proxy itself appended.
// Anything to its left came from the client and could be forged to dodge the per-IP lockout.
function clientIp(req) {
  if (cfg.trustProxy) { const f = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim(); if (f) return f; }
  return req.socket.remoteAddress || '?';
}
// requests that change state must come from this site's own pages (on top of SameSite=Strict)
function sameOrigin(req) {
  const origin = String(req.headers.origin || '');
  if (!origin) return false;
  if (origin === cfg.origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function cookies(req) {
  const o = {};
  for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
  return o;
}
function setCookie(res, name, val, maxAge) {
  const c = `${name}=${val}; Path=/; HttpOnly; SameSite=Strict${cfg.secureCookies ? '; Secure' : ''}; Max-Age=${maxAge}`;
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, c) : c);
}
function send(res, code, body, type = 'text/plain; charset=utf-8', extra) {
  res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': type, ...extra });
  res.end(body);
}
function json(res, code, obj) { send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8'); }
const readBody = (req, cap = 4096) => readUtf8Body(req, cap);

// ---------- the live picture (in memory only) ----------
// machines: agentName -> { name, online, since, control, sessions: Map(id -> session), sockets:Set }
// a session: { id, machine, label, project, state, steps, t0, last, lines[], msgs[], via, perms[] }
const machines = new Map();
const store = createStore(path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'));
const authDevices = createAuthDevices({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), trustDays: cfg.trustDays });
const authRoutes = createAuthRoutes({
  cfg, auth, authDevices, sidCookieName: SID, trustCookieName: TRUST_COOKIE, cookies, setCookie, audit,
  onTrustIssued: (sid, token) => { for (const c of clients) if (c.sid === sid) c.trustToken = token; },
});
const isClientTrusted = (c) => !!(c && c.trustToken && authDevices.matchTrustedDevice(c.trustToken));
const isFreshSession = (s, c) => auth.isFresh(s) || !!(s && s._reqTrusted) || isClientTrusted(c);
let researchRef = null;
const {
  machine,
  updateMachineCapabilities,
  snapshot,
  finishAction,
  onBrowserAction,
  dropClientPending,
  onCloseNodeRes,
} = createSessionControl({
  control: CONTROL,
  machines,
  store,
  auth,
  isFresh: isFreshSession,
  audit: (...a) => audit(...a),
  machineProfiles: (m) => machineProfiles(m),
  translateLabel: (label, { recent = false } = {}) => {
    const tr = researchRef && researchRef.titleTranslator;
    if (!tr) return label;
    const hit = tr.cachedOf(label);
    if (hit) return hit;
    if (recent) tr.enqueue(label);
    return label;
  },
});

// ---------- browser websocket clients ----------
const clients = new Set();       // { ws, sub:(machine|null,id|null) }
function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const c of clients) { try { c.ws.send(s); } catch {} }
}
// the session list, at most every 2 s (for changes that arrive in bursts)
let listTimer = null;
function broadcastSoon() {
  if (listTimer) return;
  listTimer = setTimeout(() => { listTimer = null; broadcast({ t: 'sessions', data: snapshot() }); }, 2000);
}
// mesh is created further down; the memory service only reads its workspaces after startup.
let embed = null;
const knowledge = createVaultService({dir:path.resolve(path.dirname(CONFIG),cfg.dataDir||'data'),machines,control:CONTROL,
  linked:id=>mesh.getProject(id)?.workspaces||[],
  getEmbed:()=>embed,
  getModelRouter:()=>mesh&&mesh.modelRouter,
  // memory verification files rule-vs-code discrepancies as todos (todos is created further down; called at runtime only)
  // rule-vs-code discrepancies found by memory verification: a notice in the 通知中心, not a plan in 重要计划
  onDiscrepancy:d=>{try{
    if(!push)return {ok:false,msg:'通知未启用'};
    push.notify('memory',{title:'记忆核实：规则与代码不一致',body:d.text,tag:'memory-disc:'+d.key,url:'/#knowledge?tab=review'}).catch(()=>{});
    return {ok:true};
  }catch(e){return {ok:false,msg:e.message};}},
  fresh:isFreshSession,audit,log:console.error,
  ask:(...args)=>{if(!summary)throw Error('AI 功能未启用');return summary.ai.ask(...args);},model:()=>summary?summary.ai.pick('memory'):null,
  onAutoReview:r=>{broadcast({t:'knowledge-review',...r});if(r.pendingManual>0&&push)push.notify('memory',{title:r.kind==='monthly'?`月度记忆体检待确认 (${r.month||''})`:'记忆自动审阅待裁决',body:r.kind==='monthly'?`月度记忆整理已生成 ${r.pendingManual} 组修订建议（过度防御/表达润色/过时更新），未自动修改，请手动审阅确认。`:`已自动入库 ${r.autoApplied||0} 条无争议记忆；另有 ${r.pendingManual} 组存在矛盾或需确认归属，请在「记忆与存档」中审阅。`,tag:'knowledge-review',url:'/#knowledge?tab=review'});}});
// Opt-in for the server host so disposable/test servers never inspect the invoking user's home.
const hostKnowledge=cfg.knowledge&&cfg.knowledge.local===true?attachLocal({service:knowledge,machine:machine('nas'),control:CONTROL,
  archive:cfg.knowledge.archive!==false,memory:cfg.knowledge.memory!==false,confirmedDir:cfg.knowledge.confirmedDir||''}):null;
// The NAS uses its own cc-environments for AI jobs; remote machines report public entry metadata only.
const hostProfiles = createProfiles();
const claudeApis = { ids: () => hostProfiles.list().aliases.map(p => p.id),
  resolve: (id) => { try { return hostProfiles.resolve(id); } catch { return null; } } };
const profileRequests = createProfileRequests();
const profileSocket = (m) => m && m.sockets && [...m.sockets].reverse().find(s =>
  s.readyState === 1 && s.claudeProfilesVersion === 1 && s.claudeProfilesAllowed === true);
const machineProfiles = (m) => profilesView((profileSocket(m) || {}).claudeProfilesView || (m && m.claudeProfilesView));
// the machines the control panel may offer: the agents seen and the stored history
function knownMachines() {
  return [...new Set(['nas', ...machines.keys(), ...Object.keys(store.sessions())])].sort().map((name) => ({
    name, online: name === 'nas' || !!(machines.get(name) && machines.get(name).online),
    profilesReady: name === 'nas' || !!profileSocket(machines.get(name)),
  }));
}
const fsRelay = createFsRelay({ machines, audit: (...a) => audit(...a), fresh: (c) => isFreshSession(auth.checkSessionQuiet(c.sid), c) });
const fsCatalog = createFsCatalog({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), machines, onChange: () => broadcast({ t: 'fs-catalog' }), audit: (...a) => audit(...a) });
let push;
const infra = createInfra({
  dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'),
  getAgents: () => { reloadAgents(); return cfg.agents || []; },
  machines,
  control: CONTROL,
  onChange: () => broadcast({ t: 'infra' }),
  audit: (...a) => audit(...a),
  notify: (msg) => push && push.notify('infra', msg),
  resolveNotice: (tag) => (push ? push.resolve(tag) : 0),
  hasActiveNotice: (tag) => (push && push.notices ? push.notices.hasActive(tag) : false),
});
const agentsAdmin = createAgentsAdmin({ configFile: CONFIG, machines, isOnline: (name) => infra.isNodeOnline(name), audit: (...a) => audit(...a) });
const walls = createWalls(path.resolve(path.dirname(CONFIG), cfg.wallDir || path.join(cfg.dataDir || 'data', 'wall')));
let syncArtifactDocs = null;
const artifacts = createArtifacts({
  dir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data', 'artifacts'),
  reportsDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data', 'reports'),
  ignore: (cfg.artifacts && cfg.artifacts.ignore) || (cfg.summary && cfg.summary.artifactIgnore) || [],
  managedDirs: () => {
    try {
      return knowledge && knowledge.vault && knowledge.vault.db
        ? knowledge.vault.db.prepare('SELECT machine, path FROM research_project_directories').all()
        : [];
    } catch { return []; }
  },
  machines,
  onChange: () => { if (typeof syncArtifactDocs === 'function') syncArtifactDocs(); },
  log: console.log,
});
// 记事本 (open notepads refresh their list on a change)
const notes = createNotes({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), onChange: () => broadcast({ t: 'notes' }), audit: (...a) => audit(...a) });
// 重要计划: every open browser refreshes its list / desktop widget on a change
// (and Google Tasks follows: google/tasks-sync.js; linked plan notes live in 记事本)
const todos = createTodos({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), notes, onChange: () => { broadcast({ t: 'todos' }); google.onTodos(); }, audit: (...a) => audit(...a) });
// 糖糖看板's hidden / pinned / starred sessions and groups (every open page reloads them on a change)
const exporter = createExport({ store, resumeCmd });     // 导出: one conversation as a .md / .txt file
const marks = createMarks({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), onChange: () => broadcast({ t: 'marks' }), audit: (...a) => audit(...a) });
let magpie, researchEgress = null;
const mesh = createMesh({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), machines, store, marks, fsCatalog, getMagpie: () => magpie, getEgress: () => researchEgress, getVault: () => (knowledge && knowledge.vault) || null, vaultRush: (machine, sessions) => (knowledge && typeof knowledge.rush === 'function' ? knowledge.rush(machine, sessions) : Promise.resolve(null)), getEmbed: () => embed, getTodos: () => (todos && typeof todos.list === 'function' ? todos.list() : []), onChange: () => broadcast({ t: 'mesh' }), onProjectArchived: (project, boardEntries) => { if (CONTROL && knowledge && knowledge.autoBrief) return knowledge.autoBrief.retroMeshProject({ project, boardEntries }).catch((e) => console.error('项目结项记忆复盘失败：' + e.message)); }, audit: (...a) => audit(...a), notify: (msg) => push && push.notify('mesh', msg) });
// Google (calendar diary + events, Drive copies of notes), through the same proxies as the daily summary
const gProxies = (cfg.summary && cfg.summary.proxies) || [];
researchEgress = gProxies.length ? createEgress({ proxies: gProxies, log: console.log }) : null;
const researchDataDir = path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data');
function reminderAlert(reminder) {
  broadcast({ t: 'pet-reminder', reminder });
  for (const m of machines.values()) {
    if (m.online && m.sockets) {
      for (const sock of m.sockets) {
        try { sock.send(JSON.stringify({ t: 'pet-reminder', reminder })); } catch {}
      }
    }
  }
}
const research = createResearch({vault:knowledge.vault,dataDir:researchDataDir,config:cfg.research||{},getProject:id=>mesh.getProject(id),
  listProjects:()=>mesh.listProjects(),saveProject:d=>mesh.saveProject(d),getMagpie:()=>magpie,egress:researchEgress,
  getEmbed:()=>embed,getLit:()=>lit,
  getSummary:()=>summary,
  getMail:()=>mail,
  getMachines:()=>machines,
  getComputeQueue:()=>(mesh&&mesh.computeQueue)||null,
  getTodos:()=>todos,
  onMemoryChange:()=>broadcast({t:'knowledge'}),
  onReminderFire:reminderAlert,
  onTitleTranslated:()=>broadcastSoon(),
  control:CONTROL,fresh:isFreshSession,audit,log:console.error});
researchRef = research;
// Startup local hygiene after research_project_directories is initialized (zero network I/O)
try {
  const local = artifacts.pruneLocal();
  const gcRes = artifacts.gcFiles();
  const cleaned = local.deduped + local.ignored + local.managed + local.graduated + local.removedGone + gcRes.deleted;
  if (cleaned > 0) {
    console.log(`产出物启动清理：去重 ${local.deduped}、忽略 ${local.ignored}、项目纳管 ${local.managed}、Git 仓库退表 ${local.graduated}、清理已删 ${local.removedGone}、回收副本 ${gcRes.deleted} 个（${(gcRes.freedBytes / 1048576).toFixed(2)} MB），剩余 ${local.totalAfter} 条`);
  }
} catch (e) { console.error('产出物启动清理失败：' + e.message); }
// phone notifications (Web Push, push/): to the browsers' push services through the same proxies as Google
const pushEgress = gProxies.length ? createEgress({ proxies: gProxies, log: console.log }) : null;
let mail = null;
push = createPush({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), subject: /^https:\/\//.test(cfg.origin || '') ? cfg.origin : 'mailto:windose@localhost',
  request: (url, opts) => googleHttp.request(url, opts, pushEgress), log: console.log, audit: (...a) => audit(...a),
  onNotices: ({ active, badge }) => broadcast({ t: 'notices', active, badge }),
  onClear: (removed) => {
    if (!mail || !mail.triage) return;
    for (const item of removed) {
      if (item.kind !== 'mail') continue;
      const aid = (item.meta && item.meta.alertId) || (String(item.tag || '').startsWith('mail-') ? String(item.tag).slice(5) : '');
      if (aid) mail.triage.done(aid, { doneBy: 'notice' });
    }
  } });   // the page's 通知中心 (push/notices.js)
// One-time move: rule-vs-code discrepancies that an earlier version filed as plans in 重要计划 become notices.
try {
  for (const t of todos.list().filter((x) => !x.done && /^记忆核实发现规则与代码不一致/.test(x.text || ''))) {
    push.notify('memory', { title: '记忆核实：规则与代码不一致', body: t.text.replace(/^记忆核实发现规则与代码不一致/, ''), tag: 'memory-disc:todo-' + t.id, url: '/#knowledge?tab=review' }).catch(() => {});
    todos.remove(t.id);
  }
} catch (e) { console.error('记忆核实待办迁移失败：' + e.message); }
const pushEvents = createPushEvents({
  push,
  isMeshSubNode: (machineName, sid) => {
    const found = mesh && typeof mesh.findBySession === 'function' ? mesh.findBySession(machineName, sid) : null;
    return Boolean(found && found.node && !found.node.archived && found.node.role !== 'master');
  },
});
const google = createGoogle({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), origin: cfg.origin, notes, todos, reports: () => summary && summary.reports,
  egress: gProxies.length ? createEgress({ proxies: gProxies, log: console.log }) : null, audit: (...a) => audit(...a),
  onChange: () => broadcast({ t: 'google' }) });                              // (the tray's Google warning)
// a new daily / weekly report: its short note goes to every connected machine (the pet shows it next morning)
const sendNote = (sock, n) => { try { sock.send(JSON.stringify({ t: 'report-note', ...n })); } catch {} };
// with today's agenda (Google events and tasks, 重要计划 due) for the morning bubble; without it if that fails
// (and the mail alerts still open: mail.morning())
const withAgenda = (n) => google.agenda().then((today) => ({ ...n, today: { ...today, mail: mail.morning(), papers: lit ? lit.morning() : undefined } }), () => n);
// the conversations' full-text index (SQLite, data/search.db): follows what the store writes; built in the background
const searchIndex = searchIdx.open({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), log: console.log });
if (searchIndex) store.onAppend((f) => searchIndex.touched(f));
// derived vector index (SQLite, data/vectors.sqlite): Stage 1 conversations + Stage 2 memories; hot-reloadable via embed-settings.json
embed = embedMod.openManaged({
  cfg: cfg.embed,
  dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'),
  searchIndex,
  memoryProvider: () => ({
    memories: knowledge.memory.list(),
    observed: knowledge.memory.observed().map((o) => knowledge.memory.readObserved(o.machine, o.path)).filter(Boolean),
  }),
  log: console.log,
});
const sendQuota = (sock, notice) => { try { sock.send(JSON.stringify({ t: 'quota-alert', notice })); } catch {} };
magpie = createMagpie({ config: cfg.magpie, dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'),
  onChange: () => broadcast({ t: 'magpie' }),
  onNotice: n => { for (const m of machines.values()) if (m.online && m.sockets) for (const sock of m.sockets) sendQuota(sock, n); } });
function authAgentReq(req, url) {
  const hdr = String(req.headers['authorization'] || '');
  const tok = hdr.startsWith('Bearer ') ? hdr.slice(7) : url.searchParams.get('token') || '';
  reloadAgents();
  return tok ? auth.matchAgent(cfg.agents, tok) : null;
}
// 设备更新 & 一键配置 (fleet/): agent versions, the update after a deploy over the agents' own connections, Magpie keys
const fleet = createFleet({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), machines, control: CONTROL,
  audit: (...a) => audit(...a), onChange: () => broadcast({ t: 'fleet' }), log: console.error, magpieConfig: cfg.magpie || {},
  models: () => magpie.status().models || [], authAgent: authAgentReq,
  getSkills: (want) => mesh.skillPackages(want),
  // the daily harness check: newest versions and release notes through the NAS's way out, condensed by the model
  egressProxies: (cfg.summary || {}).proxies || [], aiAsk: (prompt, schema, task) => { if (!summary) throw new Error('AI 功能未启用'); return summary.ask(prompt, schema, task); } });
// the client configuration every computer gets follows the same live model catalog as the AmeMesh pools
if (mesh.modelCatalog && typeof mesh.modelCatalog.setLiveHook === 'function') mesh.modelCatalog.setLiveHook((cats, labels) => fleet.syncClientModels(cats, labels));
const petPackServe = createPetPackServe({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), authAgent: authAgentReq, audit: (...a) => audit(...a) });
const summary = createSummary({ magpie, store, dir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data', 'reports'), cfg: cfg.summary || {},
  resumeCmd, artifacts, todos, notes, searchIndex, embed, claudeApis, mail: () => { try { return mail.store; } catch { return null; } }, audit: (...a) => audit(...a), calendar: (from, to) => google.forReport(from, to), harness: (from, to) => fleet.digest(from, to),
  pdfDigest: (from, to) => lit?.gaps.daily(from, to),
  mesh: { listProjects: () => mesh.listProjects(), readBoard: (projectId) => mesh.board.read(projectId, { limit: 200 }) },
  onDailyGenerated: ({ job, report }) => { if (CONTROL && knowledge && knowledge.autoBrief) return knowledge.autoBrief.mineAndRefreshBrief({ report, date: job && job.date }).catch((e) => console.error('夜间记忆简报刷新失败：' + e.message)); },
  beforeWeekly: () => (CONTROL && research && research.directories && typeof research.directories.refreshAllOverviews === 'function')
    ? research.directories.refreshAllOverviews({ force: false, log: console.error }).catch((e) => { console.error('周报前项目总览增量刷新失败：' + e.message); return []; })
    : [],
  onNote: (n) => {
    withAgenda(n).then((x) => { for (const m of machines.values()) if (m.online && m.sockets) for (const s of m.sockets) sendNote(s, x); });
    google.onReport(summary.reports.get(n.date));                             // the day's diary event in Google Calendar
    if (n.week) google.onWeek(summary.reports.getWeek(n.week.start));         // and the week's, after a Sunday
    if (CONTROL) {
      (async () => {
        try { await knowledge.autoReview(); } catch (e) { console.error('每日记忆自动审阅失败：' + e.message); }
        try {
          const d = new Date((n.date || '') + 'T12:00:00');
          if (!isNaN(d.getTime())) {
            const nextDay = new Date(d.getTime() + 86400e3);
            const targetDate = nextDay.getMonth() !== d.getMonth() ? d : new Date(d.getFullYear(), d.getMonth() - 1, 15);
            const ym = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}`;
            // the monthly run re-reviews the whole library (still skipping memories with a pending proposal);
            // the panel's button stays incremental
            await knowledge.monthlyReview({ month: ym, force: false, full: true });
          }
        } catch (e) { console.error('月度记忆整理失败：' + e.message); }
      })();
    }
  } });
const calendarView = createCalendarView({ reports: summary && summary.reports, todos, google });
// 邮件: the mailboxes kept in step on the NAS (mail/index.js); open pages are told about new mail / account changes
// new mail is read by the model (the daily report's, mail/triage.js); an alert goes to open pages (sound, the phone buzzes)
mail = createMail({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), onChange: (what) => broadcast({ t: 'mail', what }),
  audit: (...a) => audit(...a), ask: summary ? (p, sch, task) => summary.ask(p, sch, task) : null, reports: () => summary && summary.reports, todos,
  onAlert: mailAlert, onAlertDone: (a) => { if (push && a && a.id) push.resolve('mail-' + a.id); }, triageWaitMs: +process.env.AME_MAIL_TRIAGE_MS || undefined });
if (push && push.notices && pushEvents && typeof pushEvents.mailNoticePayload === 'function') {
  for (const a of mail.triage.alerts()) {
    if (!a.done) push.notices.syncMail(pushEvents.mailNoticePayload(a));
  }
}
// 在线编辑 Word / Excel / PPT (office/): OnlyOffice on the NAS behind /office, when configured (config "office")
const office = createOffice({ conf: cfg.office, dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), origin: cfg.origin, user: cfg.user,
  audit: (...a) => audit(...a), broadcast: (o) => broadcast(o) });
// the search index built in the background: the conversations, then the documents (reports, notes, artifacts, mail);
// new mail is indexed a few seconds after it arrives, so a search finds little left to do
if (searchIndex && summary) {
  const syncDocs = () => { try { summary.syncSearchDocs(); } catch (e) { console.log('搜索索引：文档同步失败 ' + e.message); } };
  syncArtifactDocs = syncDocs;
  searchIndex.sweep(() => {
    setImmediate(syncDocs);
    if (embed) { embed.job.start(); setImmediate(() => embed.job.runOnce()); }
  });
  let docsT = null;
  mail.onNew(() => { clearTimeout(docsT); docsT = setTimeout(syncDocs, 3000); });
} else if (searchIndex) {
  searchIndex.sweep(() => {
    if (embed) { embed.job.start(); setImmediate(() => embed.job.runOnce()); }
  });
}
// 文献 (literature/index.js): the daily papers, cards, deep reading and the knowledge base, on the NAS's Zotero
// (config "literature"; the model is the daily report's); open pages are told what changed
const lit = cfg.literature ? createLiterature({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), cfg: cfg.literature, proxies: gProxies,
  ask: summary ? (p, sch, task, o) => summary.ask(p, sch, task, o) : null, todos, reports: () => summary && summary.reports, mail: () => mail,
  audit: (...a) => audit(...a), onChange: (what) => broadcast({ t: 'lit', what }), embed,
  projects: () => mesh.listProjects() }) : null;
// the library's vectors (embed/, lit_vec): every paper's title/abstract, and its own notes and annotations as notes of
// the paper (the cards' AI notes, tagged Windose卡片, left out: they would echo the abstract)
if (lit && embed && typeof embed.setLitProvider === 'function') embed.setLitProvider(() => {
  // (Zotero never mirrored yet -- no zotero.json, or a broken one: null = skip, not an empty library wiping the vectors)
  if (!lit.mirror.status().at) return null;
  const items = lit.mirror.items(), notes = [];
  for (const it of items) {
    for (const n of lit.mirror.childrenOf(it.key).notes || []) {
      if ((n.tags || []).some((t) => String(t).includes('Windose卡片'))) continue;
      const text = String(n.text || '').trim();
      if (text) notes.push({ key: 'n:' + n.key, parentKey: it.key, text });
    }
    for (const a of lit.mirror.annotationsOf(it.key)) {
      const text = [a.text, a.comment].map((s) => String(s || '').trim()).filter(Boolean).join('\n');
      if (text) notes.push({ key: 'a:' + a.key, parentKey: it.key, text });
    }
  }
  return { items, notes };
});
// MCP 中转 (mcp-hub.js): 文献下载 / 研究档案 MCP calls from the agents' computers, over their agent's connection
const mcpHub = createMcpHub({ machines, lit, mesh, knowledge, researchDb: () => knowledge.vault && knowledge.vault.db, cfg: cfg.mcp || {}, audit: (...a) => audit(...a), log: console.error });
// 画板 (board/index.js): boards drawn by hand, read by a model into a clean page; open pages hear of every change
const boards = createBoards({ dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), ask: summary ? (p, sch, task, o) => summary.ask(p, sch, task, o) : null,
  onChange: () => broadcast({ t: 'boards' }), audit: (...a) => audit(...a), log: console.log });
// a mail alert: open pages (sound, the phone buzzes), Google Calendar (to the phone), every machine's pet (its bubble)
function mailAlert(alert) {
  broadcast({ t: 'mail-alert', alert });
  pushEvents.mail(alert);
  google.mailAlert(alert);
  const a = { id: alert.id, key: alert.key, kind: alert.kind, summary: alert.summary, subject: alert.subject, todo: alert.todo, deadline: alert.deadline,
    picks: (alert.picks || []).map((p) => ({ title: p.title })) };
  for (const m of machines.values()) if (m.online && m.sockets) for (const sock of m.sockets) { try { sock.send(JSON.stringify({ t: 'mail-alert', alert: a })); } catch {} }
}
// a daily copy of config.json + data to another disk (config "backup": { dir, keep, at }; server/backup.js)
if (cfg.backup && cfg.backup.dir) {
  const snapFile = path.join(path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), 'knowledge-backup.sqlite');
  const cleanSnap = () => { for (const s of ['', '-wal', '-shm']) try { fs.rmSync(snapFile + s, { force: true }); } catch {} };
  createBackup({ serverDir: path.dirname(CONFIG), dataDir: path.resolve(path.dirname(CONFIG), cfg.dataDir || 'data'), ...cfg.backup,
    before: () => knowledge.vault.snapshot(snapFile), after: cleanSnap, log: console.log });
}
function flushAndExit() { try { mesh.watchdog.stop(); magpie.stop(); fleet.close(); infra.close(); research.close(); hostKnowledge && hostKnowledge.stop(); embed && embed.close(); store.flush(); knowledge.close(); } catch {} process.exit(0); }
process.on('SIGTERM', flushAndExit);
process.on('SIGINT', flushAndExit);

function pushConvTo(c) {
  if (!c.sub) return;
  const m = machines.get(c.sub.machine); const s = m && m.sessions.get(c.sub.id);
  // stored records (transcript sessions) or what the agent sent (sessions only the pet knows, e.g. Codex)
  const src = store.has(c.sub.machine, c.sub.id) ? store.tail(c.sub.machine, c.sub.id) : (s ? s.msgs : []);
  const msgs = (src || []).slice(-300).map((x) => ({ role: x.role, text: x.text, items: x.items, t: x.t }));
  try { c.ws.send(JSON.stringify({ t: 'conv', machine: c.sub.machine, id: c.sub.id, msgs })); } catch {}
}

function notifySessionTitle(m, id, title) {
  if (!title) return;
  broadcastSoon();
  const s = m.sessions.get(id);
  if (s) {
    s.label = title;
    const msg = JSON.stringify({ t: 'title', machine: m.name, id, title });
    for (const a of machines.values()) if (a.online && a.sockets) for (const sock of a.sockets) { try { sock.send(msg); } catch {} }
  }
}

// ---------- agent -> server messages (the ONLY thing the server accepts from a machine) ----------
// hello  {machine, control, apis, files}  after token auth; marks the machine online (apis: it may receive the aliases)
// state  {control, sessions:[{id,label,project,state,steps,t0,last,lines,via,perms}]}   full session list
// conv   {id, msgs:[{role,text,items,t}]}                            a session's conversation (tail)
// result {rid, ok, msg}                                              outcome of a send / decide
// btw    {id, k, q, at, a?, ta?}                                    a /btw question / its answer read off the screen
function onAgentMessage(m, raw, ws) {
  let d; try { d = JSON.parse(raw); } catch { return; }
  if (infra.fromAgentMessage(m.name, d)) return;
  if(knowledge.message(m.name,d,ws))return;
  if (fleet.fromAgent(m, d, ws)) return;
  if (d.t === 'hello') {
    for (const notice of magpie.activeNotices()) sendQuota(ws, notice);
    ws.remoteControlAllowed = d.control === true; ws.filesAllowed = d.files === true; ws.uploadAllowed = d.upload === true;
    ws.binFs = d.binFs === 1;
    ws.p2pFs = d.p2pFs === 1;
    if (d.isLan === true) ws.isLan = true;
    if (typeof d.platform === 'string') m.platform = d.platform.slice(0, 32);
    if (Array.isArray(d.lanIps)) m.lanIps = d.lanIps.filter((x) => typeof x === 'string' && isPrivateLanIp(x)).slice(0, 16);
    updateMachineCapabilities(m);
    ws.claudeProfilesVersion = d.claudeProfilesVersion === 1 ? 1 : 0;
    ws.claudeProfilesAllowed = d.claudeProfilesAllowed === true;
    ws.claudeProfilesView = profilesView(d.claudeProfiles);
    if (ws.claudeProfilesVersion === 1 && ws.claudeProfilesAllowed) m.claudeProfilesView = ws.claudeProfilesView;
    if (ws.claudeProfilesVersion === 1 && ws.claudeProfilesAllowed) {
      // Verify the actual request/reply path after reconnect; log counts only, never provider settings or keys.
      profileRequests.request({ sockets: new Set([ws]) }, 'list').then(r => {
        if (r.ok) {
          ws.claudeProfilesView = profilesView(r.view); m.claudeProfilesView = ws.claudeProfilesView;
          audit('claude-profiles-ready', m.name, 'entries=' + ws.claudeProfilesView.aliases.length);
        } else audit('claude-profiles-unavailable', m.name, r.msg);
      });
    }
    mesh.onMachineState(m.name, [...m.sessions.values()]);
    mesh.computeQueue.reconcile();
    broadcast({ t: 'sessions', data: snapshot() });
    // Provider files and keys stay on the computer. The server only keeps the public entry-point metadata.
    pushEvents.reset(m.name);                                        // (its first report is taken in, not told)
    if (d.files === true) fsCatalog.onMachineOnline(m.name);
    artifacts.onMachineOnline(m.name);
    const n = summary && summary.latestNote(); if (n) withAgenda(n).then((x) => sendNote(ws, x));   // the pet may have missed it while off
    return;
  }
  if (d.t === 'rec') {
    const r = store.accept(m.name, d);
    if (r.resync != null) { try { ws.send(JSON.stringify({ t: 'sync', offsets: { [d.id]: r.resync } })); } catch {} return; }
    if (r.changed) for (const c of clients) if (c.sub && c.sub.machine === m.name && c.sub.id === d.id) pushConvTo(c);
    // a session only the store knows (e.g. Codex without the pet): the list would not refresh on its own
    // (and a new permission mode / context fill is shown in the list's session details)
    if ((r.changed && !m.sessions.has(d.id)) || r.modeChanged) broadcastSoon();
    if (r.modeChanged) { const i = store.info(m.name, d.id); if (i) pushEvents.ctx(m.name, d.id, i.ctx, (m.sessions.get(d.id) || {}).label || i.title); }
    // a session renamed (/rename in its terminal): every page's list at once, and every machine's agent -- the one
    // it runs on tells its pet (/rename runs no hook there). Not for the history an agent streams in (not running).
    if (r.title) notifySessionTitle(m, d.id, r.title);
    return;
  }
  if (d.t === 'meta' && typeof d.id === 'string') {
    const mr = store.meta(m.name, d.id, d);
    if (d.cwd) mesh.onSessionMeta(m.name, d.id, d.cwd);
    if (mr && mr.title) notifySessionTitle(m, d.id, mr.title);
    return;
  }
  // a /btw question and, later, its answer as the terminal showed it (Claude Code writes neither to the transcript; the
  // pet read it off the screen: app/btw-panel.js) -- into the conversation like the rest of it
  if (d.t === 'btw' && typeof d.id === 'string' && typeof d.k === 'string' && typeof d.q === 'string' && Number.isFinite(d.at)) {
    const k = d.k.slice(0, 40), recs = [{ u: 'btwq-' + k, role: 'user', text: '/btw ' + d.q.slice(0, 2000), t: d.at }];
    if (typeof d.a === 'string' && d.a) recs.push({ u: 'btwa-' + k, role: 'btw', text: d.a.slice(0, 100e3), t: Number.isFinite(d.ta) ? d.ta : Date.now() });
    if (store.extra(m.name, d.id, recs)) {
      for (const c of clients) if (c.sub && c.sub.machine === m.name && c.sub.id === d.id) pushConvTo(c);
      if (!m.sessions.has(d.id)) broadcastSoon();
    }
    return;
  }
  // the machine's own slash commands (agent/commands.js), for the reply box's suggestions (/api/commands)
  if (d.t === 'cmds' && Array.isArray(d.list)) {
    const key = d.provider === 'codex' ? 'codexCmds' : d.provider === 'agy' ? 'agyCmds' : d.provider === 'kiro' ? 'kiroCmds' : d.provider === 'opencode' ? 'opencodeCmds' : 'cmds';
    m[key] = d.list.slice(0, 300).filter((c) => c && /^[\w.:-]{1,80}$/.test(String(c.name)))
      .map((c) => ({ name: String(c.name), desc: str(c.desc, 120), src: str(c.src, 10) }));
    return;
  }
  if ((d.t === 'art-res' || d.t === 'art-chunk') && typeof d.rid === 'string') return artifacts.fromAgent(m, d);
  if (d.t === 'fs-res' && typeof d.rid === 'string' && fsCatalog.fromAgent(m, d)) return;
  if ((d.t === 'p2p-listening' || d.t === 'p2p-ready' || d.t === 'p2p-progress' || d.t === 'p2p-done' || d.t === 'p2p-fallback') && typeof d.xferId === 'string' && mesh.fromAgentP2P(m, d)) return;
  if ((d.t === 'fs-res' || d.t === 'fs-chunk' || d.t === 'fs-end' || d.t === 'fs-up-ack' || d.t === 'fs-up-done') && typeof d.rid === 'string' && mesh.fromAgentFs(m, d)) return;
  if ((d.t === 'fs-res' || d.t === 'fs-chunk' || d.t === 'fs-end' || d.t === 'fs-up-ack' || d.t === 'fs-up-done') && typeof d.rid === 'string') return fsRelay.fromAgent(m, d);
  if (d.t === 'mesh-req' && d.op === 'skill_upload' && !CONTROL) {
    return ws.send(JSON.stringify({ t: 'mesh-res', rid: d.rid, ok: false, msg: '服务器处于只读模式' }));
  }
  if (d.t === 'mesh-req' && typeof d.rid === 'string') return mesh.fromAgentRpc(m.name, d, ws);
  if (d.t === 'cli-update' && typeof d.tool === 'string') return mesh.onCliUpdate(m.name, d);
  if (d.t === 'compute-probe' && d.probe && typeof d.probe === 'object') { m.computeProbe = d.probe; mesh.computeQueue.observeProbe(m.name, d.probe); mesh.computeQueue.reconcile(); return; }
  if (d.t === 'colab-status' && d.status && typeof d.status === 'object') { mesh.onColabStatus(m.name, d.status); return; }
  if (d.t === 'sugon-status' && d.status && typeof d.status === 'object') { mesh.onSugonStatus(m.name, d.status); return; }
  if (d.t === 'sugon-alert' && d.alert && typeof d.alert === 'object') { mesh.onSugonAlert(m.name, d.alert); return; }
  if (d.t === 'sugon-query-res' && typeof d.rid === 'string') { mesh.onSugonQueryRes(m.name, d); return; }
  if (d.t === 'mesh-close-node-res' && typeof d.id === 'string') { onCloseNodeRes(m.name, d); return; }
  if (d.t === 'agent-draining') { ws.draining = true; return; }
  if (d.t === 'compute-rejected' && typeof d.jobId === 'string') {
    mesh.computeQueue.requeue(d.jobId, d.reason === 'agent-restarting' ? `${m.name} 正在重启，重连后自动派发` : d.reason);
    return;
  }
  if (d.t === 'compute-heartbeat' && typeof d.jobId === 'string') { mesh.computeQueue.heartbeat(d.jobId, { ...d, machine: m.name }); return; }
  if (d.t === 'colab-hold-result') return mesh.colabHolds.onResult(m.name, d);
  if (d.t === 'compute-done' && typeof d.jobId === 'string') { mesh.onComputeDone(m.name, d); return; }
  if (d.t === 'local-quota' && d.quota && typeof d.quota === 'object') { mesh.onLocalQuota(m.name, d.quota); return; }
  if (d.t === 'model-catalog' && d.models && typeof d.models === 'object') { mesh.onModelCatalog(m.name, d); return; }
  if ((d.t === 'mcp-req' || d.t === 'mcp-status') && mcpHub.fromAgent(m, d, ws)) return;
  if (d.t === 'clippy-voice-req' && typeof d.rid === 'string') {
    Promise.resolve()
      .then(() => research.handleVoice({ ...d, machine: d.machine || m.name }))
      .then((out) => {
        audit('clippy-voice', out.route || '', String(out.transcript || '').slice(0, 40));
        try { ws.send(JSON.stringify({ t: 'clippy-voice-res', rid: d.rid, ...out })); } catch {}
      })
      .catch((err) => {
        try { ws.send(JSON.stringify({ t: 'clippy-voice-res', rid: d.rid, ok: false, msg: (err && err.message) || '语音处理失败' })); } catch {}
      });
    return;
  }
  if (d.t === 'pet-todos-req' && typeof d.rid === 'string') {
    try {
      const op = typeof d.op === 'string' ? d.op : 'list';
      const data = d.data && typeof d.data === 'object' ? d.data : {};
      let resObj = { ok: true };
      if (op === 'list') resObj = { ok: true };
      else if (op === 'add') resObj = todos.add(data);
      else if (op === 'update') resObj = todos.update(data);
      else if (op === 'delete') resObj = todos.remove(String(data.id || ''));
      else if (op === 'step') resObj = todos.step(data);
      else if (op === 'list-change') resObj = todos.changeList(data);
      else if (op === 'note-get') resObj = todos.getNote(String(data.id || ''));
      else if (op === 'note-save') resObj = todos.saveNote(data);
      else resObj = { ok: false, msg: '不支持的操作' };
      if (op !== 'list' && op !== 'note-get' && resObj && resObj.ok) audit('pet-todo-' + op, m.name);
      ws.send(JSON.stringify({ t: 'pet-todos-res', rid: d.rid, ...resObj, items: todos.list(), lists: todos.lists() }));
    } catch (err) {
      try { ws.send(JSON.stringify({ t: 'pet-todos-res', rid: d.rid, ok: false, msg: (err && err.message) || '重要计划请求失败' })); } catch {}
    }
    return;
  }
  if (d.t === 'result' && typeof d.rid === 'string' && mesh.fromAgentResult(m.name, d)) return;
  if (d.t === 'result' && typeof d.rid === 'string') {
    return finishAction(
      d.rid,
      m.name,
      !!d.ok,
      str(d.msg, 200),
      d.mode,
      typeof d.screen === 'string' ? str(d.screen, 9000) : undefined,
      {
        output: typeof d.output === 'string' ? d.output : undefined,
        picker: d.picker && typeof d.picker === 'object' ? d.picker : undefined,
      }
    );
  }
  // Only the socket that received the request can complete it.
  if (d.t === 'claude-profiles-result' && typeof d.rid === 'string') {
    if (profileRequests.finish(ws, d) && d.ok === true) {
      ws.claudeProfilesView = profilesView(d.view);
      m.claudeProfilesView = ws.claudeProfilesView;
    }
    return;
  }
  if (d.t === 'state' && Array.isArray(d.sessions)) {
    if (ws.claudeProfilesVersion === 1 && ws.claudeProfilesAllowed && d.claudeProfiles) {
      ws.claudeProfilesView = profilesView(d.claudeProfiles); m.claudeProfilesView = ws.claudeProfilesView;
    }
    if (typeof d.control === 'boolean') ws.remoteControlAllowed = d.control;
    if (typeof d.files === 'boolean') ws.filesAllowed = d.files;
    if (typeof d.upload === 'boolean') ws.uploadAllowed = d.upload;
    updateMachineCapabilities(m);
    // terminals parked on a background session of Claude Code's: windows, not sessions (their stored history stays)
    m.parked = new Set(Array.isArray(d.parked) ? d.parked.filter((x) => typeof x === 'string' && /^[\w:-]{1,64}$/.test(x)).slice(0, 50) : []);
    const keep = new Set();
    for (const s of d.sessions) {
      if (!s || typeof s.id !== 'string') continue;
      keep.add(s.id);
      let cur = m.sessions.get(s.id);
      if (!cur) { cur = { id: s.id, machine: m.name, msgs: [] }; m.sessions.set(s.id, cur); }
      cur.label = String(s.label || 'Claude').slice(0, 80);
      cur.project = String(s.project || '').slice(0, 60);
      cur.state = String(s.state || 'idle').slice(0, 16);
      cur.asking = typeof s.asking === 'boolean' ? s.asking : undefined;
      cur.replyWaiting = s.replyWaiting === true;
      cur.bgWaiting = s.bgWaiting === true;
      cur.bgKind = cur.bgWaiting && typeof s.bgKind === 'string' ? s.bgKind.slice(0, 24) : '';
      cur.bgStartedAt = cur.bgWaiting && +s.bgStartedAt > 0 ? +s.bgStartedAt : 0;
      cur.bgActiveAt = cur.bgWaiting && +s.bgActiveAt > 0 ? +s.bgActiveAt : 0;
      cur.steps = +s.steps || 0;
      cur.t0 = +s.t0 || Date.now(); cur.last = +s.last || Date.now();
      cur.transcriptMtime = +s.transcriptMtime > 0 ? +s.transcriptMtime : (cur.transcriptMtime || 0);
      cur.lines = Array.isArray(s.lines) ? s.lines.slice(-8).map((l) => ({ text: String(l.text || '').slice(0, 300), t: +l.t || 0, type: String(l.type || '').slice(0, 16) })) : [];
      cur.via = VIA.includes(s.via) ? s.via : 'off';
      cur.api = typeof s.api === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(s.api) ? s.api : '';   // the alias it was launched with
      if (cur.api) store.meta(m.name, s.id, { api: cur.api });   // keep it after this machine forgets the session
      cur.model = cleanModel(s.model) || cur.model || null;
      cur.ai = cleanAi(s.ai) || cur.ai || null;
      if (cur.model || cur.ai) store.meta(m.name, s.id, { model: cur.model, ai: cur.ai });
      cur.bg = s.bg === true;                        // a background session of Claude Code's (no terminal window of its own)
      cur.agents = agentRows(s.agents);              // the subagents it started (the agent's subagents.js)
      cur.perms = Array.isArray(s.perms) ? s.perms.filter((p) => p && typeof p.id === 'string').slice(0, 10).map((p) => ({
        id: str(p.id, 64), provider: p.provider === 'codex' ? 'codex' : p.provider === 'opencode' ? 'opencode' : p.provider === 'agy' ? 'agy' : p.provider === 'kiro' ? 'kiro' : 'claude', tool: str(p.tool, 80),
        cwd: str(p.cwd, 300), subagent: str(p.subagent, 80), always: str(p.always, 300), input: str(p.input, 8000), ask: p.ask === true || undefined })) : [];
    }
    for (const id of [...m.sessions.keys()]) if (!keep.has(id)) m.sessions.delete(id);
    mesh.onMachineState(m.name, [...m.sessions.values()]);
    broadcast({ t: 'sessions', data: snapshot() });
    pushEvents.sessions(m.name, [...m.sessions.values()], CONTROL && !!m.control);   // approvals waiting, long tasks finished
  } else if (d.t === 'conv' && typeof d.id === 'string' && Array.isArray(d.msgs)) {
    const s = m.sessions.get(d.id);
    if (!s) return;
    s.msgs = d.msgs.slice(-300).map((x) => ({
      role: ['user', 'assistant', 'tool', 'sys', 'cmd'].includes(x.role) ? x.role : 'sys',
      text: typeof x.text === 'string' ? x.text.slice(0, 20000) : undefined,
      items: Array.isArray(x.items) ? x.items.slice(0, 40).map((i) => String(i).slice(0, 200)) : undefined,
      t: +x.t || 0,
    }));
    for (const c of clients) if (c.sub && c.sub.machine === m.name && c.sub.id === d.id) pushConvTo(c);
  }
}

// ---------- http server ----------
const server = http.createServer(async (req, res) => {
  try {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const ip = clientIp(req);

  // --- public: the login page (it gives nothing away) ---
  if (req.method === 'GET' && (p === '/login' || p === '/login.html')) return serveFile(req, res, 'login.html', 'no-cache');
  if (req.method === 'GET' && p === '/login.js') return serveFile(req, res, 'login.js', 'no-cache');
  if (req.method === 'GET' && p === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n');
  // the installable web app and its notifications: the service worker (at the root: its scope is the whole site) and
  // the app icons -- fetched by the browser without the login cookie, and nothing in them says what this is (the
  // manifest, which does, is fetched with the cookie: below)
  if (req.method === 'GET' && p === '/sw.js') return serveFile(req, res, 'sw.js', 'no-cache');
  if (req.method === 'GET' && /^\/app\/[a-z0-9-]+\.png$/.test(p)) return serveFile(req, res, p.slice(1), 'max-age=86400');
  // Google's consent screen sends the browser back here without the (SameSite=Strict) login cookie: the one-time
  // state it carries is the check (google/account.js)
  if (req.method === 'GET' && p === '/api/google/callback') return google.handleCallback(req, res, url, send);
  // lightweight infra probes authenticate with their agent Bearer token (no browser cookie or Origin header)
  if (await infra.handleProbe(req, res, url, ip, json, readBody)) return;
  if (await fleet.handleAgent(req, res, url, ip)) return;
  if (await petPackServe.handle(req, res, url, ip, json)) return;

  // --- state-changing API: same-origin only ---
  if (req.method === 'POST' && p.startsWith('/api/') && !sameOrigin(req)) return json(res, 403, { error: 'forbidden' });
  if (await authRoutes.handlePublic(req, res, p, ip, json, readBody)) return;
  if (req.method === 'POST' && p === '/api/login') return apiLogin(req, res, ip);
  if (req.method === 'POST' && p === '/api/logout') {
    const t = cookies(req)[SID];
    if (t) { auth.endSession(t); for (const c of clients) if (c.sid === t) { try { c.ws.close(4401, 'logged out'); } catch {} } }
    setCookie(res, SID, '', 0);
    return json(res, 200, { ok: true });
  }

  // --- everything below requires a session ---
  const sess = auth.checkSession(cookies(req)[SID]);
  if (!sess) {
    if (req.method === 'GET' && !p.startsWith('/api/')) { res.writeHead(302, { ...SEC_HEADERS, Location: '/login' }); return res.end(); }
    return json(res, 401, { error: 'unauthorized' });
  }
  const trustedDev = authRoutes.currentTrust(req);
  if (trustedDev) authDevices.touchTrustedDevice(trustedDev.id, ip);
  const reqFresh = () => auth.isFresh(sess) || !!trustedDev;
  const sessForFresh = trustedDev ? { ...sess, _reqTrusted: true } : sess;

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(req, res, 'index.html', 'no-cache');
  // 深读 › 拆分: a paper's PDF in a browser window of its own (js/apps/lit-pdf-page.js)
  if (req.method === 'GET' && p === '/lit-pdf') return serveFile(req, res, 'lit-pdf.html', 'no-cache');
  // the document editor's own pages and files (office/proxy.js): its headers, not this site's
  if (office && p.startsWith(office.PREFIX + '/')) return office.web(req, res, url);
  if (office && /^\/api\/office(\/|$)/.test(p) && await office.handle(req, res, url, ip, json, send)) return;
  if (!office && req.method === 'GET' && p === '/api/office') return json(res, 200, { on: false });   // (not set up: no 编辑)
  if (req.method === 'GET' && p === '/manifest.webmanifest') return serveFile(req, res, 'manifest.webmanifest', 'no-cache');
  if (req.method === 'GET' && STATIC.test(p)) return serveFile(req, res, p.slice(1), /^\/(icons|icons-gothic|img|wall|sounds)\//.test(p) ? 'max-age=86400' : 'no-cache');
  if (serveVendor(req, res, p, send)) return;                                   // pdf.js (its modules, character maps, fonts)
  if (req.method === 'GET' && p.startsWith('/asset/')) return serveAsset(res, p.slice('/asset/'.length));
  if (req.method === 'GET' && p === '/api/sessions') return json(res, 200, { data: snapshot() });
  if(await knowledge.handle(req,res,url,sessForFresh,json,send,readBody))return;
  if(await research.handle(req,res,url,sessForFresh,json,readBody))return;
  if (mcpHub.handle(req, res, url, json)) return;                       // 控制面板 › MCP
  if (await authRoutes.handleAuthed(req, res, p, ip, sess, reqFresh, json, readBody)) return;
  if (req.method === 'POST' && p === '/api/stepup') return apiStepUp(req, res, ip, sess);
  // the machines allowed to connect (添加电脑): listing is free, changing needs a code entered within the hour
  if (req.method === 'GET' && p === '/api/agents') return json(res, 200, { items: agentsAdmin.list() });
  if (req.method === 'POST' && (p === '/api/agents/add' || p === '/api/agents/remove')) {
    if (!reqFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '需要再输一次验证码' });
    let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
    const r = p.endsWith('/add') ? agentsAdmin.add(d.name, ip) : agentsAdmin.remove(String(d.name || ''), ip);
    if (r.ok) broadcast({ t: 'sessions', data: snapshot() });
    return json(res, 200, r);
  }
  // Claude Code API aliases (控制面板 → Claude Code API, and the launch selector in 我的电脑)
  if (req.method === 'GET' && p === '/api/claude-apis') {
    const name = String(url.searchParams.get('machine') || 'nas');
    const m = machines.get(name);
    const view = name === 'nas' ? hostProfiles.list() : machineProfiles(m);
    return json(res, 200, { ok: true, ...view, machine: name, known: knownMachines(),
      online: name === 'nas' || !!(m && m.online), ready: name === 'nas' || !!profileSocket(m) });
  }
  if (req.method === 'POST' && (p === '/api/claude-apis/refresh' || p === '/api/claude-apis/save')) {
    const save = p.endsWith('/save');
    if (save && !CONTROL) return json(res, 200, { ok: false, msg: '服务器处于只读模式' });
    if (save && !reqFresh()) return json(res, 200, { ok: false, need: 'totp', msg: '需要再输一次验证码' });
    let d; try { d = JSON.parse(await readBody(req, 20000)); } catch { return json(res, 200, { ok: false, msg: '请求格式不正确' }); }
    const name = typeof d.machine === 'string' ? d.machine : '', m = machines.get(name);
    let r;
    if (name === 'nas') {
      r = save ? hostProfiles.save(d.profile || {}) : { ok: true };
      if (r.ok) r.view = hostProfiles.list();
    } else if (!m || !m.online) r = { ok: false, msg: '这台电脑不在线，请连接后刷新' };
    else r = await profileRequests.request(m, save ? 'save' : 'list', save ? d.profile : undefined);
    if (r.ok && name !== 'nas') m.claudeProfilesView = profilesView(r.view);
    if (save && r.ok) audit('claude-profile-save', ip, name, String(d.profile && d.profile.id || '').slice(0, 40));
    return json(res, 200, { ...r, machine: name });
  }
  if (req.method === 'POST' && ['/api/claude-apis/set', '/api/claude-apis/import', '/api/claude-apis/backup'].includes(p)) {
    return json(res, 200, { ok: false, msg: '现在直接管理每台电脑的 cc-environments 配置，请刷新页面后选择电脑和启动入口。' });
  }
  // wallpapers the server downloaded (display settings on the desktop)
  if (req.method === 'GET' && p === '/api/walls') return json(res, 200, { items: walls.list().map((w) => ({ name: w.name, url: '/wallpaper/' + w.name })) });
  if (req.method === 'POST' && p === '/api/wall/fetch') return apiWallFetch(req, res, ip);
  if (req.method === 'POST' && p === '/api/wall/delete') {
    let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
    const ok = walls.remove(d.name); if (ok) audit('wall-delete', ip, String(d.name));
    return json(res, ok ? 200 : 404, { ok });
  }
  if (req.method === 'GET' && p.startsWith('/wallpaper/')) {
    const w = walls.file(p.slice('/wallpaper/'.length));
    if (!w) return send(res, 404, 'not found');
    return fs.readFile(w.f, (e, buf) => e ? send(res, 404, 'not found') : send(res, 200, buf, w.type, { 'Cache-Control': 'max-age=86400' }));
  }
  if (req.method === 'GET' && p === '/api/embed/status') {
    json(res, 200, embed ? await embed.status() : { ok: true, enabled: false });
    return;
  }
  // 日报 (summary/index.js)
  if (summary && /^\/api\/(report|search|ask)/.test(p) && await summary.handle(req, res, url, ip, json)) return;
  if (p.startsWith('/api/todos') && await todos.handle(req, res, p, ip, json, readBody, url)) return;
  if (p.startsWith('/api/marks') && await marks.handle(req, res, p, ip, json, readBody)) return;
  if (p.startsWith('/api/fs-catalog') && await fsCatalog.handle(req, res, url, ip, json, readBody)) return;
  if (p.startsWith('/api/mesh/') && await mesh.handle(req, res, url, ip, json, readBody, reqFresh)) return;
  if (p.startsWith('/api/fleet') && await fleet.handle(req, res, url, ip, json, readBody, reqFresh)) return;
  if (p.startsWith('/api/infra/') && await infra.handleBrowser(req, res, url, ip, json, readBody, reqFresh)) return;
  if (/^\/api\/push(\/|$)/.test(p) && await push.handle(req, res, p, ip, json, readBody)) return;
  if (req.method === 'GET' && p === '/api/commands') {             // a machine's own slash commands (agent/commands.js)
    const m = machines.get(String(url.searchParams.get('machine') || ''));
    const provider = url.searchParams.get('provider');
    const key = provider === 'codex' ? 'codexCmds' : provider === 'agy' ? 'agyCmds' : provider === 'kiro' ? 'kiroCmds' : provider === 'opencode' ? 'opencodeCmds' : 'cmds';
    return json(res, 200, { list: (m && m[key]) || [] });
  }
  if (req.method === 'GET' && p === '/api/session/export') {
    const machine = String(url.searchParams.get('machine') || ''), id = String(url.searchParams.get('id') || '');
    const x = machine && id ? exporter.build(machine, id, url.searchParams.get('fmt') === 'txt' ? 'txt' : 'md') : null;
    if (!x) return send(res, 404, 'not found');
    audit('session-export', ip, `${machine}|${id}`.slice(0, 160));
    return send(res, 200, x.body, x.type, { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(x.name)}`, 'Cache-Control': 'no-store' });
  }
  if (/^\/api\/notes?(\/|$)/.test(p) && await notes.handle(req, res, url, ip, json, readBody)) return;
  if (/^\/api\/boards?(\/|$)/.test(p) && await boards.handle(req, res, url, ip, json, readBody, (r, buf) => send(r, 200, buf, 'image/png', { 'Cache-Control': 'no-store' }))) return;
  if (/^\/api\/google(\/|$)/.test(p) && await google.handle(req, res, p, ip, json, readBody, reqFresh)) return;
  if (await calendarView.handle(req, res, url, json)) return;
  if (/^\/api\/mail(\/|$)/.test(p) && await mail.handle(req, res, url, ip, json, readBody, reqFresh)) return;
  if (lit && /^\/api\/lit(\/|$)/.test(p) && await lit.handle(req, res, url, ip, json, readBody)) return;
  if (req.method === 'GET' && p === '/api/magpie/status') return json(res, 200, magpie.status(url.searchParams.get('period')));
  // OpenCode 配置指南's generator: every model and routing group the gateway offers, with what a config entry needs
  if (req.method === 'GET' && p === '/api/magpie/opencode-models') return json(res, 200, magpie.opencodeModels());
  // AI 模型: each job's model / effort, Codex's version and updates (server/ai)
  if (summary && /^\/api\/ai(\/|$)/.test(p) && await summary.ai.handle(req, res, url, ip, json, readBody, reqFresh)) return;
  // a copy of an artifact kept on the NAS (artifacts.js): pictures and text shown, anything else downloaded
  if (req.method === 'GET' && p === '/api/artifact') {
    const f = artifacts.fileOf(String(url.searchParams.get('sha') || ''));
    if (!f) return send(res, 404, 'not found');
    const name = path.basename(String(url.searchParams.get('name') || 'file')).replace(/[^\w.\-一-龥 ]/g, '_').slice(0, 120) || 'file';
    const ext = path.extname(name).toLowerCase();
    const IMG = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    const TXT = /^\.(txt|md|py|js|ts|m|json|csv|log|sh|ps1|bat|tex|c|cpp|h|java|go|rs|yaml|yml|toml|ini|cfg)$/;
    const type = IMG[ext] || (TXT.test(ext) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    const disp = IMG[ext] || TXT.test(ext) ? 'inline' : 'attachment';
    audit('artifact-read', ip, url.searchParams.get('sha').slice(0, 16));
    return fs.readFile(f, (e, buf) => e ? send(res, 404, 'not found') : send(res, 200, buf, type,
      { 'Content-Disposition': `${disp}; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'private, max-age=86400' }));
  }

  return send(res, 404, 'not found');
  } catch (err) {
    console.error('HTTP route error:', err && err.message ? err.message : err);
    if (!res.headersSent) send(res, 500, 'internal error');
    else res.destroy();
  }
});

function serveFile(req, res, name, cache) {
  const f = path.join(PUBLIC, name);
  if (!f.startsWith(PUBLIC + path.sep)) return send(res, 404, 'not found');
  // (static.js: ETag / 304 and gzip, so loading the page again costs little)
  sendFile(req, res, f, { ...SEC_HEADERS, 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', ...(cache ? { 'Cache-Control': cache } : {}) }, () => send(res, 404, 'not found'));
}
function serveAsset(res, rel) {
  rel = rel.replace(/\\/g, '/');
  if (!ASSET_OK.test(rel)) return send(res, 404, 'not found');
  const f = path.join(ASSETS, rel);
  if (!f.startsWith(ASSETS + path.sep)) return send(res, 404, 'not found');
  fs.readFile(f, (e, buf) => e ? send(res, 404, 'not found') : send(res, 200, buf, TYPES[path.extname(f)] || 'application/octet-stream', { 'Cache-Control': 'max-age=86400' }));
}

// ---------- login: username + password + TOTP in ONE request, one generic answer ----------
// A wrong password and a wrong code look exactly the same, so the password cannot be guessed on its own.
// The code is only checked (and so only used up) once the password is right.
const FAIL = { error: 'failed' };
async function apiLogin(req, res, ip) {
  const wait = auth.lockedFor(ip);
  if (wait > 0) return json(res, 429, { error: 'locked', retryMs: wait });
  let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
  const okUser = typeof d.user === 'string' && auth.sameText(d.user, cfg.user);
  const okPass = typeof d.password === 'string' && d.password.length <= 1024 && auth.verifyPassword(d.password, cfg.password);
  const trustedDev = authRoutes.currentTrust(req);
  const okCode = trustedDev ? true : auth.verifyTotp(cfg.totpSecret, d.code);
  const ok = okUser && okPass && okCode;
  if (!ok) {
    auth.recordFail(ip);
    audit('login-fail', ip, okUser && okPass ? '(code)' : '');
    return json(res, 401, FAIL);
  }
  auth.clearFails(ip);
  const sid = auth.newSession(ip, String(req.headers['user-agent'] || '').slice(0, 200));
  setCookie(res, SID, sid, 24 * 3600);
  if (trustedDev) {
    authDevices.touchTrustedDevice(trustedDev.id, ip, Date.now(), true);
    audit('login-ok', ip, `(trusted:${trustedDev.name})`);
  } else if (d.trustDevice === true) {
    const issued = authRoutes.issueTrustCookie(res, ip, req, d.deviceName);
    audit('login-ok', ip, `(trust-issued:${issued.item.name})`);
  } else {
    audit('login-ok', ip);
  }
  return json(res, 200, { ok: true });
}
let wallBusy = 0;
async function apiWallFetch(req, res, ip) {
  let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
  if (wallBusy >= 2) return json(res, 429, { ok: false, msg: '正在下载别的图片，稍后再试' });
  wallBusy++;
  try {
    const name = await walls.fetchUrl(d.url);
    audit('wall-fetch', ip, name);
    return json(res, 200, { ok: true, name, url: '/wallpaper/' + name });
  } catch (e) {
    return json(res, 200, { ok: false, msg: String(e && e.message || '下载失败').slice(0, 120) });
  } finally { wallBusy--; }
}
// re-enter the code before acting on a machine (see auth.FRESH_MS)
async function apiStepUp(req, res, ip, sess) {
  const wait = auth.lockedFor(ip);
  if (wait > 0) return json(res, 429, { error: 'locked', retryMs: wait });
  let d = {}; try { d = JSON.parse(await readBody(req)); } catch {}
  if (!auth.verifyTotp(cfg.totpSecret, d.code)) {
    auth.recordFail(ip);
    audit('stepup-fail', ip);
    return json(res, 401, FAIL);
  }
  auth.markFresh(sess);
  if (d.trustDevice === true) {
    const prev = authRoutes.currentTrust(req);
    if (prev) authDevices.revokeTrustedDevice(prev.id);
    const issued = authRoutes.issueTrustCookie(res, ip, req, d.deviceName);
    audit('stepup-ok', ip, `(trust-issued:${issued.item.name})`);
  } else {
    audit('stepup-ok', ip);
  }
  return json(res, 200, { ok: true });
}

// ---------- websockets: /ws for the browser, /agent for machines ----------
const wssBrowser = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const wssAgent = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const AGENT_SPLIT = !!(cfg.agent && cfg.agent.port);
const lanEndpoints = [];

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/ws') {
    // the socket can act on machines: only the dashboard's own pages may open it (no cross-site hijacking)
    if (!sameOrigin(req)) {
      audit('ws-bad-origin', clientIp(req), String(req.headers.origin || '-').slice(0, 100));
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy();
    }
    const sid = cookies(req)[SID];
    if (!auth.checkSession(sid)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wssBrowser.handleUpgrade(req, socket, head, (ws) => wssBrowser.emit('connection', ws, req, sid));
  } else if (office && url.pathname.startsWith(office.PREFIX + '/')) {
    // the document editor's socket: a logged-in page of this site only
    const sid = cookies(req)[SID];
    if (!sameOrigin(req) || !auth.checkSession(sid)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    office.upgrade(req, socket, head, url, () => !!auth.checkSessionQuiet(sid));
  } else if (url.pathname === '/agent' && !AGENT_SPLIT) {
    agentUpgrade(req, socket, head);
  } else {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy();
  }
});
// agents: bearer token (or ?token= for simple clients)
function agentUpgrade(req, socket, head, opts = {}) {
  if (opts.lanOnly && !isPrivateLanIp(req.socket.remoteAddress)) {
    audit('agent-lan-reject', clientIp(req));
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  const url = new URL(req.url, 'http://localhost');
  {
    // agents authenticate with a bearer token in the Authorization header (or ?token= for simple clients)
    const hdr = String(req.headers['authorization'] || '');
    const tok = hdr.startsWith('Bearer ') ? hdr.slice(7) : url.searchParams.get('token') || '';
    reloadAgents();
    const a = tok && auth.matchAgent(cfg.agents, tok);
    if (!a) { audit('agent-reject', clientIp(req)); socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wssAgent.handleUpgrade(req, socket, head, (ws) => wssAgent.emit('connection', ws, req, a));
  }
}

wssBrowser.on('connection', (ws, req, sid) => {
  const c = { ws, sub: null, sid, ip: clientIp(req), trustToken: cookies(req)[TRUST_COOKIE] || '', binFs: false };
  clients.add(c);
  try { ws.send(JSON.stringify({ t: 'sessions', data: snapshot() })); } catch {}
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      if (!Buffer.isBuffer(raw) || raw.length < 13 || raw[0] !== 0x41 || raw[1] !== 0x01 || raw[2] !== KIND_UP) return;
      if (!auth.checkSession(c.sid)) { try { ws.close(4401, 'logged out'); } catch {} return; }
      const frame = decodeFsFrame(raw);
      if (frame && frame.kind === KIND_UP) fsRelay.fromBrowserBinary(c, frame);
      return;
    }
    // (64 KB at most, but for a piece of an upload: the socket's maxPayload)
    if (raw.length > 64000 && !raw.subarray(0, 16).toString().startsWith('{"t":"fs-up"')) return;
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (d.t === 'hello-web') {
      if (d.binFs === 1) c.binFs = true;
      return;
    }
    if (d.t === 'watch' && typeof d.machine === 'string' && typeof d.id === 'string') {
      c.sub = { machine: d.machine, id: d.id }; pushConvTo(c);
    } else if (d.t === 'unwatch') c.sub = null;
    // the page asking whether this socket still works (back from the background on a phone: public/js/net.js)
    else if (d.t === 'ping') { try { ws.send('{"t":"pong"}'); } catch {} }
    // this page on screen or not (its own push subscription): a device showing Windose gets no notifications meanwhile
    else if (d.t === 'push-here' && typeof d.endpoint === 'string' && d.endpoint.length < 1000) push.here(d.endpoint, d.on === true);
    else if ((d.t === 'fs' || d.t === 'fs-cancel' || d.t === 'fs-up' || d.t === 'fs-up-end') && typeof d.rid === 'string' && d.rid.length < 40) {
      if (!auth.checkSession(c.sid)) { try { ws.close(4401, 'logged out'); } catch {} return; }
      fsRelay.fromBrowser(c, d);                                       // file explorer (and uploads where allowed)
    }
    else if ((d.t === 'send' || d.t === 'key' || d.t === 'screen' || d.t === 'decide' || d.t === 'launch' || d.t === 'resume') && typeof d.rid === 'string' && d.rid.length < 40) {
      // the login may have expired or been logged out while the socket stayed open
      if (!auth.checkSession(c.sid)) { try { ws.close(4401, 'logged out'); } catch {} return; }
      onBrowserAction(c, d);
    }
  });
  // the login can expire (or be ended elsewhere) while the socket stays open: re-check every minute
  const recheck = setInterval(() => { if (!auth.checkSessionQuiet(c.sid)) { try { ws.close(4401, 'expired'); } catch {} } }, 60e3);
  const gone = () => { clearInterval(recheck); clients.delete(c); fsRelay.dropClient(c); dropClientPending(c); };
  ws.on('close', gone);
  ws.on('error', gone);
});

wssAgent.on('connection', (ws, req, a) => {
  const m = machine(a.name);
  m.online = true; m.since = Date.now();
  ws.claudeProfilesVersion = 0; ws.claudeProfilesAllowed = false;
  ws.remoteControlAllowed = false; ws.filesAllowed = false; ws.uploadAllowed = false;
  ws.isLan = isPrivateLanIp(req.socket.remoteAddress);
  ws.binFs = false; ws.p2pFs = false;
  if (!m.sockets) m.sockets = new Set();
  m.sockets.add(ws);
  audit('agent-online', a.name, clientIp(req));
  broadcast({ t: 'sessions', data: snapshot() });
  // where the stored conversations of this machine stand: the agent streams on from there
  try {
    ws.send(JSON.stringify({
      t: 'sync',
      offsets: store.offsets(a.name),
      ...(lanEndpoints.length ? { lanEndpoints } : {}),
    }));
  } catch {}
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      const frame = decodeFsFrame(raw);
      if (frame) mesh.fromAgentBinary(m, frame) || fsRelay.fromAgentBinary(m, frame);
      return;
    }
    onAgentMessage(m, raw, ws);
  });             // size capped by maxPayload
  const ping = setInterval(() => { try { ws.ping(); } catch {} }, 30000);
  const down = () => {
    profileRequests.drop(ws); fleet.dropSocket(ws);
    clearInterval(ping); m.sockets.delete(ws);
    updateMachineCapabilities(m);
    if (m.sockets.size === 0) { m.online = false; fsRelay.dropMachine(a.name); audit('agent-offline', a.name); broadcast({ t: 'sessions', data: snapshot() }); }
  };
  ws.on('close', down); ws.on('error', down);
});

const host = cfg.web && cfg.web.host || '127.0.0.1';
const port = cfg.web && cfg.web.port || 8787;
server.listen(port, host, () => console.log(`Ame 看板监听 http://${host}:${port}  —— 远程控制${CONTROL ? '开（各机器 agent 另需 "control": true）' : '关（只读）'}`));
// agents on their own listener (a VPN address): nothing but /agent is served there, and /agent is not on the web one
if (AGENT_SPLIT) {
  const ah = cfg.agent.host || '127.0.0.1';
  if (ah === '0.0.0.0' || ah === '::') console.warn('警告：agent 监听在所有网卡上，建议改成 VPN 地址（如 Tailscale 的 100.x.x.x）');
  const makeAgentHttp = () => http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (await infra.handleProbe(req, res, url, clientIp(req), json, readBody)) return;
      if (await fleet.handleAgent(req, res, url, clientIp(req))) return;
      if (await petPackServe.handle(req, res, url, clientIp(req), json)) return;
      res.writeHead(404); res.end();
    } catch (err) {
      console.error('Agent HTTP error:', err && err.message ? err.message : err);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
      else res.destroy();
    }
  });
  const agentServer = makeAgentHttp();
  agentServer.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://localhost').pathname === '/agent') return agentUpgrade(req, socket, head);
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy();
  });
  agentServer.listen(cfg.agent.port, ah, () => console.log(`agent 入口 ws://${ah}:${cfg.agent.port}/agent`));

  if (cfg.agent.lan !== false) {
    const candidates = typeof cfg.agent.lanHost === 'string' && cfg.agent.lanHost
      ? [cfg.agent.lanHost]
      : listLocalLanIps();
    if (ah === '0.0.0.0' || ah === '::') {
      for (const ip of candidates) if (isPrivateLanIp(ip)) lanEndpoints.push(`ws://${ip}:${cfg.agent.port}/agent`);
    } else {
      if (isPrivateLanIp(ah)) lanEndpoints.push(`ws://${ah}:${cfg.agent.port}/agent`);
      for (const lanIp of candidates) {
        if (lanIp === ah || !isPrivateLanIp(lanIp)) continue;
        const lanSrv = makeAgentHttp();
        lanSrv.on('upgrade', (req, socket, head) => {
          if (new URL(req.url, 'http://localhost').pathname === '/agent') return agentUpgrade(req, socket, head, { lanOnly: true });
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy();
        });
        lanSrv.on('error', (err) => console.warn(`agent LAN 监听跳过 ${lanIp}:${cfg.agent.port} (${err && err.code || err.message})`));
        lanSrv.listen(cfg.agent.port, lanIp, () => {
          const ep = `ws://${lanIp}:${cfg.agent.port}/agent`;
          if (!lanEndpoints.includes(ep)) lanEndpoints.push(ep);
          console.log(`agent LAN 入口 ${ep}`);
        });
      }
    }
  }
}
