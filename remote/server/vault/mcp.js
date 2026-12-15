// Windose Memory MCP (windose-memory): L0/L1/L2 memory retrieval, proposal, and falsification flagging.
'use strict';
const crypto = require('crypto');
const { stripProvenance } = require('../../agent/memory-provenance');

const INSTRUCTIONS = [
  'Windose 统一记忆 MCP（windose-memory）。',
  '记忆仅作历史快照与避坑索引，当前源码、实时命令输出与实测数据永远高于记忆。',
  '若实测与记忆冲突，以实测为准并调用 memory_flag 标黄该条目；踩坑、被用户纠正或得出实证结论时，可调 memory_propose 提交待审候选。',
].join('\n');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const MUTATING = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'memory_brief',
    description: '获取全局与指定项目的 L1 近期态势简报（tier=brief 且已启用），含更新时间与疑似过时提醒。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '可选：项目 ID；传入时同时返回全局与该项目的简报' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'memory_search',
    description: '混合检索记忆（语义向量 + SQLite 关键词匹配）。对 suspect=1 的条目自动降权（score*0.4）并附带过时警告。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或自然语言问题' },
        scope: { type: 'string', enum: ['global', 'machine', 'project'], description: '可选：按作用域过滤' },
        project: { type: 'string', description: '可选：按项目 ID 过滤' },
        tier: { type: 'string', enum: ['rule', 'brief', 'wiki'], description: '可选：按记忆层级过滤' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限（默认 10）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'memory_get',
    description: '按记忆 ID 读取单条完整记忆正文与元数据（含 memory_brief / memory_search 中省略的开头来源说明）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 UUID' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'memory_list',
    description: '列出轻量记忆目录（id/scope/owner/name/tier/suspect/updated/size），不含正文。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'machine', 'project'], description: '可选：按作用域过滤' },
        project: { type: 'string', description: '可选：按项目 ID 过滤' },
        tier: { type: 'string', enum: ['rule', 'brief', 'wiki'], description: '可选：按层级过滤' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'memory_propose',
    description: '提交待审记忆候选到采集区（memory_observed，provider=agent-propose），绝不直接改写正式 memory 表。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'machine', 'project'], description: '目标作用域' },
        owner: { type: 'string', description: 'project 时填项目 ID，machine 时填机器名，global 可留空' },
        title: { type: 'string', description: '候选记忆标题' },
        body: { type: 'string', description: '候选记忆正文' },
        tier: { type: 'string', enum: ['rule', 'brief', 'wiki'], description: '建议层级（默认 rule）' },
        reason: { type: 'string', description: '可选：提议原因或实证依据' },
      },
      required: ['scope', 'title', 'body'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'memory_flag',
    description: '当实测结果与某条记忆冲突时，将其标黄为疑似过时/有误（suspect=1）并记录原因与建议修正。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 UUID' },
        reason: { type: 'string', description: '与实测冲突的原因说明' },
        suggestedFix: { type: 'string', description: '可选：建议的新内容或修正方向' },
      },
      required: ['id', 'reason'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
];

function createTools({ vault, memory, getEmbed = () => null }) {
  const filterRow = (m, { scope, project, tier } = {}) => {
    if (!m || !m.enabled) return false;
    if (scope && m.scope !== scope) return false;
    if (project && m.owner !== project) return false;
    if (tier && (m.tier || 'rule') !== tier) return false;
    return true;
  };

  function resolveProjectOwner(rawProject, caller = {}) {
    const projects = typeof memory.projects === 'function' ? memory.projects() : [];
    const normP = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const q = String(rawProject || '').trim();
    if (q) {
      const ql = q.toLowerCase();
      const exact = projects.find((p) => String(p.id || '').toLowerCase() === ql || String(p.mesh || '').toLowerCase() === ql || String(p.name || '').toLowerCase() === ql);
      if (exact) return exact.id;
      const partial = projects.find((p) => String(p.id || '').toLowerCase().includes(ql) || String(p.name || '').toLowerCase().includes(ql));
      if (partial) return partial.id;
      return q;
    }
    const callerPid = String((caller && caller.projectId) || '').trim().toLowerCase();
    if (callerPid) {
      const byMesh = projects.find((p) => String(p.mesh || '').toLowerCase() === callerPid || String(p.id || '').toLowerCase() === callerPid);
      if (byMesh) return byMesh.id;
    }
    const callerCwd = normP(caller && caller.cwd);
    const callerMachine = String((caller && caller.machine) || '').trim();
    if (callerCwd) {
      let best = null;
      for (const p of projects) {
        const dirs = [
          ...(p.path ? [{ machine: p.machine, path: p.path }] : []),
          ...(Array.isArray(p.paths) ? p.paths : []),
          ...(Array.isArray(p.dirs) ? p.dirs : []),
        ];
        for (const d of dirs) {
          if (callerMachine && d.machine && d.machine !== callerMachine) continue;
          const dp = normP(typeof d === 'string' ? d : d && d.path);
          if (!dp) continue;
          if (callerCwd === dp || callerCwd.startsWith(dp + '/')) {
            if (!best || dp.length > best.len) best = { id: p.id, len: dp.length };
          }
        }
      }
      if (best) return best.id;
    }
    return '';
  }

  async function memoryBrief(args = {}, caller = {}) {
    const resolvedProject = resolveProjectOwner(args.project, caller);
    const allBriefs = memory.list().filter((m) => m.enabled && (m.tier || 'rule') === 'brief');
    const items = allBriefs
      .filter((m) => m.scope === 'global' || (resolvedProject && m.scope === 'project' && m.owner === resolvedProject))
      .map((m) => ({
        id: m.id,
        scope: m.scope,
        owner: m.owner,
        name: m.name,
        body: stripProvenance(m.body),
        updated: m.updated,
        suspect: !!m.suspect,
        ...(m.suspect ? { warning: '⚠️ 疑似过时/有误：' + (m.suspect_reason || '待核实') } : {}),
      }));
    const availableProjects = !resolvedProject
      ? allBriefs.filter((m) => m.scope === 'project' && m.owner).map((m) => ({ project: m.owner, name: m.name, updated: m.updated }))
      : undefined;
    return {
      project: resolvedProject || null,
      count: items.length,
      items,
      ...(availableProjects && availableProjects.length ? { availableProjects } : {}),
    };
  }

  async function memorySearch(args = {}) {
    const query = String(args.query || '').trim();
    if (!query) throw Error('query 不能为空');
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
    const filter = {
      scope: args.scope || undefined,
      project: typeof args.project === 'string' && args.project.trim() ? args.project.trim() : undefined,
      tier: args.tier || undefined,
    };
    const allEnabled = memory.list().filter((m) => filterRow(m, filter));
    const byId = new Map(allEnabled.map((m) => [m.id, m]));
    const scores = new Map();
    let semantic = false;

    const embed = typeof getEmbed === 'function' ? getEmbed() : null;
    if (embed && embed.search && typeof embed.search.queryMemories === 'function') {
      try {
        const r = await embed.search.queryMemories(query, { topK: Math.max(limit * 2, 20), kinds: ['memory'] });
        if (r && r.ok && Array.isArray(r.items)) {
          semantic = true;
          for (const hit of r.items) {
            if (!byId.has(hit.key)) continue;
            const prev = scores.get(hit.key) || 0;
            scores.set(hit.key, Math.max(prev, Number(hit.score) || 0));
          }
        }
      } catch {}
    }

    // SQLite LIKE keyword matching
    const escaped = query.replace(/[%_\\]/g, '\\$&');
    const like = `%${escaped}%`;
    const kwRows = vault.db.prepare("SELECT id, name, body FROM memory WHERE enabled=1 AND (name LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')").all(like, like);
    const qLower = query.toLowerCase();
    for (const r of kwRows) {
      if (!byId.has(r.id)) continue;
      const inName = String(r.name || '').toLowerCase().includes(qLower);
      const kwScore = inName ? 0.85 : 0.65;
      const prev = scores.get(r.id) || 0;
      scores.set(r.id, Math.max(prev, kwScore));
    }

    const items = [];
    for (const [id, rawScore] of scores.entries()) {
      const m = byId.get(id);
      if (!m) continue;
      const isSuspect = m.suspect === 1;
      const score = Number((isSuspect ? rawScore * 0.4 : rawScore).toFixed(4));
      items.push({
        id: m.id,
        scope: m.scope,
        owner: m.owner,
        name: m.name,
        tier: m.tier || 'rule',
        body: stripProvenance(m.body),
        score,
        suspect: m.suspect || 0,
        ...(isSuspect ? { warning: '⚠️ 疑似过时/有误：' + (m.suspect_reason || '') } : {}),
        updated: m.updated,
      });
    }
    items.sort((a, b) => b.score - a.score || b.updated - a.updated);
    return { query, semantic, count: Math.min(items.length, limit), items: items.slice(0, limit) };
  }

  function memoryGet(args = {}) {
    const id = String(args.id || '').trim();
    if (!id) throw Error('id 不能为空');
    const m = vault.db.prepare('SELECT * FROM memory WHERE id=?').get(id);
    if (!m) throw Error('找不到该记忆：' + id);
    return {
      ...m,
      tier: m.tier || 'rule',
      ...(m.suspect === 1 ? { warning: '⚠️ 疑似过时/有误：' + (m.suspect_reason || '') } : {}),
    };
  }

  function memoryList(args = {}) {
    const filter = {
      scope: args.scope || undefined,
      project: typeof args.project === 'string' && args.project.trim() ? args.project.trim() : undefined,
      tier: args.tier || undefined,
    };
    const items = memory.list()
      .filter((m) => filterRow(m, filter))
      .map((m) => ({
        id: m.id,
        scope: m.scope,
        owner: m.owner,
        name: m.name,
        tier: m.tier || 'rule',
        suspect: m.suspect || 0,
        updated: m.updated,
        size: Buffer.byteLength(m.body || '', 'utf8'),
      }));
    return { count: items.length, items };
  }

  function memoryPropose(args = {}) {
    const scope = String(args.scope || '').trim();
    if (!['global', 'machine', 'project'].includes(scope)) throw Error('scope 必须是 global / machine / project');
    const owner = scope === 'global' ? '' : String(args.owner || '').trim();
    if (scope !== 'global' && !owner) throw Error('非 global 作用域必须提供 owner');
    const title = String(args.title || '').trim();
    const body = String(args.body || '');
    if (!title || !body.trim()) throw Error('title 与 body 不能为空');
    const tier = args.tier || 'rule';
    if (!['rule', 'brief', 'wiki'].includes(tier)) throw Error('tier 必须是 rule / brief / wiki');
    const reason = String(args.reason || '').trim();
    const obsBody = [
      `# ${title}`,
      `> 建议层级：${tier}${reason ? ` | 提议依据：${reason}` : ''}`,
      '',
      body,
    ].join('\n');
    const slug = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item';
    const hash = crypto.createHash('sha256').update(obsBody).digest('hex').slice(0, 12);
    const obsPath = `propose/${slug}/${hash}`;
    memory.observe('mcp', {
      items: [{ path: obsPath, scope, owner, provider: 'agent-propose', body: obsBody }],
    });
    return { ok: true, machine: 'mcp', path: obsPath, provider: 'agent-propose', scope, owner, tier };
  }

  function memoryFlag(args = {}) {
    const id = String(args.id || '').trim();
    const reason = String(args.reason || '').trim();
    if (!id || !reason) throw Error('id 与 reason 不能为空');
    const suggestedFix = typeof args.suggestedFix === 'string' ? args.suggestedFix.trim() : '';
    const item = memory.flag(id, { reason, suggestedFix, by: 'mcp' });
    return { ok: true, item };
  }

  async function call(name, args = {}, caller = {}) {
    if (name === 'memory_brief') return memoryBrief(args, caller);
    if (name === 'memory_search') return memorySearch(args);
    if (name === 'memory_get') return memoryGet(args);
    if (name === 'memory_list') return memoryList(args);
    if (name === 'memory_propose') return memoryPropose(args);
    if (name === 'memory_flag') return memoryFlag(args);
    throw Error('未知的 windose-memory 工具：' + name);
  }

  return { tools: TOOLS, call };
}

module.exports = { INSTRUCTIONS, TOOLS, createTools };
