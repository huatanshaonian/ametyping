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
  const meshId = typeof project === 'string' ? project : (project && project.id) || '';
  if (!memory || typeof memory.projects !== 'function') return { scope: 'global', owner: '' };
  const rows = memory.projects();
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

function collectL0AuthorityContext(memory, maxChars = 6000) {
  if (!memory || typeof memory.list !== 'function') return '';
  const rules = memory.list().filter((m) => m && m.enabled && (m.tier || 'rule') === 'rule');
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

async function mineAndRefreshBrief({ memory, report, date, ask = null }) {
  if (!memory) throw Error('mineAndRefreshBrief 需要 memory 实例');
  const d = date || (report && report.date) || new Date().toISOString().slice(0, 10);
  const existingRow = typeof memory.list === 'function'
    ? memory.list().find((m) => m.enabled && m.scope === 'global' && (m.tier || 'rule') === 'brief' && m.name === '近期态势简报')
    : null;
  const existingBody = existingRow ? String(existingRow.body || '').trim() : '';
  const l0Context = collectL0AuthorityContext(memory, 6000);
  let briefBody = '';
  let candidates = [];

  if (typeof ask === 'function' && report) {
    try {
      const compactReport = compactDailyReportForBrief(report);
      const prompt = [
        `请结合「当前生效 L0 权威规则基线」、「已有近期态势简报」与「${d} 新日报」，滚动更新一份精炼且口径一致的全局 L1「近期态势简报」(brief)：`,
        '- 保留近 7~14 天仍在推进的活跃项目进度、未决问题与近期重要结论，不要因为昨天事情少就洗白前几天仍在推进的工作；',
        '- 严格自洽与去重：凡在新日报、已有进度或 L0 规则中已完结/已部署/已清理的条目，必须从「未决」列表中彻底删除；同一主题的新决定或最新 L0 规则直接替代旧口径，禁止新旧口径并列堆叠导致前后矛盾；',
        '- 按项目合并为“最新状态 + 关键决定 + 真正未决项”，控制在 8 KB 以内；',
        '- 仅在日报中出现明确的「用户纠正」或「跑通实测的验证结论」时提取 L2 候选记忆(candidates)，绝不把模型未验证的猜测写进候选。',
        '',
        l0Context ? `【当前生效 L0 权威规则基线（若旧简报/旧决定与此冲突，一律以 L0 为准）】\n${l0Context}\n` : '',
        existingBody ? `【已有近期态势简报】\n${existingBody.slice(0, 8000)}\n` : '',
        `【${d} 日报（已剔除冗长文件清单与噪声会话）】\n${compactReport}`,
      ].join('\n');
      const res = await ask(prompt, BRIEF_SCHEMA, 'memory');
      if (res && typeof res.brief === 'string' && res.brief.trim()) {
        briefBody = res.brief.trim();
        if (Array.isArray(res.candidates)) candidates = res.candidates;
      }
    } catch {}
  }

  if (!briefBody) {
    const todaySection = formatDailyReportFallback(report || {}, d);
    briefBody = mergeRollingBrief(existingBody, todaySection, d);
    candidates = extractDailyCorrectionsFallback(report);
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
  return { brief: briefRow, observedCount: observedItems.length, pruned: pruned.pruned };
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
  const briefName = briefScope === 'project' ? '项目态势简报' : `协同项目复盘 · ${projectName}`;

  if (typeof ask === 'function' && matched.length) {
    try {
      const prompt = [
        `请对已结项的协同项目「${projectName} (${projectId})」进行复盘：`,
        '1. 生成精炼的项目 L1 态势简报(brief)；',
        `2. 提炼值得沉淀为长期规则/避坑的 L2 候选(candidates，scope 设为 ${briefScope}，owner 设为 ${briefOwner || '""'})，仅采信有实测输出/验收通过的结论。`,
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
