// L3 Auto-Mode Independent Judge (zero-Harness, pure-API).
// When an L3 project's Master + all Workers become idle, sends the plan/tasks + Master's final output
// + recent board context to a lightweight LLM API (1st Google AI Studio, 2nd Magpie, 3rd rule fallback)
// to decide strictly among: CONTINUE | DONE | ESCALATE.
// Built-in anti-loop hard caps: maxAutoJudge (default 5) + blocked/stagnation detection.
'use strict';
const { createGoogleAiKey, runGoogleAi } = require('./ai/google-ai-api');
const { pickFastGoogleModel, pickFastMagpieModel } = require('./mesh-sugon-advisor');
const { parsePureModelSpec, readPureSlot, callPureSpec } = require('./ai/pure-api');

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['CONTINUE', 'DONE', 'ESCALATE'],
      description: 'CONTINUE=还有明确计划步骤且无阻塞/无主观分叉需自动续推；DONE=计划目标均已验证完成可收官；ESCALATE=遇到反复失败/原地打转/需人类拍板或缺失外部信息',
    },
    reason: { type: 'string', description: '1-2句精炼中文裁决依据' },
    followupPrompt: { type: 'string', description: '仅当 verdict=CONTINUE 时给出直接发给 Master 的精准推进/追问指令；否则留空字符串' },
  },
  required: ['verdict', 'reason', 'followupPrompt'],
};

function partitionTasksByHumanBlock(tasks = [], decisions = []) {
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  const openDecisions = (Array.isArray(decisions) ? decisions : []).filter((d) => d && d.status === 'open');
  const decisionTaskIds = new Set();
  for (const dec of openDecisions) {
    for (const tid of Array.isArray(dec.taskIds) ? dec.taskIds : []) {
      if (tid) decisionTaskIds.add(String(tid));
    }
  }

  const humanBlockedIds = new Set();
  const hardBlockedIds = new Set();
  for (const t of list) {
    if (t.status === 'done') continue;
    const isHumanBlock = (t.status === 'blocked' && (t.blockReason === 'human_decision' || Boolean(t.waitingDecisionId)))
      || decisionTaskIds.has(String(t.id));
    if (isHumanBlock) humanBlockedIds.add(String(t.id));
    else if (t.status === 'blocked') hardBlockedIds.add(String(t.id));
  }

  // Transitive closure of tasks depending on any blocked task (human or hard)
  const blockedDownstreamIds = new Set();
  const hardDownstreamIds = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of list) {
      if (t.status === 'done') continue;
      const tid = String(t.id);
      const deps = Array.isArray(t.blockedBy) ? t.blockedBy.map(String) : [];
      if (!hardDownstreamIds.has(tid) && deps.some((d) => hardBlockedIds.has(d) || hardDownstreamIds.has(d))) {
        hardDownstreamIds.add(tid);
        blockedDownstreamIds.add(tid);
        changed = true;
      } else if (!blockedDownstreamIds.has(tid) && deps.some((d) => humanBlockedIds.has(d) || blockedDownstreamIds.has(d))) {
        blockedDownstreamIds.add(tid);
        changed = true;
      }
    }
  }

  const done = list.filter((t) => t.status === 'done');
  const hardBlocked = list.filter((t) => hardBlockedIds.has(String(t.id)));
  const humanBlocked = list.filter((t) => humanBlockedIds.has(String(t.id)));
  const runnableOpen = list.filter((t) => {
    if (t.status === 'done' || t.status === 'blocked') return false;
    const tid = String(t.id);
    return !humanBlockedIds.has(tid) && !hardBlockedIds.has(tid) && !blockedDownstreamIds.has(tid);
  });
  const waitingDownstream = list.filter((t) => {
    if (t.status === 'done' || t.status === 'blocked') return false;
    const tid = String(t.id);
    return !humanBlockedIds.has(tid) && blockedDownstreamIds.has(tid);
  });

  return {
    done,
    hardBlocked,
    humanBlocked,
    runnableOpen,
    waitingDownstream,
    openDecisions,
    humanBlockedIds,
    blockedDownstreamIds,
  };
}

function ruleBasedJudge({ project = {}, autoJudgeCount = 0, maxAutoJudge = 5 } = {}) {
  const tasks = Array.isArray(project.tasks) ? project.tasks : [];
  const decisions = Array.isArray(project.decisions) ? project.decisions : [];
  const {
    done,
    hardBlocked,
    humanBlocked,
    runnableOpen,
    waitingDownstream,
    openDecisions,
  } = partitionTasksByHumanBlock(tasks, decisions);

  if (autoJudgeCount >= maxAutoJudge) {
    return {
      verdict: 'ESCALATE',
      reason: `已达到 L3 自动续推上限（${maxAutoJudge} 轮），为防止死循环强制交由用户复盘。`,
      followupPrompt: '',
    };
  }
  if (hardBlocked.length > 0) {
    return {
      verdict: 'ESCALATE',
      reason: `存在 ${hardBlocked.length} 个技术阻塞任务（${hardBlocked.map((t) => t.title).slice(0, 2).join('、')}），需人工介入。`,
      followupPrompt: '',
    };
  }
  if (runnableOpen.length > 0) {
    const nextTitles = runnableOpen.slice(0, 4).map((t) => `${t.id}:${t.title}`).join('；');
    if (humanBlocked.length > 0 || openDecisions.length > 0) {
      const waitCount = Math.max(humanBlocked.length, openDecisions.length);
      const waitNames = (openDecisions.length ? openDecisions.map((d) => `${d.id}:${d.title || d.question}`) : humanBlocked.map((t) => `${t.id}:${t.title}`))
        .slice(0, 2)
        .join('、');
      return {
        verdict: 'CONTINUE',
        reason: `虽有 ${waitCount} 项挂起等待人工决策（${waitNames}），但仍有 ${runnableOpen.length} 项无依赖独立任务可先行推进。`,
        followupPrompt: `[L3 自动裁判旁路续推 ${autoJudgeCount + 1}/${maxAutoJudge}] 当前有 ${waitCount} 项决策正在等待用户拍板（${waitNames}），请保持它们及下游任务挂起，先并行推进以下不依赖人工决策的任务：${nextTitles}。`,
      };
    }
    return {
      verdict: 'CONTINUE',
      reason: `仍有 ${runnableOpen.length} 项未完成任务且无阻塞项，可继续推进。`,
      followupPrompt: `[L3 自动裁判续推 ${autoJudgeCount + 1}/${maxAutoJudge}] 当前仍有未完成计划任务（${nextTitles}），且无阻塞项。请核对最新进度并继续推进下一步，若确实遇到需要用户拍板的分叉请用 mesh_decision(action="ask") 挂起对应任务并继续推进其他无依赖任务。`,
    };
  }
  if (humanBlocked.length > 0 || openDecisions.length > 0) {
    const waitCount = openDecisions.length || humanBlocked.length;
    const waitNames = (openDecisions.length ? openDecisions.map((d) => d.title || d.question) : humanBlocked.map((t) => t.title))
      .slice(0, 2)
      .join('、');
    const downNote = waitingDownstream.length ? `（另有 ${waitingDownstream.length} 项下游任务依赖该决策）` : '';
    return {
      verdict: 'ESCALATE',
      reason: `所有无需人工决策的独立支路已推进完毕，剩余任务在等待 ${waitCount} 项待我决策项（${waitNames}）拍板${downNote}。`,
      followupPrompt: '',
    };
  }
  if (tasks.length > 0 && done.length === tasks.length) {
    return {
      verdict: 'DONE',
      reason: `全部 ${done.length} 项计划任务均已标记完成。`,
      followupPrompt: '',
    };
  }
  return {
    verdict: 'ESCALATE',
    reason: '任务表为空且无法从规则判断是否完成，转交用户确认。',
    followupPrompt: '',
  };
}

function buildJudgePrompt({ project = {}, masterLastOutput = '', boardEntries = [], autoJudgeCount = 0, maxAutoJudge = 5 } = {}) {
  const tasks = Array.isArray(project.tasks) ? project.tasks : [];
  const decisions = Array.isArray(project.decisions) ? project.decisions : [];
  const part = partitionTasksByHumanBlock(tasks, decisions);
  const taskLines = tasks.length
    ? tasks.slice(0, 30).map((t) => {
      const tid = String(t.id);
      const tags = [];
      if (part.humanBlockedIds.has(tid)) tags.push(`等待人类决策${t.waitingDecisionId ? ':' + t.waitingDecisionId : ''}`);
      else if (part.blockedDownstreamIds.has(tid)) tags.push('下游受决策/阻塞影响');
      else if (t.status !== 'done' && t.status !== 'blocked') tags.push('可独立推进');
      const tagStr = tags.length ? ` (${tags.join(', ')})` : '';
      return `- [${t.status}] ${t.id} ${t.title}${tagStr}${t.desc ? ` — ${String(t.desc).slice(0, 120)}` : ''}`;
    }).join('\n')
    : '(无结构化任务表)';
  const decisionLines = part.openDecisions.length
    ? part.openDecisions.slice(0, 10).map((d) => `- [${d.id}] ${d.title || '(未命名决策)'} | 绑定任务: ${(d.taskIds || []).join(',') || '无'} | 问题: ${String(d.question || '').slice(0, 140)}`).join('\n')
    : '';
  const boardLines = (Array.isArray(boardEntries) ? boardEntries : [])
    .slice(-15)
    .map((e) => `#${e.seq} [${e.kind || 'post'}] ${e.agent || '成员'}: ${String(e.text || '').replace(/\s+/g, ' ').slice(0, 240)}`)
    .join('\n') || '(无黑板记录)';

  return [
    '你是多 Agent 协作系统的 L3 Auto-Mode 独立裁判。当前项目的 Master 与全部 Worker 均已停下（idle/done）。',
    '请严格阅读【项目计划与任务表】、【待人类拍板决策】、【黑板近期进展】和【Master 最后一轮输出】，输出 JSON 裁决（CONTINUE / DONE / ESCALATE）：',
    '判据：',
    '1. 选 CONTINUE：存在明确下一步且标为「可独立推进」的未完成任务（即使旁边有其他任务挂起等待人类决策，只要还存在不依赖这些决策的独立支路，也应选 CONTINUE 让 Master 先把无依赖支路做完，切勿因局部等待人工拍板而把整个项目停死）；此时在 followupPrompt 中写一句精炼直接的推进指令发给 Master。',
    '2. 选 DONE：计划中的全部核心目标和验证均已完成、无待人类拍板项且给出证据，可以收官汇报用户。',
    '3. 选 ESCALATE：发现 Master 在原地打转/重复同类报错、测试未通过、存在技术故障阻塞项、缺少外部信息/凭据/权限，或所有剩余未完成任务都直接/间接依赖未决人类决策、已无可独立推进的旁路任务。宁可谨慎 ESCALATE，绝不盲目放任死循环。',
    '',
    `【项目名称】${project.name || project.id || '未命名项目'}`,
    project.goal ? `【项目总目标】${String(project.goal).slice(0, 600)}` : null,
    `【自动续推轮次】已完成 ${autoJudgeCount} 轮 / 上限 ${maxAutoJudge} 轮`,
    `【任务表 (${tasks.length} 项；可独立推进 ${part.runnableOpen.length} / 等决策 ${part.humanBlocked.length} / 技术阻塞 ${part.hardBlocked.length})】\n${taskLines}`,
    decisionLines ? `【待人类拍板决策 (${part.openDecisions.length} 项)】\n${decisionLines}` : null,
    `【黑板近期进展】\n${boardLines}`,
    `【Master 最后输出】\n${String(masterLastOutput || '(无输出)').slice(-3000)}`,
  ].filter(Boolean).join('\n');
}

async function judgeL3Stall({
  project = {},
  masterLastOutput = '',
  boardEntries = [],
  autoJudgeCount = 0,
  maxAutoJudge = 5,
  dataDir = '',
  egress = null,
  googleAiKey = null,
  runGoogleAiFn = runGoogleAi,
  magpie = null,
  preferredModel = '',
  timeoutMs = 25000,
} = {}) {
  const cap = Math.max(1, Math.min(20, Math.trunc(Number(maxAutoJudge) || 5)));
  const count = Math.max(0, Math.trunc(Number(autoJudgeCount) || 0));

  // Hard anti-loop cap BEFORE calling any LLM
  if (count >= cap) {
    return {
      verdict: 'ESCALATE',
      reason: `已达到 L3 自动续推硬上限（${cap}/${cap} 轮），自动停机交由用户复盘。`,
      followupPrompt: '',
      viaLlm: false,
      provider: 'hard-cap',
      model: '',
    };
  }

  const fallback = ruleBasedJudge({ project, autoJudgeCount: count, maxAutoJudge: cap });
  let result = fallback;
  let viaLlm = false;
  let provider = '';
  let model = '';

  const slot = preferredModel ? parsePureModelSpec(preferredModel) : readPureSlot(dataDir, 'l3Judge');
  if (slot.provider === 'rule-only') {
    return {
      ...fallback,
      viaLlm: false,
      provider: 'rule-only',
      model: '',
    };
  }

  const normalizeVerdict = (raw) => {
    const v = String(raw && raw.verdict || '').trim().toUpperCase();
    if (!['CONTINUE', 'DONE', 'ESCALATE'].includes(v)) return null;
    const reason = String(raw.reason || '').trim().slice(0, 300) || fallback.reason;
    const followupPrompt = v === 'CONTINUE'
      ? (String(raw.followupPrompt || '').trim().slice(0, 600) || fallback.followupPrompt || '请继续按计划推进下一阶段。')
      : '';
    return { verdict: v, reason, followupPrompt };
  };

  const prompt = buildJudgePrompt({ project, masterLastOutput, boardEntries, autoJudgeCount: count, maxAutoJudge: cap });

  // 0. User-configured explicit pure-API model override (AI 与额度 › 模型路由与能力池)
  if (slot.provider !== 'auto') {
    try {
      const explicitRes = await callPureSpec({
        spec: slot,
        dataDir,
        prompt,
        schema: JUDGE_SCHEMA,
        egress,
        magpie,
        googleAiKey,
        runGoogleAiFn,
        timeoutMs,
      });
      const norm = normalizeVerdict(explicitRes && explicitRes.data);
      if (norm) {
        result = norm;
        viaLlm = true;
        provider = explicitRes.provider;
        model = explicitRes.model;
      }
    } catch {
      model = '';
    }
  }

  // 1. Prefer Google AI Studio (zero Magpie quota cost)
  let gKey = '';
  let gModels = [];
  if (!viaLlm) {
    if (googleAiKey && typeof googleAiKey.get === 'function') {
      gKey = googleAiKey.get() || '';
      gModels = typeof googleAiKey.models === 'function' ? googleAiKey.models() : [];
    } else if (dataDir) {
      try {
        const store = createGoogleAiKey({ dataDir });
        gKey = store.get() || '';
        gModels = store.models();
      } catch {}
    }
  }

  if (!viaLlm && gKey && typeof runGoogleAiFn === 'function') {
    try {
      model = pickFastGoogleModel(gModels);
      const llmRes = await runGoogleAiFn({
        key: gKey,
        model,
        effort: /gemini-2\.5/i.test(model) ? 'low' : '',
        prompt,
        schema: JUDGE_SCHEMA,
        egress,
        timeoutMs,
      });
      const norm = normalizeVerdict(llmRes);
      if (norm) {
        result = norm;
        viaLlm = true;
        provider = 'Google AI Studio';
      }
    } catch {
      model = '';
    }
  }

  // 2. Fallback to Magpie API
  if (!viaLlm && magpie && typeof magpie.run === 'function' && typeof magpie.status === 'function') {
    try {
      const st = magpie.status();
      if (st && st.enabled) {
        model = pickFastMagpieModel(st);
        if (model) {
          const llmRes = await magpie.run({
            model,
            prompt,
            schema: JUDGE_SCHEMA,
            timeoutMs,
          });
          const norm = normalizeVerdict(llmRes);
          if (norm) {
            result = norm;
            viaLlm = true;
            provider = 'Magpie API';
          }
        }
      }
    } catch {}
  }

  return {
    ...result,
    viaLlm,
    provider: viaLlm ? provider : 'rule',
    model,
  };
}

module.exports = {
  partitionTasksByHumanBlock,
  ruleBasedJudge,
  judgeL3Stall,
};
