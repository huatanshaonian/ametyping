// AmeMesh handoff brief: read the predecessor's native transcript tail from the NAS vault (any harness), condense it
// into a structured Chinese brief with a pure-API model (slot `handoffSummary`; default Magpie `group/opus-main`),
// and fall back to a deterministic tail excerpt when no model is reachable. Never throws: a handoff must not fail
// because the brief could not be built.
'use strict';
const { normalize } = require('./research/normalize');
const { readPureSlot, callPureSpec } = require('./ai/pure-api');
const { pickFastMagpieModel } = require('./mesh-sugon-advisor');

const DEFAULT_MAGPIE_MODEL = 'group/opus-main';
const PROVIDERS = ['claude', 'codex', 'opencode', 'agy', 'kiro'];
const TAIL_BYTES = 1536 * 1024;
const OPENCODE_MAX_BYTES = 8 * 1024 * 1024;
const EXCERPT_BUDGET = 24000;
const BRIEF_MAX = 2400;
const SYNC_WAIT_MS = 180000;
const EDIT_TOOL_RE = /^(?:Edit|MultiEdit|Write|NotebookEdit|apply_patch|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|str_replace\w*|edit|write|patch)$/i;

const BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    done: { type: 'array', items: { type: 'string' }, description: '前任已完成且记录中有证据的事项，每条一句' },
    inProgress: { type: 'string', description: '中断时正在做的事，以及进行到哪一步' },
    blockers: { type: 'array', items: { type: 'string' }, description: '尚未解决的报错、阻塞或疑点' },
    keyFiles: { type: 'array', items: { type: 'string' }, description: '改过或与当前步骤直接相关的文件路径' },
    nextSteps: { type: 'array', items: { type: 'string' }, description: '继任者应依次执行的下一步' },
    pitfalls: { type: 'array', items: { type: 'string' }, description: '已试过无效的做法、需要避开的坑' },
  },
  required: ['done', 'inProgress', 'blockers', 'keyFiles', 'nextSteps', 'pitfalls'],
};

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};
const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

function sessionCandidates(sessionId, tool) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const m = /^(claude|agy|codex|opencode|kiro):(.+)$/i.exec(sid);
  const bare = m ? m[2] : sid;
  const t = String(tool || (m ? m[1] : '') || '').toLowerCase();
  const out = new Set([sid, bare]);
  if (t && t !== 'claude' && PROVIDERS.includes(t)) out.add(`${t}:${bare}`);
  if (/^[0-9a-f-]{36}$/i.test(bare)) out.add(bare.toLowerCase());
  return [...out];
}

// Latest native transcript of a node's session in the vault (main session preferred over sub-agent files).
function findVaultSource(vault, { machine, sessionId, tool } = {}) {
  if (!vault || typeof vault.list !== 'function' || !machine || !sessionId) return null;
  const rows = [];
  for (const session of sessionCandidates(sessionId, tool)) {
    try {
      for (const s of vault.list({ machine, session, limit: 50 }) || []) {
        if (s && s.kind === 'native' && PROVIDERS.includes(s.provider) && s.bytes > 0) rows.push(s);
      }
    } catch {}
  }
  if (!rows.length) return null;
  rows.sort((a, b) => (Number(!b.parent) - Number(!a.parent)) || (b.updated || 0) - (a.updated || 0));
  return rows[0];
}

function tailBuffer(vault, src, maxBytes) {
  const from = Math.max(0, src.bytes - maxBytes);
  const parts = [];
  let start = -1;
  if (vault.db && typeof vault.db.prepare === 'function') {
    const rows = vault.db.prepare('SELECT start,data FROM chunks WHERE machine=? AND key=? AND generation=? AND start+length(data)>? ORDER BY start')
      .all(src.machine, src.key, src.generation, from);
    for (const r of rows) {
      if (start < 0) start = r.start;
      parts.push(Buffer.from(r.data));
    }
  } else {
    let pos = 0;
    for (const b of vault.data(src.machine, src.key, src.generation)) {
      if (pos + b.length > from) {
        if (start < 0) start = pos;
        parts.push(b);
      }
      pos += b.length;
    }
  }
  const buf = Buffer.concat(parts).subarray(0, Math.max(0, src.bytes - Math.max(0, start)));
  return { buf, partial: start > 0 };
}

// Normalized events from the end of the transcript; a cut-off first line or an unfinished last line is dropped.
function readTailEvents(vault, src, { maxBytes = TAIL_BYTES } = {}) {
  if (!vault || !src) return [];
  if (src.provider === 'opencode') {
    if (src.bytes > OPENCODE_MAX_BYTES) return [];
    return [...normalize(src, [Buffer.concat([...vault.data(src.machine, src.key, src.generation)]).subarray(0, src.bytes)])];
  }
  const { buf, partial } = tailBuffer(vault, src, maxBytes);
  let text = buf.toString('utf8');
  if (partial) text = text.slice(text.indexOf('\n') + 1);
  const lines = text.split('\n').filter((l) => {
    if (!l.trim()) return false;
    try { JSON.parse(l); return true; } catch { return false; }
  });
  if (!lines.length) return [];
  return [...normalize(src, [Buffer.from(lines.join('\n'), 'utf8')])];
}

function editedFiles(events, max = 20) {
  const seen = new Set();
  for (let i = events.length - 1; i >= 0 && seen.size < max; i--) {
    const e = events[i];
    if (!e || e.kind !== 'tool_call') continue;
    const name = (e.details && e.details.name) || '';
    const found = [];
    for (const m of String(e.text || '').matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\n\\"]+)/g)) found.push(m[1]);
    if (EDIT_TOOL_RE.test(name)) {
      let args = null;
      try { args = JSON.parse(e.text); } catch {}
      if (args && typeof args === 'object') {
        for (const k of ['file_path', 'filePath', 'path', 'TargetFile', 'target_file', 'notebook_path']) {
          if (typeof args[k] === 'string' && args[k]) { found.push(args[k]); break; }
        }
      }
    }
    for (const f of found) if (seen.size < max) seen.add(f.trim());
  }
  return [...seen];
}

function formatExcerpt(events, budget = EXCERPT_BUDGET) {
  const out = [];
  let size = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || e.suppressed) continue;
    let line = '';
    if (e.kind === 'message') line = `[${e.role === 'user' ? '用户/上游' : '前任'}] ${clip(e.text, e.role === 'assistant' ? 1500 : 800)}`;
    else if (e.kind === 'tool_call') line = `[调用 ${(e.details && e.details.name) || '工具'}] ${clip((e.details && e.details.command) || e.text, 300)}`;
    else if (e.kind === 'tool_result') line = `[结果${e.details && e.details.error ? '·出错' : ''}] ${clip(e.text, 300)}`;
    if (!line) continue;
    if (size + line.length > budget) break;
    out.push(line);
    size += line.length + 1;
  }
  return out.reverse().join('\n');
}

function buildSummaryPrompt({ node, excerpt, files }) {
  return [
    '你在为多 Agent 协作系统写「节点交接摘要」。前任节点因额度耗尽或被替换而中断，继任者是另一个模型，看不到前任的对话。',
    '请只依据下面的【会话尾部记录】提炼交接要点，输出 JSON。要求：',
    '1. 只写记录里有依据的内容，不推测、不补全；记录没提到的字段给空数组或空字符串。',
    '2. 「已完成」只收有执行结果为证的事项（如测试通过、文件已写入），口头计划不算。',
    '3. 文件路径照抄原文；下一步写成可直接执行的动作。',
    '4. 用简体中文，每条不超过 80 字，每个数组不超过 6 条。',
    '',
    `【节点】${node.alias || node.id}（角色 ${node.role || 'worker'}）`,
    node.goal ? `【目标】${clip(node.goal, 600)}` : null,
    Array.isArray(node.doneWhen) && node.doneWhen.length ? `【验收条件】${node.doneWhen.map((x) => clip(x, 160)).join('；')}` : null,
    node.lastReport ? `【前任最近一次阶段汇报】${clip(node.lastReport, 800)}` : null,
    files.length ? `【记录中改过的文件】${files.join(', ')}` : null,
    `【会话尾部记录】\n${excerpt}`,
  ].filter(Boolean).join('\n');
}

function formatBrief(data, label) {
  const list = (v) => (Array.isArray(v) ? v.map((x) => clip(x, 160)).filter(Boolean).slice(0, 6) : []);
  const sec = (title, items) => (items.length ? `- ${title}：\n${items.map((x) => `  · ${x}`).join('\n')}` : null);
  const lines = [
    `【前任会话摘要 · ${label} 据 vault 原文提炼，仅供参考，以 git diff 和实测为准】`,
    sec('已完成', list(data.done)),
    data.inProgress ? `- 中断时正在：${clip(data.inProgress, 300)}` : null,
    sec('阻塞/报错', list(data.blockers)),
    sec('关键文件', list(data.keyFiles)),
    sec('建议下一步', list(data.nextSteps)),
    sec('避坑', list(data.pitfalls)),
  ].filter(Boolean);
  return lines.length > 1 ? lines.join('\n').slice(0, BRIEF_MAX) : '';
}

function ruleBrief(events, files) {
  const said = events.filter((e) => e && !e.suppressed && e.kind === 'message' && e.role === 'assistant').slice(-3);
  const lastErr = [...events].reverse().find((e) => e && e.kind === 'tool_result' && e.details && e.details.error);
  const lines = [
    '【前任会话尾部摘录 · 规则提取，未经模型总结】',
    said.length ? `- 前任最后的说明：\n${said.map((e) => `  · ${clip(e.text, 400)}`).join('\n')}` : null,
    files.length ? `- 最近改过的文件：${files.slice(0, 12).join(', ')}` : null,
    lastErr ? `- 最近一次出错的工具结果：${clip(lastErr.text, 300)}` : null,
  ].filter(Boolean);
  return lines.length > 1 ? lines.join('\n').slice(0, BRIEF_MAX) : '';
}

function resolveSpec({ dataDir, magpie }) {
  const slot = readPureSlot(dataDir, 'handoffSummary');
  if (slot.provider === 'rule-only') return null;
  if (slot.provider !== 'auto') return slot;
  let st = null;
  try { st = magpie && typeof magpie.status === 'function' ? magpie.status() : null; } catch {}
  if (!st || !st.enabled || typeof magpie.run !== 'function') return null;
  const ids = (Array.isArray(st.models) ? st.models : []).map((m) => m && m.id);
  const model = ids.includes(DEFAULT_MAGPIE_MODEL) ? DEFAULT_MAGPIE_MODEL : pickFastMagpieModel(st);
  return model ? { provider: 'magpie', model, raw: model } : null;
}

// Already-tracked files reach the vault within a second, but a session file created after the agent's last 5-minute
// rescan is not known yet. Ask the agent to rescan and upload these sessions first, then wait until the vault holds at
// least the sizes the agent reported. An agent that is offline or too old to answer leaves the vault as it is.
async function syncVault({ vault, rush, node, waitMs = SYNC_WAIT_MS, pollMs = 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  if (typeof rush !== 'function' || !vault || typeof vault.latest !== 'function') return { rushed: false };
  let files = null;
  try { files = await rush(node.machine, sessionCandidates(node.sessionId, node.tool)); } catch {}
  if (!Array.isArray(files)) return { rushed: false, msg: `${node.machine} 的 agent 未响应立即重扫（离线或版本较旧），按 vault 现有内容生成` };
  if (!files.length) return { rushed: true, files: 0, msg: `${node.machine} 上没有找到前任会话的本地记录文件` };
  const t0 = now();
  for (;;) {
    const behind = files.filter((f) => {
      const s = vault.latest(node.machine, f.key);
      return !s || s.bytes < f.size;
    });
    const waitedMs = now() - t0;
    if (!behind.length) return { rushed: true, files: files.length, caughtUp: true, waitedMs };
    if (waitedMs >= waitMs) {
      return { rushed: true, files: files.length, caughtUp: false, waitedMs, msg: `等待 ${Math.round(waitedMs / 1000)} 秒后 vault 仍未收全前任会话（${behind.length} 个文件），按已入库部分生成` };
    }
    await sleep(pollMs);
  }
}

function sourcePointer(src, relayMachine) {
  const where = src.machine === relayMachine ? `本机文件 ${src.path}` : `机器 ${src.machine} 上的 ${src.path}（不在你的机器上）`;
  return `- 前任原生会话记录：${where}（${src.provider}，${fmtSize(src.size || src.bytes)}）。需要细节时用 tail / grep 按需查阅，不要整份读入。`;
}

async function buildHandoffBrief({
  vault = null,
  node,
  relayMachine = '',
  dataDir = '',
  magpie = null,
  egress = null,
  timeoutMs = 40000,
  callPure = callPureSpec,
  rush = null,
  syncOpts = {},
} = {}) {
  const empty = { ok: false, via: 'none', summary: '', pointer: '', files: [], provider: '', model: '' };
  if (!node || !node.sessionId || !node.machine) return { ...empty, msg: '前任节点没有绑定会话' };
  const sync = await syncVault({ vault, rush, node, ...syncOpts });
  empty.sync = sync;
  const note = (msg) => [sync.msg, msg].filter(Boolean).join('；');
  let src = null;
  let events = [];
  try {
    src = findVaultSource(vault, { machine: node.machine, sessionId: node.sessionId, tool: node.tool });
    if (src) events = readTailEvents(vault, src);
  } catch (e) {
    return { ...empty, msg: note(`读取 vault 会话失败：${e.message}`) };
  }
  if (!src) return { ...empty, msg: note('vault 中没有找到前任会话的原生记录') };
  const pointer = sourcePointer(src, relayMachine || node.machine);
  const files = editedFiles(events);
  const base = { ...empty, pointer, files, source: { machine: src.machine, key: src.key, provider: src.provider, path: src.path, bytes: src.bytes } };
  if (!events.length) return { ...base, msg: note('前任会话记录中没有可识别的事件') };

  const spec = resolveSpec({ dataDir, magpie });
  if (spec) {
    try {
      const prompt = buildSummaryPrompt({ node, excerpt: formatExcerpt(events), files });
      const r = await callPure({ spec, dataDir, prompt, schema: BRIEF_SCHEMA, egress, magpie, timeoutMs });
      const summary = r && r.data && typeof r.data === 'object' ? formatBrief(r.data, `${r.provider}·${r.model}`) : '';
      if (summary) return { ...base, ok: true, via: 'llm', summary, provider: r.provider, model: r.model, msg: note('') };
    } catch (e) {
      base.msg = `摘要模型调用失败，改用规则摘录：${clip(e.message, 120)}`;
    }
  }
  const summary = ruleBrief(events, files);
  return { ...base, ok: Boolean(summary), via: summary ? 'rule' : 'none', summary, msg: note(base.msg) };
}

module.exports = {
  BRIEF_SCHEMA,
  DEFAULT_MAGPIE_MODEL,
  sessionCandidates,
  findVaultSource,
  readTailEvents,
  editedFiles,
  formatExcerpt,
  syncVault,
  buildHandoffBrief,
};
