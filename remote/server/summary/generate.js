// Writes one report for [from, to): every stored session that said something in that window is condensed
// (digest.js), hinted (classify.js); long ones get a summary of their own first (cached), then the model writes the
// day (prompts.js). The numbers -- minutes, files, sessions, how to resume them -- are counted here, not by the model.
'use strict';
const { digest } = require('./digest');
const { DAY_SCHEMA, SESSION_SCHEMA, sessionPrompt, dayPrompt } = require('./prompts');
const { DEFAULT_IGNORE, normKey, normPath } = require('../artifacts');

const SESSION_INLINE = 20000;      // a session longer than this (chars) is summarized on its own first
const SESSION_MAX = 120000;        // what one session summary may be given at most
const DAY_MAX = 150000;            // the day's prompt: summarize more sessions until it fits

// not artifacts: scratch space and the assistants' own folders (plans, memory, sessions)
const NOT_ARTIFACT = DEFAULT_IGNORE;
// sessions started by AmeTyping itself, not by the user (a backup filter: they are launched ephemeral where the CLI allows)
const BACKGROUND_FIRST = /^\s*你是只读的「记忆核查员」/;
// a session working as an AmeMesh node other than the Master (the Master is the conversation the user talks to)
const isAgent = (m) => Boolean(m && m.role !== 'master');
const MAX_ARTIFACTS = 80;

// calendar(from, to): the Google Calendar events in the window (google/index.js forReport; it also syncs 重要计划 ticked
// off in Google Tasks first), background for the report; none when Google is not connected
// ask(prompt, schema, task): one question to the model that job uses, the backup when it fails (ai/ask.js)
// harness(from, to): new versions of the coding agents and what each computer updated in the window (fleet/index.js
// digest): shown in the report as it is, the major changes the release notes have first
// mesh: summary/mesh-digest.js (AmeMesh collaboration projects: which sessions are their nodes, what they did)
function createGenerator({ store, reports, classify, ask, resumeCmd, log = () => {}, artifacts = null, todos = null, calendar = null, harness = null, pdfDigest = null, mesh = null, backupBytes = 5e6 }) {
  // files the sessions wrote that git does not keep (no repository with a remote, or not committed): each machine's
  // agent checks them (only files that session wrote, not secrets) and sends copies of small ones. A machine that is
  // offline: its files are listed unchecked.
  async function findArtifacts(items) {
    const excluded = artifacts && typeof artifacts.isExcluded === 'function'
      ? (m, p) => artifacts.isExcluded(m, p)
      : artifacts && typeof artifacts.isIgnored === 'function'
        ? (m, p) => artifacts.isIgnored(p)
        : (m, p) => NOT_ARTIFACT.test(p);
    const byPath = new Map();
    for (const it of items) for (const f of it.digest.files) {
      if (excluded(it.s.machine, f.path)) continue;
      const k = normKey(it.s.machine, f.path);
      let a = byPath.get(k);
      if (!a) { a = { machine: it.s.machine, path: f.path, op: f.op, keys: new Set(), ids: new Set() }; byPath.set(k, a); }
      else a.path = f.path;
      if (f.op === 'write') a.op = 'write';
      a.keys.add(it.key); a.ids.add(it.s.id);
    }
    const out = [];
    const machinesOf = new Map();
    for (const a of byPath.values()) { if (!machinesOf.has(a.machine)) machinesOf.set(a.machine, []); machinesOf.get(a.machine).push(a); }
    for (const [machine, list] of machinesOf) {
      const res = artifacts ? await artifacts.check(machine, list.map((a) => ({ id: [...a.ids][0], ids: [...a.ids], path: a.path })), { maxBytes: backupBytes }) : null;
      const got = new Map((res || []).map((r) => [normPath(r.path), r]));
      let refused = 0;
      for (const a of list) {
        const r = got.get(normPath(a.path));
        if (res && (!r || !r.ok)) { refused++; continue; }             // not that session's, a secret, or unreadable
        if (r && !r.exists) continue;                                  // written and gone again
        if (r && r.repo) continue;                                     // inside any git repository: owned by git, not this index
        out.push({ machine, path: a.path, op: a.op, sessions: [...a.keys], sessionIds: [...a.ids], unchecked: !res,
          size: r ? r.size : 0, mtime: r ? r.mtime : 0, exists: r ? r.exists : null, sha: r ? r.sha : '', backed: !!(r && r.backed),
          repo: r && r.repo ? { root: r.repo.root, remote: r.repo.remote, tracked: r.repo.tracked } : null });
      }
      if (refused) log(`日报：${machine} 有 ${refused} 个文件没通过检查（不是该会话写的 / 敏感文件）`);
    }
    return out.slice(0, MAX_ARTIFACTS).map((a, i) => ({ ref: 'A' + (i + 1), ...a }));
  }
  // the sessions active in the window, oldest first, as S1, S2, ...
  function collect(from, to) {
    const items = [];
    let idx = null;
    try { idx = mesh ? mesh.sessionIndex() : null; } catch (e) { log('日报：读取协作项目失败：' + e.message); }
    for (const [machine, list] of Object.entries(store.sessions())) {
      for (const e of list) {
        if (e.last < from || e.first >= to) continue;
        const recs = store.records(machine, e.id, from, to).filter((r) => r.role !== 'title');
        if (!recs.some((r) => r.role === 'user' || r.role === 'assistant')) continue;
        const firstUser = recs.find((r) => r.role === 'user');
        if (firstUser && BACKGROUND_FIRST.test(firstUser.text || '')) continue;
        const s = { machine, id: e.id, title: e.title, project: e.project, cwd: e.cwd };
        const d = digest(s, recs);
        items.push({ s, recs, digest: d, hint: classify(d), mesh: idx ? mesh.lookup(idx, machine, e.id) : null });
      }
    }
    items.sort((a, b) => a.digest.first - b.digest.first);
    items.forEach((it, i) => { it.key = 'S' + (i + 1); });
    return items;
  }

  async function summarizeSession(it, from) {
    const key = `${it.s.machine}|${it.s.id}|${from}|${it.digest.last}`;
    const cached = reports.cacheGet(key);
    if (cached) { it.summary = cached; return; }
    let d = it.digest;
    if (d.text.length > SESSION_MAX) d = digest(it.s, it.recs, { userMax: 600, replyMax: 150 });
    if (d.text.length > SESSION_MAX) d = { ...d, text: d.text.slice(0, SESSION_MAX * 0.25) + '\n……（中间省略）……\n' + d.text.slice(-SESSION_MAX * 0.75) };
    log(`日报：先总结长会话 ${it.key}（${it.s.title || it.s.id}，${d.text.length} 字）`);
    it.summary = await ask(sessionPrompt(d, it.hint), SESSION_SCHEMA, 'session');
    reports.cachePut(key, it.summary);
  }

  // job: { from, to, date, draft, brief } -- brief: a backfilled past day (shorter, no open items carried in; a day
  // without sessions writes nothing and returns null)
  async function generate(job) {
    const { from, to, date } = job;
    const items = collect(from, to);
    if (job.brief && !items.length) return null;
    const events = calendar && !job.brief ? await calendar(from, to).catch(() => []) : [];
    // the important items still open are checked against these conversations (not for a backfilled past day: an
    // item starred today cannot have been done back then); other loose ends are not carried from day to day
    const important = todos && !job.brief ? todos.open().slice(0, 40).map((t, i) => ({ ...t, ref: 'T' + (i + 1) })) : [];
    for (const it of items) if (it.digest.text.length > SESSION_INLINE) await summarizeSession(it, from);
    const size = () => items.reduce((n, it) => n + (it.summary ? 800 : it.digest.text.length), 0);
    for (const it of [...items].sort((a, b) => b.digest.text.length - a.digest.text.length)) {
      if (size() <= DAY_MAX) break;
      if (!it.summary && it.digest.text.length > 3000) await summarizeSession(it, from);
    }
    const arts = items.length ? await findArtifacts(items) : [];
    let meshProjects = [];
    try { meshProjects = mesh ? mesh.forWindow(from, to) : []; } catch (e) { log('日报：读取协作项目失败：' + e.message); }
    meshProjects.forEach((m, i) => { m.key = 'M' + (i + 1); });
    const ans = items.length || meshProjects.length
      ? await ask(dayPrompt({ from, to, sessions: items, todos: important, artifacts: arts, events, mesh: meshProjects, brief: !!job.brief }), DAY_SCHEMA, 'daily')
      : { headline: '这段时间没有 AI 会话记录', projects: [], open: [], plans: [], keywords: [], artifacts: [], todos: [], notes: [] };
    const report = assemble(job, items, ans, arts, important, meshProjects);
    if (events.length) report.events = events;
    if (harness && !job.brief) { try { const hx = harness(from, to); if (hx) report.harness = hx; } catch (e) { log('日报：harness 更新没能写进去：' + e.message); } }
    if (pdfDigest && !job.brief) {
      try { const pdf = pdfDigest(from, to); if (pdf) report.pdf = pdf; }
      catch (e) { log('日报：未能统计文献附件：' + e.message); }
    }
    // what the model found done is ticked off the list, with its reason
    for (const t of report.todosDone) todos.complete(t.id, date, t.evidence);
    reports.save(report);
    if (artifacts && report.artifacts.length) artifacts.record(date, report.artifacts);
    if (artifacts && !job.draft && !job.brief && typeof artifacts.maintain === 'function') {
      artifacts.maintain().catch((e) => log(`日报：产出物自洁失败：${e.message}`));
    }
    log(`日报 ${job.draft ? '（到现在）' : date}${job.brief ? '（补录）' : ''} 已生成：${items.length} 个会话，${report.stats.minutes} 分钟`);
    return report;
  }

  function assemble({ from, to, date, draft, brief }, items, ans, arts = [], important = [], meshProjects = []) {
    const byKey = new Map(items.map((it) => [it.key, it]));
    const meshByKey = new Map(meshProjects.map((m) => [m.key, m]));
    // the model sometimes decorates a reference ("S1：/home/u/x", "O2 整理…"): only the number counts
    const ref = (v, letter) => { const m = new RegExp(letter + '\\d+').exec(String(v || '')); return m ? m[0] : ''; };
    const catOf = new Map();
    // a session's time counts once, for the first project that lists it (the model may list it under several)
    const timed = new Set();
    const projects = (ans.projects || []).map((p) => {
      const its = [...new Set((p.sessions || []).map((k) => ref(k, 'S')))].map((k) => byKey.get(k)).filter(Boolean);
      for (const it of its) if (!catOf.has(it.key)) catOf.set(it.key, p.category);
      const files = new Map();
      for (const it of its) for (const f of it.digest.files) files.set(it.s.machine + '|' + f.path, { machine: it.s.machine, ...f });
      let minutes = 0, agentMinutes = 0;
      for (const it of its) {
        if (timed.has(it.key)) continue;
        timed.add(it.key);
        if (isAgent(it.mesh)) agentMinutes += it.digest.activeMin; else minutes += it.digest.activeMin;
      }
      const m = meshByKey.get(ref(p.mesh, 'M'));
      return { name: p.name, category: p.category, summary: p.summary, done: p.done, decisions: p.decisions, unfinished: p.unfinished,
        sessions: its.map((it) => it.key), minutes, agentMinutes, files: [...files.values()], ...(m ? { mesh: m.id } : {}) };
    });
    // the day's own loose ends (starring one makes it an important item: todos.js)
    const openOut = (ans.open || []).map((o) => ({ text: o.text, project: o.project, status: 'open', since: date }));
    // important items the model found done in these conversations
    const byRef = new Map(important.map((t) => [t.ref, t]));
    const todosDone = [];
    for (const x of ans.todos || []) {
      const t = byRef.get(ref(x.ref, 'T'));
      if (t && x.done === true && !todosDone.some((y) => y.id === t.id)) todosDone.push({ id: t.id, text: t.text, project: t.project, evidence: x.evidence || '' });
    }
    // each conversation's own short note (the model's, matched by its S number)
    const notes = new Map();
    for (const n of ans.notes || []) {
      const k = ref(n.session, 'S');
      if (!byKey.has(k) || notes.has(k)) continue;
      notes.set(k, { did: n.did || '', open: n.open || [], status: ['done', 'ongoing', 'paused'].includes(n.status) ? n.status : '', ideas: n.ideas || [] });
    }
    const sessions = items.map((it) => {
      const d = it.digest;
      return { note: notes.get(it.key) || null, key: it.key, machine: d.machine, id: d.id, title: d.title || d.project || '', project: d.project, cwd: d.cwd,
        minutes: d.activeMin, first: d.first, last: d.last, category: catOf.get(it.key) || it.hint.cat || '',
        files: d.files, cmds: d.cmds, resume: resumeCmd ? resumeCmd(d.cwd, d.id) : '',
        ...(it.mesh ? { mesh: { projectId: it.mesh.projectId, role: it.mesh.role, alias: it.mesh.alias } } : {}) };
    });
    // the collaboration projects as counted from the server's records (the posts themselves stay on the board)
    const meshOut = meshProjects.map((m) => ({ id: m.id, name: m.name, status: m.status, postCount: m.postCount,
      nodes: m.nodes.map((n) => ({ alias: n.alias, role: n.role, machine: n.machine, tool: n.tool, model: n.model, reviewStatus: n.reviewStatus, archived: n.archived })),
      tasks: m.tasks, events: m.events, decisions: m.decisions,
      sessions: sessions.filter((s) => s.mesh && s.mesh.projectId === m.id).map((s) => s.key) }));
    const userSessions = sessions.filter((s) => !isAgent(s.mesh)), agentSessions = sessions.filter((s) => isAgent(s.mesh));
    return {
      date, draft: !!draft, brief: !!brief, from, to, generatedAt: Date.now(),
      headline: ans.headline || '', projects, open: openOut, todosDone,
      plans: (ans.plans || []).map((p) => ({ title: p.title, project: p.project, session: ref(p.session, 'S') })),
      keywords: ans.keywords || [], sessions,
      ...(meshOut.length ? { mesh: meshOut } : {}),
      artifacts: arts.map((a) => ({ ...a, note: ((ans.artifacts || []).find((x) => ref(x.ref, 'A') === a.ref) || {}).note || '' })),
      // minutes: the user's own conversations; agentMinutes: AmeMesh nodes working (in parallel, so not added in)
      stats: { minutes: userSessions.reduce((n, s) => n + s.minutes, 0), agentMinutes: agentSessions.reduce((n, s) => n + s.minutes, 0),
        sessions: sessions.length, agentSessions: agentSessions.length,
        machines: new Set(sessions.map((s) => s.machine)).size, files: sessions.reduce((n, s) => n + s.files.length, 0), artifacts: arts.length },
    };
  }

  return { generate, collect, ask };
}

module.exports = { createGenerator };
