// Windose Memory MCP (windose-memory): L0/L1/L2 memory retrieval, proposal, and falsification flagging.
'use strict';
const crypto = require('crypto');
const { stripProvenance } = require('../../agent/memory-provenance');
const { createMemoryPrefetch } = require('./prefetch');

const INSTRUCTIONS = [
  'Windose 统一记忆 MCP（windose-memory）。',
  '记忆仅作历史快照与避坑索引，当前源码、实时命令输出与实测数据永远高于记忆。',
  '若实测与记忆冲突，以实测为准并调用 memory_flag 标黄该条目（reason 写实测值与出处，suggestedFix 给完整新正文）；踩坑、被用户纠正或得出实证结论时，可调 memory_propose 提交待审候选。',
  '补充已有条目时 memory_propose 传 updates=<该条 ID>，不要另起一条；memory_search 只有 relevance=weak 的结果时，按库里没有相关记录处理。',
].join('\n');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const MUTATING = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'memory_brief',
    description: '获取 L1 近期态势简报（tier=brief 且已启用），含更新时间与疑似过时提醒。传 project 时返回该项目简报与全局「近期态势简报」，其他协同项目复盘只在 otherBriefs 里列标题（需要时用 memory_get 读）。',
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
    description: '混合检索记忆（语义向量 + SQLite 关键词匹配）。每条结果标 relevance=strong/weak；没有 strong 结果时返回 note，表示库里大概率没有相关记录。语义近似重复的条目折叠进首条的 similar 列表。对 suspect=1 的条目降权（score*0.4）并附带过时警告。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或自然语言问题' },
        summary: { type: 'boolean', description: '可选：true 时只返回正文摘要（约 240 字），先粗看再用 memory_get 取全文，节省上下文' },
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
    description: '按记忆 ID（支持完整 UUID 或 L2 索引中的 8 位短 ID 前缀）读取单条完整记忆正文与元数据（含 memory_brief / memory_search 中省略的开头来源说明）。正文里以「标题」或 [8位ID] 形式引用的其他记忆解析在 refs 里。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 UUID 或 ≥6 位短 ID 前缀' },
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
    description: '提交待审记忆候选到采集区（memory_observed，provider=agent-propose），绝不直接改写正式 memory 表。高频、无明确触发词也会盲踩的通用红线标 kind="preference"/"correction"（人工审批进 L0 rule）；实测结论、排障踩坑、环境事实，以及有明确任务触发词的低频专项规范（如专利审校、组会 PPT、LaTeX、动图、写 Skill 等，由 UserPromptSubmit 钩子在 30ms 内按话题自动预取注入）放 L2 wiki（传 tier="wiki" 或 kind="procedure"/"pitfall"/"fact"）。重要文体区分：提议 L0 rule 时，title 不加日期/“用户意见”后缀，body 只写 1~4 条干脆的祈使规则，禁止写“- 背景：…”、案例故事或用户原话（出处填在 evidence/reason）；提议放入 L2 wiki 的专项规范或动作型避坑卡时，在 body 首行加“触发场景：<用户开口会提到的任务或对象词>”以对齐钩子向量检索。补充已有条目时传 updates=<已有记忆 ID>。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'machine', 'project'], description: '目标作用域' },
        owner: { type: 'string', description: 'project 时填项目 ID，machine 时填机器名，global 可留空' },
        kind: { type: 'string', enum: ['preference', 'correction', 'fact', 'pitfall', 'procedure', 'reference'], description: '记忆类型：高频无条件红线用 preference/correction（默认 rule，需人工审批）；有明确触发词的专项规程用 procedure，实测/排坑/配置用 fact/pitfall/reference（均默认进 L2 wiki 由钩子自动预取）' },
        title: { type: 'string', description: '候选记忆标题（rule 标题须简明直接，不带日期或“用户意见/实测”后缀）' },
        body: { type: 'string', description: '候选记忆正文（rule 只写干脆的行为规范/禁令，不写背景故事、案例经过与原话引述；wiki 写完整实测数据、日期、路径与细则，专项规程/动作避坑卡首行建议写“触发场景：…”；永久记忆严禁写“现状见…态势简报”，需长期保留的事实须直接写入 wiki）' },
        evidence: { type: 'string', description: '可选：出处与实测依据（文件:行号、提交号、命令输出或触发本次规则的用户原话/背景，供审阅参考，不占 L0 正文）' },
        tier: { type: 'string', enum: ['rule', 'brief', 'wiki'], description: '可选：建议层级（省略时按 kind 自动推导：preference/correction -> rule，其余 -> wiki）' },
        reason: { type: 'string', description: '可选：提议原因或补充背景（供审阅参考）' },
        updates: { type: 'string', description: '可选：本候选是对哪条已有记忆的补充或修正（UUID 或 ≥6 位短 ID）；整理时合并进该条' },
      },
      required: ['scope', 'title', 'body'],
      additionalProperties: false,
    },
    annotations: MUTATING,
  },
  {
    name: 'memory_flag',
    description: '当实测结果与某条记忆冲突时，将其标黄为疑似过时/有误（suspect=1）并记录原因与建议修正。标黄后系统会据 suggestedFix（或按原因起草）生成修订提案进入审阅队列，所以 reason 要写清实测值与出处，suggestedFix 尽量给出完整的新正文。',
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

// Search relevance: below STRONG_SCORE a hit is only loosely related (measured 2026-12-28: real hits scored 0.73–0.82,
// the best hit for a topic with no record scored 0.60). Pairs above COLLAPSE_SCORE are treated as the same fact.
const STRONG_SCORE = 0.65;
const COLLAPSE_SCORE = 0.85;
const SIMILAR_PROPOSE_SCORE = 0.8;
const RETRO_PREFIX = '协同项目复盘 · ';
const excerpt = (s, n = 240) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

function createTools({ vault, memory, getEmbed = () => null, now = () => Date.now(), onFlag = () => {} }) {
  const proposeBuckets = new Map(); // "scope:owner" -> number[] timestamps within last 1h
  const PROPOSE_LIMIT_PER_HOUR = 15;
  const normBody = (s) => String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const prefetchEngine = createMemoryPrefetch({ memory, getEmbed });

  function resolveMemoryRow(rawId) {
    const id = String(rawId || '').trim();
    if (!id) throw Error('id 不能为空');
    const exact = vault.db.prepare('SELECT * FROM memory WHERE id=?').get(id);
    if (exact) return exact;
    if (/^[0-9a-f-]{6,36}$/i.test(id)) {
      const matches = vault.db.prepare('SELECT * FROM memory WHERE id LIKE ? ORDER BY enabled DESC, updated DESC LIMIT 5').all(id.toLowerCase() + '%');
      const enabledMatches = matches.filter((m) => m.enabled === 1);
      if (enabledMatches.length === 1) return enabledMatches[0];
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw Error(`短 ID 前缀「${id}」匹配到多条记忆，请传入更长 ID`);
    }
    throw Error('找不到该记忆：' + id);
  }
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
    const isRetro = (m) => String(m.name || '').startsWith(RETRO_PREFIX);
    // With a project: that project's briefs first, then global non-retro briefs. Retros of other mesh projects
    // are listed by title only so they do not crowd out the project's own state.
    const keep = (m) => {
      if (resolvedProject) return (m.scope === 'project' && m.owner === resolvedProject) || (m.scope === 'global' && !isRetro(m));
      return m.scope === 'global';
    };
    const rank = (m) => (m.scope === 'project' ? (isRetro(m) ? 1 : 0) : 2);
    const otherBriefs = resolvedProject
      ? allBriefs.filter((m) => m.scope === 'global' && isRetro(m)).map((m) => ({ id: m.id, name: m.name, updated: m.updated }))
      : undefined;
    const items = allBriefs
      .filter(keep)
      .sort((a, b) => rank(a) - rank(b) || b.updated - a.updated)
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
      ...(otherBriefs && otherBriefs.length ? { otherBriefs } : {}),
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
      const body = stripProvenance(m.body);
      items.push({
        id: m.id,
        scope: m.scope,
        owner: m.owner,
        name: m.name,
        tier: m.tier || 'rule',
        body: args.summary === true ? excerpt(body) : body,
        score,
        relevance: score >= STRONG_SCORE ? 'strong' : 'weak',
        suspect: m.suspect || 0,
        // A flagged entry keeps its full reason so the newest measured value is still visible after down-weighting.
        ...(isSuspect ? { warning: '⚠️ 疑似过时/有误：' + (m.suspect_reason || '') } : {}),
        updated: m.updated,
      });
    }
    items.sort((a, b) => b.score - a.score || b.updated - a.updated);

    // Fold semantic near-duplicates into the best-ranked member so one fact does not fill the result list.
    let ranked = items.slice(0, Math.min(items.length, limit * 3));
    if (embed && typeof embed.similarMemoryPairs === 'function' && ranked.length > 1) {
      try {
        const pos = new Map(ranked.map((x, i) => [x.id, i]));
        const head = ranked.map((_, i) => i);
        const find = (i) => { while (head[i] !== i) i = head[i]; return i; };
        const pairs = embed.similarMemoryPairs(ranked.map((x) => ({ label: x.id, kind: 'memory', key: x.id })), { threshold: COLLAPSE_SCORE });
        for (const p of pairs) {
          const a = find(pos.get(p.left)), b = find(pos.get(p.right));
          if (a === b) continue;
          if (a < b) head[b] = a; else head[a] = b;
        }
        const out = [];
        ranked.forEach((x, i) => {
          const r = find(i);
          if (r === i) { out.push(x); return; }
          const lead = ranked[r];
          (lead.similar || (lead.similar = [])).push({ id: x.id, name: x.name, scope: x.scope, owner: x.owner, score: x.score });
        });
        ranked = out;
      } catch {}
    }
    const shown = ranked.slice(0, limit);
    const strongCount = shown.filter((x) => x.relevance === 'strong').length;
    return {
      query,
      semantic,
      count: shown.length,
      strongCount,
      ...(!strongCount ? { note: `没有强相关记忆（最高分 ${shown.length ? shown[0].score : 0} < ${STRONG_SCORE}）；以下只是沾边结果，可按“库里没有这条记录”处理。` } : {}),
      items: shown,
    };
  }

  // Resolve cross-references in a body: [8-hex] short IDs and 「title」 mentions that match another memory's name.
  function resolveRefs(m) {
    const enabled = memory.list().filter((x) => x.enabled && x.id !== m.id);
    const out = [], seen = new Set();
    const push = (text, x) => { if (x && !seen.has(x.id)) { seen.add(x.id); out.push({ text, id: x.id, shortId: x.id.slice(0, 8), name: x.name, suspect: x.suspect || 0 }); } };
    const body = String(m.body || '');
    for (const r of body.matchAll(/\[([0-9a-f]{8})\]/g)) push(r[0], enabled.find((x) => x.id.startsWith(r[1])));
    for (const r of body.matchAll(/「([^」\n]{4,120})」/g)) {
      const t = r[1].trim();
      const hit = enabled.find((x) => x.name === t) || enabled.find((x) => x.name.startsWith(t)) || enabled.find((x) => t.startsWith(x.name) && x.name.length >= 6);
      push(r[0], hit);
    }
    return out;
  }

  function memoryGet(args = {}) {
    const m = resolveMemoryRow(args.id);
    const refs = resolveRefs(m);
    return {
      ...m,
      tier: m.tier || 'rule',
      ...(m.suspect === 1 ? { warning: '⚠️ 疑似过时/有误：' + (m.suspect_reason || '') } : {}),
      ...(refs.length ? { refs } : {}),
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

  async function similarExisting(text) {
    const embed = typeof getEmbed === 'function' ? getEmbed() : null;
    if (!embed || !embed.search || typeof embed.search.queryMemories !== 'function') return [];
    try {
      const r = await embed.search.queryMemories(text.slice(0, 4000), { topK: 5, kinds: ['memory'] });
      if (!r || !r.ok || !Array.isArray(r.items)) return [];
      const byId = new Map(memory.list().filter((m) => m.enabled && (m.tier || 'rule') !== 'brief').map((m) => [m.id, m]));
      return r.items.filter((h) => byId.has(h.key) && Number(h.score) >= SIMILAR_PROPOSE_SCORE).slice(0, 3).map((h) => {
        const m = byId.get(h.key);
        return { id: m.id, shortId: m.id.slice(0, 8), name: m.name, scope: m.scope, owner: m.owner, tier: m.tier || 'rule', score: Number(Number(h.score).toFixed(4)) };
      });
    } catch { return []; }
  }

  async function memoryPropose(args = {}) {
    const scope = String(args.scope || '').trim();
    if (!['global', 'machine', 'project'].includes(scope)) throw Error('scope 必须是 global / machine / project');
    const owner = scope === 'global' ? '' : String(args.owner || '').trim();
    if (scope !== 'global' && !owner) throw Error('非 global 作用域必须提供 owner');
    const title = String(args.title || '').trim();
    const body = String(args.body || '');
    if (!title || !body.trim()) throw Error('title 与 body 不能为空');
    const VALID_KINDS = ['preference', 'correction', 'fact', 'pitfall', 'procedure', 'reference'];
    const kind = args.kind !== undefined ? String(args.kind || '').trim() : '';
    if (kind && !VALID_KINDS.includes(kind)) throw Error('kind 必须是 ' + VALID_KINDS.join(' / '));
    const defaultTier = (kind === 'preference' || kind === 'correction') ? 'rule' : 'wiki';
    const tier = args.tier || defaultTier;
    if (!['rule', 'brief', 'wiki'].includes(tier)) throw Error('tier 必须是 rule / brief / wiki');
    if (tier !== 'brief') {
      const cleanCheck = body.replace(/^来源[：:][^\n]+/gm, '');
      if (/(?:现状|进展|后续|详情|详见|参见|最新状态|当前状态)[^。\n]{0,24}态势简报|(?:详见|参见|见)\s*(?:[A-Za-z0-9_-]+\s*)?(?:项目|近期|全局)?态势简报/.test(cleanCheck)) {
        throw Error('永久记忆（rule/wiki）不得前向引用滚动覆盖的态势简报；请将需长期保留的事实或定案直接写入 wiki 正文');
      }
    }

    // Deduplicate against existing enabled memories so identical text does not pollute pending queue
    const cleanTarget = normBody(body);
    const dup = memory.list().find((m) => m.enabled && normBody(stripProvenance(m.body)) === cleanTarget);
    if (dup) {
      return { ok: true, duplicate: true, existingId: dup.id, scope: dup.scope, owner: dup.owner, tier: dup.tier || 'rule' };
    }

    let updatesRow = null;
    if (typeof args.updates === 'string' && args.updates.trim()) {
      updatesRow = resolveMemoryRow(args.updates);
      if (!updatesRow.enabled) throw Error('updates 指向的记忆已停用：' + updatesRow.name);
    }
    const similar = updatesRow ? [] : await similarExisting(`${title}\n${body}`);

    // Per-scope hourly rate limit
    const cur = now();
    const bucketKey = `${scope}:${owner}`;
    const recent = (proposeBuckets.get(bucketKey) || []).filter((t) => cur - t < 3600e3);
    if (recent.length >= PROPOSE_LIMIT_PER_HOUR) {
      throw Error(`同一作用域 1 小时内提交记忆候选已达上限（${PROPOSE_LIMIT_PER_HOUR} 条），请合并后再提`);
    }
    recent.push(cur);
    proposeBuckets.set(bucketKey, recent);

    const reason = String(args.reason || '').trim();
    const evidence = String(args.evidence || '').trim();
    const metaParts = [`建议层级：${tier}`];
    if (kind) metaParts.push(`类型：${kind}`);
    if (evidence) metaParts.push(`实测依据：${evidence}`);
    if (reason) metaParts.push(`提议说明：${reason}`);
    // review.js reads these two markers to put the target memory into the same review snapshot.
    if (updatesRow) metaParts.push(`建议更新：${updatesRow.id}`);
    if (similar.length) metaParts.push('相似已有记忆：' + similar.map((s) => `[${s.shortId}] ${s.name} (${s.score})`).join('；'));
    const obsBody = [
      `# ${title}`,
      `> ${metaParts.join(' | ')}`,
      '',
      body,
    ].join('\n');
    const slug = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item';
    const hash = crypto.createHash('sha256').update(obsBody).digest('hex').slice(0, 12);
    const obsPath = `propose/${slug}/${hash}`;
    memory.observe('mcp', {
      items: [{ path: obsPath, scope, owner, provider: 'agent-propose', body: obsBody }],
    });
    return {
      ok: true, machine: 'mcp', path: obsPath, provider: 'agent-propose', scope, owner, tier, ...(kind ? { kind } : {}),
      ...(updatesRow ? { updates: updatesRow.id } : {}),
      ...(similar.length ? {
        similarExisting: similar,
        hint: '已有语义相近的记忆。若讲的是同一件事，请用 updates=<其 ID> 重新提交补充内容，整理时会合并进原条目；本次候选仍已入待审区。',
      } : {}),
    };
  }

  function memoryFlag(args = {}) {
    const resolved = resolveMemoryRow(args.id);
    const reason = String(args.reason || '').trim();
    if (!reason) throw Error('id 与 reason 不能为空');
    const suggestedFix = typeof args.suggestedFix === 'string' ? args.suggestedFix.trim() : '';
    const item = memory.flag(resolved.id, { reason, suggestedFix, by: 'mcp' });
    try { onFlag(item.id); } catch {}
    return { ok: true, item, queuedFix: true };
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

  return { tools: TOOLS, call, prefetch: (args, caller) => prefetchEngine.prefetch(args, caller) };
}

module.exports = { INSTRUCTIONS, TOOLS, createTools };
