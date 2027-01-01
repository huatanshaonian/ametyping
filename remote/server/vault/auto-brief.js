// Auto-Brief & Nightly Mining / Mesh Retrospective (L1 brief + L2 observed candidates).
'use strict';
const crypto = require('crypto');

const sha12 = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 12);

const BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    brief: { type: 'string' },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['global', 'machine', 'project'] },
          owner: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['scope', 'title', 'body'],
        additionalProperties: false,
      },
    },
  },
  required: ['brief', 'candidates'],
  additionalProperties: false,
};

function formatDailyReportFallback(report, date) {
  const d = date || (report && report.date) || new Date().toISOString().slice(0, 10);
  if (typeof report === 'string') {
    return `## ${d} 近期态势简报\n\n${report.trim()}`;
  }
  const lines = [`## ${d} 近期态势简报`];
  if (report && report.headline) lines.push('', `**核心摘要**：${report.headline}`);
  if (report && report.summary) lines.push('', String(report.summary).trim());
  if (report && Array.isArray(report.projects) && report.projects.length) {
    lines.push('', '### 活跃项目进展');
    for (const p of report.projects.slice(0, 12)) {
      const name = p.name || p.id || '未命名项目';
      const detail = p.summary || p.headline || p.detail || '';
      lines.push(`- **${name}**${detail ? '：' + String(detail).trim() : ''}`);
    }
  }
  if (report && Array.isArray(report.todosDone) && report.todosDone.length) {
    lines.push('', '### 已完成事项');
    for (const t of report.todosDone.slice(0, 10)) {
      lines.push(`- ${typeof t === 'string' ? t : (t.title || t.text || JSON.stringify(t))}`);
    }
  }
  return lines.join('\n');
}

function extractDailyCorrectionsFallback(report) {
  if (!report || typeof report !== 'object') return [];
  const raw = [
    ...(Array.isArray(report.corrections) ? report.corrections : []),
    ...(Array.isArray(report.findings) ? report.findings : []),
  ];
  return raw.map((c) => {
    if (typeof c === 'string') return { scope: 'global', owner: '', title: '夜间挖矿实证结论', body: c };
    return {
      scope: ['global', 'machine', 'project'].includes(c.scope) ? c.scope : 'global',
      owner: typeof c.owner === 'string' ? c.owner : '',
      title: String(c.title || '夜间挖矿实证结论'),
      body: String(c.body || c.text || '').trim(),
    };
  }).filter((c) => c.body);
}

function mergeRollingBrief(existingBody, todayBody, date) {
  const prev = String(existingBody || '').trim();
  const next = String(todayBody || '').trim();
  if (!prev) return next;
  if (!next) return prev;
  // Remove previous section with the same date header if re-running on the same day
  const dateHeader = `## ${date} `;
  const sections = prev.split(/\n(?=## \d{4}-\d{2}-\d{2}\s)/).filter((s) => !s.trim().startsWith(dateHeader));
  return [next, ...sections].join('\n\n---\n\n');
}

function resolveVaultProjectId(memory, project) {
  const parentId = (project && typeof project === 'object' && project.parentId) ? String(project.parentId) : '';
  const meshId = typeof project === 'string' ? project : (project && project.id) || '';
  if (!memory || typeof memory.projects !== 'function') return { scope: 'global', owner: '' };
  const rows = memory.projects();
  if (parentId) {
    const byParent = rows.find((r) => r.mesh === parentId || r.id === parentId);
    if (byParent) return { scope: 'project', owner: byParent.id };
  }
  if (meshId) {
    const byMesh = rows.find((r) => r.mesh === meshId || r.id === meshId);
    if (byMesh) return { scope: 'project', owner: byMesh.id };
  }
  const workspaces = (project && Array.isArray(project.workspaces)) ? project.workspaces : [];
  if (workspaces.length) {
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    for (const w of workspaces) {
      const wp = norm(w && w.path);
      if (!wp) continue;
      const byDir = rows.find((r) => r.path && norm(r.path) === wp && (!w.machine || !r.machine || r.machine === w.machine));
      if (byDir) return { scope: 'project', owner: byDir.id };
    }
  }
  return { scope: 'global', owner: '' };
}

function compactDailyReportForBrief(report) {
  if (typeof report === 'string') return report.slice(0, 14000);
  if (!report || typeof report !== 'object') return '';
  const out = {};
  if (report.date) out.date = report.date;
  if (report.headline) out.headline = String(report.headline).slice(0, 500);
  if (report.summary) out.summary = String(report.summary).slice(0, 2000);
  if (Array.isArray(report.projects)) {
    out.projects = report.projects.slice(0, 20).map((p) => {
      const item = { name: p.name || p.id || '' };
      if (p.category) item.category = p.category;
      if (p.headline) item.headline = String(p.headline).slice(0, 300);
      if (p.summary) item.summary = String(p.summary).slice(0, 1200);
      if (Array.isArray(p.done) && p.done.length) item.done = p.done.slice(0, 20);
      if (Array.isArray(p.decisions) && p.decisions.length) item.decisions = p.decisions.slice(0, 15);
      if (Array.isArray(p.open) && p.open.length) item.open = p.open.slice(0, 15);
      if (Array.isArray(p.commits) && p.commits.length) item.commits = p.commits.slice(0, 10);
      return item;
    });
  }
  if (Array.isArray(report.todosDone) && report.todosDone.length) out.todosDone = report.todosDone.slice(0, 20);
  if (Array.isArray(report.open) && report.open.length) out.open = report.open.slice(0, 20);
  if (Array.isArray(report.decisions) && report.decisions.length) out.decisions = report.decisions.slice(0, 15);
  if (Array.isArray(report.corrections) && report.corrections.length) out.corrections = report.corrections.slice(0, 15);
  if (Array.isArray(report.findings) && report.findings.length) out.findings = report.findings.slice(0, 15);
  const raw = JSON.stringify(out);
  return raw.length > 16000 ? raw.slice(0, 16000) : raw;
}

function collectL0AuthorityContext(memory, maxChars = 6000, projectOwner = '') {
  if (!memory || typeof memory.list !== 'function') return '';
  const rules = memory.list().filter((m) => {
    if (!m || !m.enabled || (m.tier || 'rule') !== 'rule') return false;
    if (!projectOwner) return true;
    return m.scope === 'global' || (m.scope === 'project' && m.owner === projectOwner);
  });
  if (!rules.length) return '';
  const lines = [];
  let used = 0;
  for (const r of rules) {
    const tag = r.scope === 'global' ? '全局' : `${r.scope}:${r.owner || ''}`;
    const snippet = String(r.body || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    const line = `- [${tag}] ${r.name}：${snippet}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

function normPathCmp(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function matchVaultProject(reportProj, vaultProjects = []) {
  if (!reportProj || !Array.isArray(vaultProjects) || !vaultProjects.length) return null;
  const rawName = String(reportProj.name || '').trim();
  const rawId = String(reportProj.id || '').trim();
  const lowName = rawName.toLowerCase();
  const lowId = rawId.toLowerCase();

  // 1) Exact id / mesh / name match
  for (const vp of vaultProjects) {
    const vid = String(vp.id || '').toLowerCase();
    const vname = String(vp.name || '').toLowerCase();
    const vmesh = String(vp.mesh || '').toLowerCase();
    if ((lowId && (lowId === vid || lowId === vmesh)) || (lowName && (lowName === vid || lowName === vname || lowName === vmesh))) {
      return vp;
    }
  }
  // 2) Directory prefix match via reportProj.cwd / path / dirs
  const candDirs = [reportProj.cwd, reportProj.path, ...(Array.isArray(reportProj.dirs) ? reportProj.dirs : [])]
    .map(normPathCmp).filter(Boolean);
  if (candDirs.length) {
    for (const vp of vaultProjects) {
      const vpDirs = [
        ...(vp.path ? [vp.path] : []),
        ...(Array.isArray(vp.paths) ? vp.paths.map((x) => (typeof x === 'string' ? x : x && x.path)) : []),
        ...(Array.isArray(vp.dirs) ? vp.dirs.map((x) => (typeof x === 'string' ? x : x && x.path)) : []),
      ].map(normPathCmp).filter(Boolean);
      for (const cd of candDirs) {
        if (vpDirs.some((vd) => cd === vd || cd.startsWith(vd + '/'))) return vp;
      }
    }
  }
  // 3) Token / containment match (e.g. "AmeTyping / Windose" -> ametyping, "CEM 电磁求解器" -> cem)
  if (lowName) {
    const tokens = lowName.split(/[\s/()（）：:·\-_,]+/).filter((t) => t.length >= 2);
    for (const vp of vaultProjects) {
      const vid = String(vp.id || '').toLowerCase();
      const vname = String(vp.name || '').toLowerCase();
      if ((vid.length >= 3 && (tokens.includes(vid) || lowName.includes(vid))) || (vname.length >= 3 && lowName.includes(vname))) {
        return vp;
      }
    }
  }
  return null;
}

function compactSingleProjectForBrief(p) {
  const item = { name: p.name || p.id || '' };
  if (p.category) item.category = p.category;
  if (p.headline) item.headline = String(p.headline).slice(0, 300);
  if (p.summary) item.summary = String(p.summary).slice(0, 1500);
  if (Array.isArray(p.done) && p.done.length) item.done = p.done.slice(0, 25);
  if (Array.isArray(p.decisions) && p.decisions.length) item.decisions = p.decisions.slice(0, 20);
  if (Array.isArray(p.open) && p.open.length) item.open = p.open.slice(0, 20);
  if (Array.isArray(p.commits) && p.commits.length) item.commits = p.commits.slice(0, 15);
  return JSON.stringify(item).slice(0, 8000);
}

async function mineAndRefreshBrief({ memory, report, date, ask = null }) {
  if (!memory) throw Error('mineAndRefreshBrief 需要 memory 实例');
  const d = date || (report && report.date) || new Date().toISOString().slice(0, 10);
  const allMem = typeof memory.list === 'function' ? memory.list() : [];
  const vaultProjects = typeof memory.projects === 'function' ? memory.projects() : [];
  const existingGlobalRow = allMem.find((m) => m.enabled && m.scope === 'global' && (m.tier || 'rule') === 'brief' && m.name === '近期态势简报') || null;
  const existingBody = existingGlobalRow ? String(existingGlobalRow.body || '').trim() : '';

  const projectBriefs = [];
  const candidates = [];
  const updatedProjectSummaries = [];
  const unmatchedProjects = [];

  // Step 1: Split report.projects into registered vault projects (per-project L1 briefs) vs unmatched/misc
  const reportProjects = report && typeof report === 'object' && Array.isArray(report.projects) ? report.projects : [];
  const groupedByVault = new Map(); // vaultId -> { vp, items: [] }
  for (const rp of reportProjects) {
    const vp = matchVaultProject(rp, vaultProjects);
    if (vp && vp.id) {
      if (!groupedByVault.has(vp.id)) groupedByVault.set(vp.id, { vp, items: [] });
      groupedByVault.get(vp.id).items.push(rp);
    } else {
      unmatchedProjects.push(rp);
    }
  }

  for (const [pid, { vp, items }] of groupedByVault.entries()) {
    const existingProjRow = allMem.find((m) => m.enabled && m.scope === 'project' && m.owner === pid && (m.tier || 'rule') === 'brief' && m.name === '项目态势简报') || null;
    const prevProjBody = existingProjRow ? String(existingProjRow.body || '').trim() : '';
    const l0Proj = collectL0AuthorityContext(memory, 4000, pid);
    const projDigest = items.map(compactSingleProjectForBrief).join('\n');
    let nextProjBody = '';

    if (typeof ask === 'function') {
      try {
        const prompt = [
          `请结合「当前生效 L0 权威规则」、「已有项目态势简报」与「${d} 当日项目进展」，滚动更新项目「${vp.name || pid} (${pid})」专属的 L1「项目态势简报」(brief)：`,
          '- 只写该项目自身的内容，不要混入其他项目；篇幅控制在 3.5 KB 以内；',
          '- 固定收拢为三块：① 最新进展与当前状态（按事实合并，不按日期叠流水账）；② 当前生效决定（新决定直接替代旧决定）；③ 真正未决项（已完结/已部署/已清理的必须彻底删除）；',
          '- 仅在当日进展出现明确「用户纠正」或「实测验证结论」时提取 L2 候选(candidates，scope="project", owner="' + pid + '")；候选正文须自包含完整事实与依据，严禁写“见项目态势简报 / 详见近期态势简报”（简报会滚动覆盖，永久 wiki 不得反向引用简报）。',
          '',
          l0Proj ? `【L0 权威规则基线（冲突时以 L0 为准）】\n${l0Proj}\n` : '',
          prevProjBody ? `【已有项目态势简报】\n${prevProjBody.slice(0, 4000)}\n` : '',
          `【${d} 该项目进展】\n${projDigest}`,
        ].join('\n');
        const res = await ask(prompt, BRIEF_SCHEMA, 'memory');
        if (res && typeof res.brief === 'string' && res.brief.trim()) {
          nextProjBody = res.brief.trim();
          if (Array.isArray(res.candidates)) candidates.push(...res.candidates);
        }
      } catch {}
    }
    if (!nextProjBody) {
      const fallback = `## ${d} ${vp.name || pid}\n` + items.map((p) => '- ' + (p.headline || p.summary || (Array.isArray(p.done) ? p.done.join('；') : '进展更新'))).join('\n');
      nextProjBody = mergeRollingBrief(prevProjBody, fallback, d);
    }
    const row = memory.upsertBrief({
      scope: 'project',
      owner: pid,
      name: '项目态势简报',
      body: nextProjBody,
      source: 'auto-brief:' + d,
    });
    projectBriefs.push(row);
    const firstLine = nextProjBody.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) || nextProjBody.slice(0, 120);
    updatedProjectSummaries.push(`- **${vp.name || pid}** (\`${pid}\`)：${firstLine.trim().slice(0, 160)}`);
  }

  // Step 2: Refresh concise Global L1 overview (cross-project 1-line index + unmatched/misc items)
  const l0Global = collectL0AuthorityContext(memory, 4000);
  let briefBody = '';
  if (typeof ask === 'function' && report) {
    try {
      const globalReportPayload = groupedByVault.size > 0
        ? compactDailyReportForBrief({
          ...(typeof report === 'object' ? report : { summary: report }),
          projects: unmatchedProjects,
        })
        : compactDailyReportForBrief(report);
      const prompt = [
        `请结合「当前生效 L0 权威规则基线」、「已有全局近期态势简报」、各已注册项目的最新状态以及「${d} 未归属杂项/日报」，更新一份精简的全局 L1「近期态势简报」(brief)：`,
        groupedByVault.size > 0
          ? '- 已注册项目的详细进展已拆入各自的项目级 L1 简报，全局简报中对每个活跃项目只保留 1 行索引摘要，重点记录跨项目全局事项与尚未注册项目的临时课题/杂项；篇幅控制在 2.5 KB 以内；'
          : '- 保留近 7~14 天仍在推进的活跃项目进度、未决问题与近期重要结论，篇幅控制在 6 KB 以内；',
        '- 严格自洽与去重：已完结/已部署/已清理条目必须从未决列表彻底删除；新决定或最新 L0 规则直接替代旧口径；',
        '- 仅在出现明确「用户纠正」或「实测验证结论」时提取 L2 候选记忆(candidates)；候选正文须自包含完整事实与依据，严禁写“见项目态势简报 / 详见近期态势简报”（简报会滚动覆盖，永久 wiki 不得反向引用简报）。',
        '',
        l0Global ? `【当前生效 L0 权威规则基线】\n${l0Global}\n` : '',
        updatedProjectSummaries.length ? `【今日已独立更新的项目级 L1 简报】\n${updatedProjectSummaries.join('\n')}\n` : '',
        existingBody ? `【已有全局近期态势简报】\n${existingBody.slice(0, 5000)}\n` : '',
        `【${d} 日报（未归属项目与全局摘要）】\n${globalReportPayload}`,
      ].join('\n');
      const res = await ask(prompt, BRIEF_SCHEMA, 'memory');
      if (res && typeof res.brief === 'string' && res.brief.trim()) {
        briefBody = res.brief.trim();
        if (Array.isArray(res.candidates)) candidates.push(...res.candidates);
      }
    } catch {}
  }

  if (!briefBody) {
    const todaySection = formatDailyReportFallback(report || {}, d);
    briefBody = mergeRollingBrief(existingBody, todaySection, d);
    candidates.push(...extractDailyCorrectionsFallback(report));
  }

  const briefRow = memory.upsertBrief({
    scope: 'global',
    owner: '',
    name: '近期态势简报',
    body: briefBody,
    source: 'auto-brief:' + d,
  });

  const observedItems = [];
  for (const c of candidates.slice(0, 20)) {
    if (!c || !c.body) continue;
    const scope = ['global', 'machine', 'project'].includes(c.scope) ? c.scope : 'global';
    const owner = scope === 'global' ? '' : String(c.owner || '').trim();
    if (scope !== 'global' && !owner) continue;
    const body = `# ${c.title || '夜间挖矿结论'}\n\n${String(c.body).trim()}`;
    observedItems.push({
      path: `nightly/${d}/${sha12(body)}`,
      scope,
      owner,
      provider: 'nightly-mine',
      body,
    });
  }
  if (observedItems.length) {
    memory.observe('nas', { items: observedItems });
  }
  const pruned = typeof memory.pruneStaleBriefs === 'function' ? memory.pruneStaleBriefs(14) : { pruned: 0 };
  return { brief: briefRow, projectBriefs, observedCount: observedItems.length, pruned: pruned.pruned };
}

const RETRO_RE = /\[done\]|验收|结论|避坑/i;

async function retroMeshProject({ memory, project, boardEntries = [], ask = null }) {
  if (!memory) throw Error('retroMeshProject 需要 memory 实例');
  const projectId = typeof project === 'string' ? project : (project && project.id);
  if (!projectId) throw Error('retroMeshProject 需要 project ID');
  const projectName = (project && project.name) || projectId;
  const entries = Array.isArray(boardEntries) ? boardEntries : [];
  const matched = entries.filter((e) => {
    const text = typeof e === 'string' ? e : (e && (e.body || e.text || e.content || ''));
    return RETRO_RE.test(String(text));
  });

  let briefBody = '';
  let candidates = [];

  const target = resolveVaultProjectId(memory, project);
  const briefScope = target.scope;
  const briefOwner = target.owner;
  // Always a separate retro brief: writing into '项目态势简报' would overwrite the nightly rolling project brief.
  const briefName = `协同项目复盘 · ${projectName}`;

  if (typeof ask === 'function' && matched.length) {
    try {
      const prompt = [
        `请对已结项的协同项目「${projectName} (${projectId})」进行复盘：`,
        '1. 生成精炼的项目 L1 态势简报(brief)；',
        `2. 提炼值得沉淀为长期规则/避坑的 L2 候选(candidates，scope 设为 ${briefScope}，owner 设为 ${briefOwner || '""'})，仅采信有实测输出/验收通过的结论；候选正文须自包含完整事实与依据，严禁写“见态势简报”。`,
        '',
        matched.map((e) => (typeof e === 'string' ? e : `#${e.seq || '?'} ${e.agent || e.author || ''}: ${e.body || e.text || ''}`)).join('\n---\n').slice(0, 16000),
      ].join('\n');
      const res = await ask(prompt, BRIEF_SCHEMA, 'memory');
      if (res && typeof res.brief === 'string' && res.brief.trim()) {
        briefBody = res.brief.trim();
        if (Array.isArray(res.candidates)) candidates = res.candidates;
      }
    } catch {}
  }

  if (!briefBody) {
    const lines = [`## 项目复盘简报：${projectName} (${projectId})`];
    if (matched.length) {
      lines.push('', '### 关键验收与结论摘录');
      for (const e of matched.slice(0, 20)) {
        const text = typeof e === 'string' ? e : (e.body || e.text || e.content || '');
        const tag = e && e.seq ? `#${e.seq} ` : '';
        lines.push(`- ${tag}${String(text).trim().replace(/\s+/g, ' ').slice(0, 300)}`);
      }
    } else {
      lines.push('', '（黑板暂无含 [done]/验收/结论/避坑 标记的条目）');
    }
    briefBody = lines.join('\n');
    candidates = matched.slice(0, 10).map((e, idx) => {
      const text = typeof e === 'string' ? e : (e.body || e.text || e.content || '');
      return {
        scope: briefScope,
        owner: briefOwner,
        title: `${projectName} 结项复盘 #${(e && e.seq) || idx + 1}`,
        body: String(text).trim(),
      };
    });
  }

  const briefRow = memory.upsertBrief({
    scope: briefScope,
    owner: briefOwner,
    name: briefName,
    body: briefBody,
    source: 'mesh-retro:' + projectId,
  });

  const observedItems = [];
  for (const c of candidates.slice(0, 20)) {
    if (!c || !c.body) continue;
    const body = `# ${c.title || projectName + ' 复盘'}\n\n${String(c.body).trim()}`;
    observedItems.push({
      path: `retro/${projectId}/${sha12(body)}`,
      scope: briefScope,
      owner: briefOwner,
      provider: 'mesh-retro',
      body,
    });
  }
  if (observedItems.length) {
    memory.observe('nas', { items: observedItems });
  }
  return { brief: briefRow, observedCount: observedItems.length };
}

module.exports = { mineAndRefreshBrief, retroMeshProject };
