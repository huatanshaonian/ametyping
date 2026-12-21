// AmeMesh collaboration projects for the daily report: what each project did in [from, to) from the server's own
// records -- blackboard posts, task changes, project events, decisions waiting for the user -- plus which stored
// sessions are its Master / workers. The report gets this instead of a Master writing a brief (which would cost the
// Master context and remember early progress less well than the board does). Numbers are counted here, not by the model.
'use strict';

const MAX_PROJECTS = 12;
const MAX_POSTS = 40;          // per project, the newest in the window
const POST_CHARS = 260;
const MAX_EVENTS = 30;
// project events worth a line in the report (routine nudges are left out)
const EVENT_KINDS = /^(HANDOFF|SPAWN_TIMEOUT|SPAWN_STALL|QUOTA_EXHAUSTED|POOL_EXHAUSTED|W5_RESTARTED|W5_EXIT|W5_TOOL_MISMATCH|W6_OFFLINE|W4_LOOP|PROJECT_PAUSED|PROJECT_RESUMED|L3_AUTO_CONTINUE|L3_AUTO_STOP)$/;

const oneLine = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const bareSid = (sid) => String(sid || '').replace(/^(?:agy|codex|opencode|kiro):/i, '').toLowerCase();
const inWin = (t, from, to) => Number(t) >= from && Number(t) < to;

// listProjects(): enriched mesh projects (nodes, tasks, decisions, events); readBoard(projectId): { entries }
function createMeshDigest({ listProjects, readBoard }) {
  // machine|sessionId (and machine|bare id) -> { projectId, projectName, role, alias, nodeId }
  function sessionIndex() {
    const idx = new Map();
    for (const p of listProjects() || []) {
      for (const n of p.nodes || []) {
        if (!n || !n.sessionId || !n.machine || n.role === 'mission_proxy') continue;
        const v = { projectId: p.id, projectName: p.name || p.id, role: n.role || 'worker', alias: n.alias || n.id, nodeId: n.id, tool: n.tool || '' };
        idx.set(`${n.machine}|${n.sessionId}`, v);
        idx.set(`${n.machine}|${bareSid(n.sessionId)}`, v);
      }
    }
    return idx;
  }

  function lookup(idx, machine, id) {
    return idx.get(`${machine}|${id}`) || idx.get(`${machine}|${bareSid(id)}`) || null;
  }

  // the projects that did something in the window
  function forWindow(from, to) {
    const out = [];
    for (const p of listProjects() || []) {
      if (!p || p.role === 'mission_proxy') continue;
      let posts = [];
      try { posts = ((readBoard(p.id) || {}).entries || []).filter((e) => inWin(e.ts, from, to)); } catch {}
      const tasks = (p.tasks || []).filter((t) => t && inWin(t.updatedAt, from, to));
      const events = (p.events || []).filter((e) => e && inWin(e.ts, from, to) && EVENT_KINDS.test(e.kind || ''));
      const decisions = (p.decisions || []).filter((d) => d && d.status === 'open');
      const activeNodes = (p.nodes || []).filter((n) => n && n.role !== 'mission_proxy' && (inWin(n.updatedAt, from, to) || inWin(n.launchAt, from, to)));
      if (!posts.length && !tasks.length && !events.length && !activeNodes.length) continue;
      const allTasks = (p.tasks || []).filter(Boolean);
      out.push({
        id: p.id,
        name: p.name || p.id,
        status: p.status || 'active',
        nodes: (p.nodes || []).filter((n) => n && n.role !== 'mission_proxy').map((n) => ({
          id: n.id, alias: n.alias || n.id, role: n.role || 'worker', machine: n.machine || '', tool: n.tool || '', model: n.model || '',
          reviewStatus: n.reviewStatus || '', archived: !!n.archived, sessionId: n.sessionId || '',
        })),
        tasks: { total: allTasks.length, done: allTasks.filter((t) => t.status === 'done').length,
          blocked: allTasks.filter((t) => t.status === 'blocked').length,
          changed: tasks.map((t) => ({ id: t.id, title: oneLine(t.title, 80), status: t.status })) },
        posts: posts.slice(-MAX_POSTS).map((e) => ({ seq: e.seq, ts: e.ts, agent: oneLine(e.agent, 40), kind: e.kind || 'post', done: !!e.done, text: oneLine(e.text, POST_CHARS) })),
        postCount: posts.length,
        events: events.slice(-MAX_EVENTS).map((e) => ({ ts: e.ts, kind: e.kind, summary: oneLine(e.summary, 160) })),
        decisions: decisions.slice(0, 10).map((d) => ({ id: d.id, title: oneLine(d.title || d.question, 120) })),
      });
    }
    out.sort((a, b) => b.postCount - a.postCount);
    return out.slice(0, MAX_PROJECTS);
  }

  return { sessionIndex, lookup, forWindow };
}

module.exports = { createMeshDigest, bareSid };
