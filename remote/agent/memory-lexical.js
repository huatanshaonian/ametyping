'use strict';
// Shared zero-dependency lexical tokenizer, bilingual domain synonym expander,
// sub-gram deduplicator, and BM25-saturated offline scorer for Windose Memory prefetching
// (used by both NAS remote/server/vault/prefetch.js and client offline fallback in hook-common.js).

const STOP_ASCII = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'http', 'https',
  'true', 'false', 'null', 'json', 'file', 'path', 'code', 'test', 'js', 'mjs',
  'cjs', 'ts', 'py', 'md', 'txt', 'sh', 'bat', 'ps1', 'exe', 'com', 'org',
  'timeout', 'default', 'param', 'params', 'func', 'function', 'return', 'const',
]);

const STOP_CJK = new Set([
  '帮我', '帮忙', '一下', '看看', '这份', '那个', '这个', '现在', '刚才', '怎么',
  '行不', '行不行', '有没有', '报错', '问题', '可以', '什么', '哪些', '修改', '出来',
  '准备', '直接', '最近', '服务器', '默认值', '默认', '认值', '函数', '参数', '代码',
  '文件', '目录', '运行', '配置', '使用', '处理', '结果', '数据', '检查', '确认',
  '任务', '项目', '机器', '本机', '用户', '记录', '说明', '方式', '方法', '情况',
  '入口', '部署', '服务', '务器', '前50', '怎么传',
]);
const STOP_CJK_SUBSTR = ['服务器', '默认值'];

// High-signal bilingual & colloquial domain synonym equivalence groups.
// Matching any phrase in a group emits its canonical synthetic anchor `#syn_<id>`,
// bridging cross-script / colloquial gaps (e.g. "幻灯片" <-> "PPT", "权利要求" <-> "专利") even offline.
const SYNONYM_GROUPS = [
  { id: 'ppt', phrases: ['ppt', 'pptx', 'powerpoint', '幻灯片', '演示文稿', '每周工作ppt'] },
  { id: 'patent', phrases: ['专利', '权利要求', '交底书', '审查意见通知书', '一通审查', '对比文件1'] },
  { id: 'latex', phrases: ['latex', 'xelatex', 'pdflatex', 'bibtex', 'main.tex', 'pdftoppm'] },
  { id: 'skill_author', phrases: ['skill.md', '写skill', '写一个skill', '编写skill', '修改skill'] },
  { id: 'ui_visual', phrases: ['视觉效果', '视觉改动', '渲染截图', '无头浏览器', 'capturescreenshot', 'css样式', '调一下css', '前端样式', '页面布局', '筛选按钮', '弹窗样式'] },
  { id: 'anim_gif', phrases: ['动图', 'replay_animations', '逐代出图', '演化过程录'] },
  { id: 'sugon_hpc', phrases: ['曙光', 'sugon', 'scnet', '雄衡', 'xh5', 'xhhctdnormal', 'hfacnormal'] },
  { id: 'nas_smb', phrases: ['群晖', 'synology', 'hpc_storage', 'smb共享'] },
  { id: 'pure_refactor', phrases: ['纯重构', '多重集对比', '拆成几个子模块', '拆成子模块', '大文件拆'] },
  { id: 'sovits_tts', phrases: ['gpt-sovits', 'sovits', '语音合成', '梵梵语音'] },
  { id: 'mcp_unified', phrases: ['install-mesh-mcp', 'mcp-hub', 'mcp工具', '新增mcp', '新写了一个mcp'] },
];

function normalizeForSyn(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, '');
}

function extractTerms(text) {
  const raw = String(text || '').toLowerCase();
  const out = new Set();

  // 1) ASCII compound & punctuation-split sub-tokens (so "SKILL.md" emits both "skill.md" and "skill")
  for (const compound of raw.match(/[a-z0-9_./-]{2,}/g) || []) {
    if (compound.length >= 3 && !STOP_ASCII.has(compound) && !/^\d+$/.test(compound)) {
      out.add(compound);
    }
    for (const sub of compound.split(/[./_-]+/)) {
      if (sub.length >= 3 && !STOP_ASCII.has(sub) && !/^\d+$/.test(sub)) {
        out.add(sub);
      }
    }
  }

  // 2) CJK 2..4-grams excluding conversational & generic tech filler words
  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    const maxL = Math.min(4, run.length);
    for (let len = 2; len <= maxL; len++) {
      for (let i = 0; i + len <= run.length; i++) {
        const g = run.slice(i, i + len);
        if (!STOP_CJK.has(g) && !STOP_CJK_SUBSTR.some((sub) => g.includes(sub))) out.add(g);
      }
    }
  }

  // 3) Canonical domain synonym anchors
  const compact = normalizeForSyn(raw);
  for (const grp of SYNONYM_GROUPS) {
    for (const p of grp.phrases) {
      if (/^[a-z0-9._-]+$/.test(p)) {
        const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, 'i').test(raw)) {
          out.add('#syn_' + grp.id);
          break;
        }
      } else if (compact.includes(p)) {
        out.add('#syn_' + grp.id);
        break;
      }
    }
  }

  return out;
}

// Eliminate sub-grams already covered by a longer matched term (e.g. keep "专利审校", drop "专利"/"审校")
// so a single 3- or 4-char word never triple-counts its IDF weight.
function maximalMatchedTerms(terms) {
  const syn = [];
  const plain = [];
  for (const t of terms) {
    if (t.startsWith('#syn_')) syn.push(t);
    else plain.push(t);
  }
  plain.sort((a, b) => b.length - a.length);
  const kept = [];
  for (const t of plain) {
    if (!kept.some((k) => k.includes(t))) kept.push(t);
  }
  return [...syn, ...kept];
}

function buildLexicalIndex(items, getCleanBody) {
  const df = new Map();
  const docs = items.map((m) => {
    const cleanBody = getCleanBody(m);
    const trigMatch = /^触发场景[：:]\s*([^\n]+)/m.exec(cleanBody);
    const headerText = String(m.name || '') + (trigMatch ? ' ' + trigMatch[1] : '');
    const titleTerms = extractTerms(headerText);
    const allTerms = extractTerms(headerText + ' ' + cleanBody);
    for (const t of allTerms) df.set(t, (df.get(t) || 0) + 1);
    return {
      m,
      shortId: String(m.id || '').slice(0, 8),
      cleanBody,
      bytes: Buffer.byteLength(cleanBody, 'utf8'),
      titleTerms,
      allTerms,
    };
  });
  const N = Math.max(1, docs.length);
  const maxDf = Math.max(8, Math.floor(N * 0.14));
  const idfOf = (t) => {
    const c = df.get(t) || 0;
    if (!c) return 0;
    if (!t.startsWith('#syn_') && N >= 25 && c > maxDf) return 0;
    return Math.log(1 + Math.max(N, 80) / c);
  };
  return { docs, N, idfOf };
}

// Compute BM25-saturated lexical salience score in [0, 1), invariant to long conversational sentences.
function scoreDocLexical(qTerms, doc, idfOf) {
  const tHits = [];
  const bHits = [];
  for (const t of qTerms) {
    if (doc.titleTerms.has(t)) tHits.push(t);
    else if (doc.allTerms.has(t)) bHits.push(t);
  }
  const tMax = maximalMatchedTerms(tHits);
  const bMax = maximalMatchedTerms(bHits);
  let titleIdf = 0, bodyIdf = 0, synHits = 0;
  for (const t of tMax) {
    const w = idfOf(t);
    titleIdf += t.startsWith('#syn_') ? w * 1.25 : w;
    if (t.startsWith('#syn_')) synHits++;
  }
  for (const t of bMax) {
    const w = idfOf(t);
    bodyIdf += t.startsWith('#syn_') ? w * 1.15 : w;
    if (t.startsWith('#syn_')) synHits++;
  }
  const raw = titleIdf * 1.35 + bodyIdf * 0.42;
  const lexNorm = raw > 0 ? raw / (raw + 5.5) : 0;
  return {
    lexNorm,
    raw,
    titleIdf,
    titleMatchCount: tMax.length,
    bodyMatchCount: bMax.length,
    synHits,
  };
}

function passesOfflineLexicalGate(entry, top1Score, bgMean, bgStd, poolSize) {
  // Require either at least 1 title/trigger/synonym match or >=2 distinct rare body terms
  const hasAnchor = entry.titleMatchCount >= 1 || entry.synHits >= 1 || entry.bodyMatchCount >= 2;
  if (!hasAnchor) return false;
  if (entry.finalScore < 0.53) return false;
  if (entry.finalScore < top1Score - 0.14) return false;
  if (poolSize >= 25) {
    const z = (entry.finalScore - bgMean) / Math.max(0.035, bgStd);
    return z >= 2.5;
  }
  return true;
}

const MESH_ENVELOPE_RE = /^\s*\[(?:AmeMesh[ \]]|系统通知\s*·)/;
const MESH_INITIAL_SPAWN_RE = /^\s*\[AmeMesh (?:协同任务契约|轻量协同会话 \(Cowork\)|人机讨论会话背景|标准化交接接力)\s*\|/;

function unwrapPromptXml(raw) {
  let s = String(raw || '');
  const ur = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (ur) s = ur[1];
  return s
    .replace(/<(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>/gi, ' ')
    .trim();
}

// Classify & distill AmeMesh terminal envelopes:
// - Ongoing runtime AmeMesh auto-injections (board notices, auto-forwards, watchdog, timers, compute/transfer events,
//   runtime mesh_send commands/reports/cowork replies, resume envelopes) -> skipped (`skip: true, reason: 'mesh-envelope'`).
// - Initial node spawn contracts (`[AmeMesh 协同任务契约 | ...]`, Cowork, Discuss, Handoff) -> allowed once at launch,
//   distilling only the actual task goal, boundaries, doneWhen & instructions while stripping AmeMesh protocol boilerplate.
function preprocessAmeMeshPrompt(raw) {
  const unwrapped = unwrapPromptXml(raw);
  if (!MESH_ENVELOPE_RE.test(unwrapped)) {
    return { skip: false, isMeshSpawn: false, text: unwrapped.replace(/\s+/g, ' ').trim() };
  }
  if (!MESH_INITIAL_SPAWN_RE.test(unwrapped)) {
    return { skip: true, reason: 'mesh-envelope', isMeshSpawn: false, text: '' };
  }

  const lines = unwrapped.split(/\r?\n/);
  const parts = [];
  let inDoneWhen = false;
  let inExecBody = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (inExecBody) {
      if (/^-\s*\[必做第一步\]|^-\s*最近黑板记录[：:]|^-\s*交接必读黑板楼层/.test(line)) {
        inExecBody = false;
        continue;
      }
      parts.push(line);
      continue;
    }
    if (/^具体执行指令[：:]\s*$/.test(line.trim())) {
      inExecBody = true;
      inDoneWhen = false;
      continue;
    }
    if (inDoneWhen) {
      if (/^\s+\d+[.)、]\s*/.test(line)) {
        parts.push(line.replace(/^\s+\d+[.)、]\s*/, ''));
        continue;
      }
      inDoneWhen = false;
    }
    const goalM = /^-\s*(?:讨论主题|协作目标|本阶段目标|继承目标|主控交接补充指令|已过户到你名下的未完成任务)(?:（[^）]*）)?[：:]\s*(.*)$/.exec(line);
    if (goalM) {
      if (goalM[1].trim()) parts.push(goalM[1].trim());
      continue;
    }
    if (/^\s+-\s*\[[^\]]+\]/.test(line)) {
      parts.push(line.replace(/^\s+-\s*\[[^\]]+\]\s*(?:\([^)]*\)\s*)?/, ''));
      continue;
    }
    const boundM = /^-\s*允许修改边界(?:（[^）]*）)?[：:]\s*(.+)$/.exec(line);
    if (boundM) {
      parts.push(boundM[1].trim());
      continue;
    }
    if (/^-\s*验收条件(?:（[^）]*）)?[：:]/.test(line)) {
      inDoneWhen = true;
      continue;
    }
  }
  const distilled = (parts.length ? parts.join(' ') : lines.slice(1).join(' ')).replace(/\s+/g, ' ').trim();
  return { skip: false, isMeshSpawn: true, text: distilled };
}

module.exports = {
  SYNONYM_GROUPS,
  MESH_ENVELOPE_RE,
  MESH_INITIAL_SPAWN_RE,
  preprocessAmeMeshPrompt,
  extractTerms,
  maximalMatchedTerms,
  buildLexicalIndex,
  scoreDocLexical,
  passesOfflineLexicalGate,
};
