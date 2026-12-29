// The daily work summary (日报): wiring and the web API. Settings are config.json "summary" (all optional):
//   enabled     false turns it off
//   codex       the Codex CLI (default ~/.local/bin/codex on Linux, "codex" elsewhere), or [command, ...args]
//   claude      Claude Code, the same way (default ~/.local/bin/claude on Linux, "claude" elsewhere)
//   model       default "gpt-6-luna" (控制面板 → AI 模型 picks per job, and a backup)
//   proxies     HTTP proxies tried in order, e.g. ["http://<PC>:10810", "http://127.0.0.1:1057"] (the PC's v2rayN,
//               then the AWS way out, deploy/nas/egress.sh); none = direct
//   categories  [{ match, cat }] folder rules for 科研 / 个人小项目 / 杂活 (see classify.js)
//   at "04:30", quietMin 30, maxWaitMin 240: when the morning report is written (quiet = the user's own
//               conversations; at the latest maxWaitMin after "at")
//   backupMaxMB 5: artifacts (files made outside a tracked repository) up to this size are copied to the NAS
//   artifactIgnore []: extra folder names or path prefixes excluded from the artifacts index (also cfg.artifacts.ignore)
'use strict';
const os = require('os');
const path = require('path');
const { createReports } = require('./reports');
const { createGenerator } = require('./generate');
const { createScheduler } = require('./scheduler');
const { createClassifier } = require('./classify');
const { createMeshDigest } = require('./mesh-digest');
const { createEgress } = require('../egress');
const { createSearch } = require('./search');
const { createQA } = require('./qa');
const { createWeekly, mondayOf } = require('./weekly');
const { createAi } = require('../ai');
const { readBody } = require('../lib/http-util');

// onNote(note): a new daily / weekly report is there -- the server passes the short note on to each machine's agent
// (the pet's morning bubble)
// calendar(from, to): Google Calendar events for a report's window (google/index.js forReport), or null
// harness(from, to): the harnesses' new versions and updates in the window (fleet/index.js digest), or null
// mesh: { listProjects(), readBoard(projectId) } of AmeMesh (collaboration projects in the report), or null
function createSummary({ store, dir, cfg = {}, resumeCmd, artifacts = null, todos = null, notes = null, calendar = null, harness = null, pdfDigest = null, mesh = null, searchIndex = null, embed = null, mail = () => null, claudeApis = null, magpie = null, onNote = () => {}, onDailyGenerated = null, beforeWeekly = null, log = console.log, audit = () => {} }) {
  if (cfg.enabled === false) return null;
  const reports = createReports(dir);
  const linux = process.platform === 'linux';
  const codex = {
    bin: cfg.codex || (linux ? path.join(os.homedir(), '.local', 'bin', 'codex') : 'codex'),
    model: cfg.model || 'gpt-6-luna',
    // Synology: Entware's busybox ps (earlier in PATH) breaks codex; the system's tools first
    pathPrefix: cfg.pathPrefix != null ? cfg.pathPrefix : (linux ? '/usr/bin' : ''),
    timeoutMs: (+cfg.timeoutMin || 20) * 60e3,
  };
  // Claude Code, for the jobs set to a Claude model (and as the backup)
  const claude = {
    bin: cfg.claude || (linux ? path.join(os.homedir(), '.local', 'bin', 'claude') : 'claude'),
    pathPrefix: codex.pathPrefix,
    timeoutMs: codex.timeoutMs,
  };
  const egress = Array.isArray(cfg.proxies) && cfg.proxies.length ? createEgress({ proxies: cfg.proxies, log }) : null;
  // which model / effort each job uses and the backup, asking Codex or Claude Code, both kept up to date
  // (控制面板 → AI 模型); cfg.codexHome / cfg.claudeHome: tests
  const ai = createAi({ dataDir: path.dirname(dir), codex, claude, egress, fallbackModel: codex.model, codexHome: cfg.codexHome, claudeHome: cfg.claudeHome, apiBase: cfg.claudeApiBase, claudeApis, magpie, embed, machine: 'nas', log, audit });
  const meshDigest = mesh && typeof mesh.listProjects === 'function' ? createMeshDigest(mesh) : null;
  const gen = createGenerator({ store, reports, classify: createClassifier(cfg.categories), ask: ai.ask, resumeCmd, log,
    artifacts, todos, calendar, harness, pdfDigest, mesh: meshDigest, backupBytes: (cfg.backupMaxMB != null ? +cfg.backupMaxMB : 5) * 1e6 });
  // the user's own last activity: sessions that are not AmeMesh nodes (those may work through the night)
  function userLastActivity() {
    if (!meshDigest) return store.lastActivity();
    let idx = null;
    try { idx = meshDigest.sessionIndex(); } catch { return store.lastActivity(); }
    let last = 0;
    for (const [machine, list] of Object.entries(store.sessions())) {
      for (const e of list) if (e.last > last && !meshDigest.lookup(idx, machine, e.id)) last = e.last;
    }
    return last;
  }
  const weekly = createWeekly({ reports, ask: gen.ask, todos, beforeWeekly, log });
  // the short note for the pet: the latest daily report that is not a backfill, and its week when that is written
  function latestNote() {
    const r = reports.latest();
    if (!r) return null;
    const ps = r.projects || [];
    const w = reports.getWeek(mondayOf(r.date));
    return { date: r.date, headline: r.headline || '', projects: ps.filter((p) => p.category !== 'chore').map((p) => p.name).slice(0, 5),
      open: todos ? todos.open().length : 0, done: (r.todosDone || []).length, chores: ps.filter((p) => p.category === 'chore').length,
      week: w && w.end === r.date ? { start: w.start, end: w.end, headline: w.headline || '' } : undefined };
  }
  const [hh, mm] = String(cfg.at || '04:30').split(':').map(Number);
  const scheduler = createScheduler({ reports, store, generate: gen.generate, weekly, notify: () => { const n = latestNote(); if (n) onNote(n); }, onDailyGenerated, log,
    at: [hh || 0, mm || 0], quietMs: (cfg.quietMin != null ? +cfg.quietMin : 30) * 60e3, tickMs: +process.env.AME_SUMMARY_TICK_MS || 60e3,
    maxWaitMs: (cfg.maxWaitMin != null ? +cfg.maxWaitMin : 240) * 60e3, lastActivity: userLastActivity });

  // search over reports, artifacts and every stored conversation; 问一问 on top of it
  const search = createSearch({ storeDir: path.dirname(dir), reports, artifacts, notes, sessions: () => store.sessions(), index: searchIndex, embed, mail });
  const qa = createQA({ search, reports, notes, mail, ask: gen.ask, log });

  // the web API; true when the request was one of ours
  async function handle(req, res, url, ip, json) {
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/search') {
      const scope = url.searchParams.get('scope') === 'sessions' ? 'sessions' : 'all';   // sessions: the dashboard list
      const mode = url.searchParams.get('mode') === 'keyword' ? 'keyword' : 'hybrid';
      const opts = scope === 'sessions' ? { scope, mode, maxSessions: 200, hitsPerSession: 1 } : { mode };
      const resData = await search.searchHybrid(String(url.searchParams.get('q') || '').slice(0, 200), opts);
      if (resData && Array.isArray(resData.sessions) && typeof store.isInternal === 'function') {
        resData.sessions = resData.sessions.filter((s) => !store.isInternal(s.machine, s.id));
      }
      json(res, 200, resData);
      return true;
    }
    if (req.method === 'GET' && p === '/api/ask') { json(res, 200, { job: qa.state() }); return true; }
    if (req.method === 'POST' && p === '/api/ask') {
      let d = {}; try { d = JSON.parse(await readBody(req, 4096)); } catch {}
      const r = qa.start(d.q);
      if (r.ok) audit('ask', ip, `len=${String(d.q || '').length}`);
      json(res, 200, r);
      return true;
    }
    if (req.method === 'GET' && p === '/api/reports') {
      const d = reports.get('draft');
      json(res, 200, { items: reports.list(), weeks: reports.listWeeks(), status: scheduler.status(), draft: d ? { headline: d.headline, from: d.from, to: d.to } : null });
      return true;
    }
    if (req.method === 'GET' && p === '/api/report') {
      const r = reports.get(url.searchParams.get('date'));
      json(res, r ? 200 : 404, r || { error: 'not found' });
      return true;
    }
    if (req.method === 'GET' && p === '/api/report/session') {        // one conversation's daily notes
      const machine = String(url.searchParams.get('machine') || ''), id = String(url.searchParams.get('id') || '');
      json(res, 200, { items: machine && id ? reports.sessionNotes(machine, id) : [] });
      return true;
    }
    if (req.method === 'GET' && p === '/api/report/backfill') {       // what a backfill would do (asked before starting it)
      json(res, 200, { days: scheduler.backfillDays(30).map((j) => j.date) });
      return true;
    }
    if (req.method === 'POST' && p === '/api/report/backfill') {
      const r = scheduler.backfill(30);
      if (r.ok) audit('report-backfill', ip, `days=${r.total}`);
      json(res, 200, r);
      return true;
    }
    if (req.method === 'POST' && p === '/api/report/draft') {
      const started = scheduler.draft();
      if (started) audit('report-draft', ip);
      json(res, 200, { ok: started, msg: started ? '' : '正在生成，请稍等' });
      return true;
    }
    return false;
  }

  // ask(prompt, schema): one question to the model through the same proxies (the mail's triage uses it too)
  return { handle, scheduler, reports, generate: gen.generate, latestNote, ask: gen.ask, ai, syncSearchDocs: () => search.syncDocs() };
}

module.exports = { createSummary };
