// Read-only memory verification runner on each remote agent.
// Invokes a short-lived, strictly read-only CLI agent (Claude Code / Codex / Antigravity / OpenCode)
// in the target project directory to verify ambiguous/uncertain memory claims against real code & git state.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { splitProvenance, joinProvenance } = require('./memory-provenance');
const { quietAgyEnv } = require('./agy-quota');

const DEFAULT_TIMEOUT_MS = 120e3;
const MAX_TIMEOUT_MS = 180e3;
const MAX_OUTPUT_BYTES = 512 * 1024;
const VALID_VERDICTS = new Set(['confirmed', 'outdated', 'false', 'unverifiable']);
const INTERNAL_VERIFY_RE = /^\s*你是只读的「记忆核查员」/;
const isInternalVerifyText = (s) => typeof s === 'string' && INTERNAL_VERIFY_RE.test(s);

const CLAUDE_READONLY_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'LS',
  'Bash(git status:*)',
  'Bash(git log:*)',
  'Bash(git branch:*)',
  'Bash(git show:*)',
  'Bash(git diff:*)',
  'Bash(git rev-parse:*)',
  // cross-machine claims: where a command lives and which version is installed (read-only)
  'Bash(which:*)',
  'Bash(where:*)',
  'Bash(ls:*)',
  'Bash(npm ls:*)',
].join(',');

// Fleet snapshot section shared by both prompts: facts each machine's own agent reported, usable as evidence.
function factsSection(facts) {
  const names = facts && typeof facts === 'object' ? Object.keys(facts) : [];
  if (!names.length) return [];
  const lines = names.map((n) => {
    const f = facts[n] || {};
    const hs = Object.entries(f.harnesses || {}).map(([id, h]) => `${id}=${h.installed ? `${h.version || '已装'}${h.method ? '/' + h.method : ''}${h.path ? ' @ ' + h.path : ''}` : '未装'}`).join('；');
    return `- ${n}（${f.online ? '在线' : '离线'}${f.platform ? '，' + f.platform : ''}${f.agentCommit ? '，agent ' + f.agentCommit : ''}${f.proxy ? '，代理 ' + f.proxy : ''}）：${hs || '无 harness 上报'}`;
  });
  return [
    '',
    '【各机实测快照（各机器自己的 agent 刚上报的数据，可直接作为证据）】',
    ...lines,
    '引用快照时 evidence 写成「fleet:机器名.harness名 `快照里的原值`：说明」，例如「fleet:dell97.codex `独立安装器`：dell97 的 Codex 由独立安装器安装」。快照里没有的机器或项目，不要猜。',
  ];
}

// Claims mode (cross-machine check): this agent runs on one machine the memory names and judges only the
// sentences about that machine, sentence by sentence; the server merges the corrections.
function buildClaimsPrompt({ memory = {}, focusMachine = '', focusAlias = '', facts = null, cwd = '' }) {
  const { body } = splitProvenance(memory.body);
  const who = focusAlias ? `${focusMachine}（正文里写作「${focusAlias}」）` : focusMachine;
  return [
    `你是只读的「记忆核查员」，现在运行在机器 ${who} 上。下面这条长期记忆讲到了多台机器，你只负责核对其中讲 ${who} 的句子。`,
    '',
    '【只读】不修改、创建、删除任何文件，不执行写入型命令、不安装或更新软件、不重启服务。可以读文件、列目录、查命令路径和版本（which / where / ls / npm ls -g / <命令> --version）。',
    '',
    '【怎么做】',
    `- 从正文里逐字摘出讲 ${who} 的每一句（或每个分句），放进 claims；讲其他机器的句子不要碰。`,
    '- 对每句在本机实际查一下：相符为 confirmed；本机证据与它直接矛盾为 contradicted；查不到为 unverifiable。',
    '- contradicted 时在 correction 里给出改正后的整句，只改错的部分，其余字词照抄原句。',
    '- 带日期的历史记录（「2026-11-25 时…」）是当时的记录，不算矛盾。',
    '- evidence 写成「路径:行号 `原文片段`：说明」「命令 `输出片段`：说明」或「fleet:机器名.harness名 `原值`：说明」。',
    ...factsSection(facts),
    '',
    '【输出】最后只输出一个 JSON 对象：',
    '{"claims":[{"text":"逐字照抄的原句","verdict":"confirmed|contradicted|unverifiable","correction":"改正后的整句（仅 contradicted）","evidence":["…"]}],"summary":"一句话"}',
    '',
    `当前目录：${cwd}`,
    `记忆名称：${memory.name || '未命名'}`,
    '',
    '【记忆正文】',
    String(body || '').slice(0, 12000),
  ].join('\n');
}

function normalizeClaims(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.claims)) return null;
  const claims = obj.claims.slice(0, 30).map((c) => {
    const verdict = ['confirmed', 'contradicted', 'unverifiable'].includes(c && c.verdict) ? c.verdict : 'unverifiable';
    return {
      text: String((c && c.text) || '').trim().slice(0, 2000),
      verdict,
      correction: verdict === 'contradicted' ? String((c && c.correction) || '').trim().slice(0, 2000) : '',
      evidence: (Array.isArray(c && c.evidence) ? c.evidence : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8).map((x) => x.slice(0, 400)),
    };
  }).filter((c) => c.text);
  return { verdict: 'claims', summary: String(obj.summary || '').trim().slice(0, 600), claims };
}

function buildVerifyPrompt({ memory = {}, question = '', cwd = '', facts = null }) {
  const scopeDesc = memory.scope === 'project'
    ? `项目 ${memory.owner || ''}`
    : memory.scope === 'machine'
      ? `机器 ${memory.owner || ''}`
      : '共享全局';
  const { provenance, body } = splitProvenance(memory.body);
  return [
    '你是只读的「记忆核查员」。在当前目录里查代码、配置和 git 历史，判断下面这条长期记忆与现状是否相符，给出一版更准确、更简洁的正文。',
    '',
    '【只读】不修改、创建、删除任何文件，不执行写入型命令、git commit/push、部署或重启服务。',
    '',
    '【第一步：给正文里的每个说法分类】',
    'A 目录可查：代码、配置、文件路径、命令、脚本行为，以及某提交是否存在、是否已合入某分支（用 git 查）等，能在当前目录直接核对。逐条去查。',
    'B 目录外的运行状态：NAS 或各设备上实际运行的版本、「已部署/已同步/已上线」、定时任务是否真的在跑、远端仓库、其他机器上的文件。当前目录查不到，不要猜。',
    'C 记录类：用户的决定、偏好和规则（「用户要求…」「以后默认…」「L1 允许…」），一次性实测结果（测得的数字、当时的结论），以及任何带日期的历史记录（「2026-11-25 探针上报 1140 CCU」「12-14 已切到 86a19a2」）。这些是记录，不是待核对的现状。',
    '分不清 B 还是 C 时按 C 处理：带日期、带数值的句子一律是 C。B 只指不带日期、断言「现在」的运行状态。',
    '',
    '【第二步：写 suggestedBody】',
    '- 写成「现在是什么」的陈述句，给下一个会话直接使用，不写核查经过。',
    '- A 类：与现状不符的直接改正，已不存在的删掉；查不到依据的保留原文。',
    '- B 类：查不到不等于错，原文逐字保留，只把它列进 unverifiable。只有当前目录里的证据与它直接矛盾时才改，并把证据写进 evidence。其他机器上的安装方式、路径、版本都属于这一类，例如「dell97 用独立安装器，本机和 dell211 用 npm」不能因为当前目录看不到别的机器就删掉。',
    '  （A/B/C 的分类只决定怎么核对，不决定删不删；没有矛盾证据的句子都保留。）',
    '- C 类：原样保留（数字、日期、账号、路径一个都不能删），前后都不追加任何说明（包括「注意与代码不一致」之类的提醒）。规则与代码落实不一致时（例如规则允许、代码里的提示仍然禁止），不改规则，只把不一致写进 discrepancies。',
    '- 当前目录与这条记忆无关（例如账号、硬件、其他机器的事实，目录里没有相关代码）时，verdict 写 unverifiable，suggestedBody 留空。',
    '- 删掉原文任何一句之前，先在 evidence 里给出与它矛盾的证据；给不出就保留。',
    '- discrepancies 只放「代码的实际行为违反了 C 类规则」：规则允许的事代码拦住了，或规则禁止的事代码放行了，并写明代码位置。会被当成待办派给人去改代码，所以要确实需要改代码才写。',
    '- 两份文档（记忆、Skill、说明文字）只是详略或措辞不同、并不互相否定，不算 discrepancies；写进 summary 即可。Skill 和代码里的规则文本由用户维护，比记忆更权威，记忆比它简略不算错。',
    '- A 类说法的更正直接改进正文，写进 summary，不放进 discrepancies。',
    '- 不要往规则正文里插入代码现状的描述（如「仓库内两份 Skill 已写入…」「MCP 说明仍要求…」）；这类发现只写进 discrepancies 或 summary。',
    '- 文件行号、提交号等证据只写进 evidence，不写进正文。',
    '- evidence 每条写成「相对路径:行号 `该行附近的原文片段`：说明」或「提交号：说明」。系统会自动打开文件核对行号和片段，对不上的证据会让结论降级为人工审阅，所以行号要先读文件确认，片段要逐字照抄。',
    '- 正文中不要出现：「截至某日核查」「本次核查未读取…」「不能作为…的证据」「之前…，现在可能…」「仍需进一步确认」。',
    '- 只改有 A 类证据的句子，其余句子逐字保留。无需修改时 suggestedBody 留空字符串。',
    '',
    '【verdict 与 lowRisk】',
    '- confirmed：A 类说法与现状相符（可能只理顺了措辞）。',
    '- outdated：有 A 类说法已过时，已在正文中更新。',
    '- false：有 A 类说法与现状矛盾，已改正。',
    '- unverifiable：正文没有 A 类说法，或当前目录找不到任何相关依据；此时 suggestedBody 留空。',
    '- lowRisk：只按证据改正了 A 类说法、没有改动 B/C 类内容时为 true，否则为 false。',
    '',
    '【例子】',
    '差（不要写进正文）：「**仓库核查（2026-12-16，HEAD c99390b3）：**……本次核查未读取 NAS 或 Fleet 设备的运行版本，因此这些仓库文件不能作为设备已部署的证据。」',
    '好：正文只保留规则本身；discrepancies：["tools/x.js:120 的 commitGuard 在 L1 契约下仍直接拒绝 git commit，与 L1 允许验证后提交相反"]；unverifiable：["两份 Skill 是否已同步到各设备"]。',
    '不算 discrepancies：「MCP 说明写“未经契约授权不提交”，没单独写 L1」——L1 契约本身就是授权，只是说法不同。',
    '',
    '【输出】最后只输出一个 JSON 对象，不要附加解释：',
    '{"verdict":"confirmed|outdated|false|unverifiable","summary":"一句话结论","evidence":["路径:行号 `原文片段`：说明 或 提交号：说明"],"discrepancies":["规则与代码落实不一致之处"],"unverifiable":["目录里无法核对、原样保留的说法"],"suggestedBody":"修订后的正文（不含来源段）","lowRisk":true}',
    '',
    `当前目录：${cwd}`,
    `记忆名称：${memory.name || '未命名'}（${scopeDesc}）`,
    `核查重点：${question || '逐条核对 A 类说法，无法核对的保留原文，把正文写成当前事实'}`,
    ...(provenance ? ['', '【来源说明（只用来判断时间背景；不要改写，也不要放进 suggestedBody）】', provenance.slice(0, 2000)] : []),
    ...factsSection(facts),
    ...(facts && Object.keys(facts).length > 1 ? ['讲其他机器的句子会另外派给那台机器自己核对，你这里按快照能核就核，核不了就原样保留。'] : []),
    '',
    '【记忆正文】',
    String(body || '').slice(0, 12000),
  ].join('\n');
}

// `agy --help` decides which read-only flag this agy understands; cached per binary path for the agent's lifetime.
const agyStyleCache = new Map();
function probeAgyStyle(bin) {
  if (agyStyleCache.has(bin)) return agyStyleCache.get(bin);
  let style = 'mode';
  try {
    const { spawnSync } = require('child_process');
    const winCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const r = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: 20e3, windowsHide: true, shell: winCmd, env: quietAgyEnv(process.env) });
    const text = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (/--approval-mode/.test(text) && !/^\s*--mode\b/m.test(text)) style = 'legacy';
  } catch {}
  agyStyleCache.set(bin, style);
  return style;
}

function buildReadonlyCommand(harnessId, bin, model, prompt, opts = {}) {
  const h = String(harnessId || '').trim().toLowerCase();
  const m = String(model || '').trim();
  if (h === 'claude') {
    const args = [
      '-p',
      '--permission-mode', 'plan',
      '--allowedTools', CLAUDE_READONLY_TOOLS,
      '--output-format', 'text',
      '--no-session-persistence',
    ];
    if (m) args.push('--model', m);
    return { bin, args, stdin: prompt };
  }
  if (h === 'codex') {
    // --ephemeral: no session file, so these background checks do not show up as conversations in the daily report
    const args = ['exec', '--ephemeral', '--sandbox', 'read-only', '--color', 'never'];
    // a pool model may carry its reasoning effort as a suffix (gpt-6.3-astra-high): Codex takes it as a setting
    const e = /^(.+)-(low|medium|high|xhigh|max|ultra)$/i.exec(m || '');
    if (e) args.push('-m', e[1], '-c', `model_reasoning_effort="${e[2].toLowerCase()}"`);
    else if (m) args.push('-m', m);
    args.push('-');
    return { bin, args, stdin: prompt };
  }
  if (h === 'agy') {
    // agy ≥1.6.4: `--mode plan`, prompt on stdin (-p now takes the prompt as its value and --approval-mode is gone).
    // Older agy: `-p --approval-mode plan`. The agent probes `agy --help` once and passes the style.
    const args = opts.agyStyle === 'legacy' ? ['-p', '--approval-mode', 'plan'] : ['--mode', 'plan'];
    if (m) args.push('--model', m);
    return { bin, args, stdin: prompt };
  }
  // OpenCode 的 `run` 没有只读/沙箱参数（v2.5.1 实测），无法保证只读，不用于核实。
  throw Error(`不支持的只读核查 harness：${h}`);
}

const hasVerdict = (obj) => typeof obj.verdict === 'string';
function tryParseResultObj(text, accept = hasVerdict) {
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && accept(obj)) {
      return obj;
    }
  } catch {}
  return null;
}

function extractJsonPayload(raw, accept = hasVerdict) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const direct = tryParseResultObj(s, accept);
  if (direct) return direct;
  // Try fenced ```json ... ``` blocks from last to first
  const blocks = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = tryParseResultObj(blocks[i], accept);
    if (parsed) return parsed;
  }
  // Scan balanced JSON objects from the end
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = s.length - 1; i >= 0; i--) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '}') {
      if (depth === 0) end = i;
      depth++;
    } else if (ch === '{') {
      depth--;
      if (depth === 0 && end > i) {
        const parsed = tryParseResultObj(s.slice(i, end + 1), accept);
        if (parsed) return parsed;
        end = -1;
      }
    }
  }
  return null;
}

function normalizeVerifyResult(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const verdict = String(obj.verdict || '').trim().toLowerCase();
  if (!VALID_VERDICTS.has(verdict)) return null;
  const summary = String(obj.summary || '').trim().slice(0, 1000);
  const list = (v) => (Array.isArray(v) ? v : [])
    .map((x) => (typeof x === 'string' ? x.trim() : JSON.stringify(x)))
    .filter(Boolean)
    .slice(0, 12)
    .map((x) => x.slice(0, 400));
  const evidence = list(obj.evidence);
  const discrepancies = list(obj.discrepancies);
  const unverifiable = list(obj.unverifiable);
  // unverifiable 结论不带修订正文，避免「查不到」也改写记忆。
  const suggestedBody = verdict !== 'unverifiable' && typeof obj.suggestedBody === 'string' ? obj.suggestedBody.trim().slice(0, 20000) : '';
  const lowRisk = obj.lowRisk !== false;
  return { verdict, summary, evidence, discrepancies, unverifiable, suggestedBody, lowRisk };
}

// ---- Hard checks run by the agent after the model answers (no model judgement involved) ----

function defaultGitRun(args, cwd, timeoutMs = 15e3) {
  const { spawnSync } = require('child_process');
  try {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return { code: r.status == null ? -1 : r.status, out: String(r.stdout || '').trim() };
  } catch { return { code: -1, out: '' }; }
}

// Is the checked-out tree the newest code? Compares HEAD with the newest local branch/remote ref and with the
// upstream branch on the remote (git ls-remote: read-only). Unknown when offline or not a git repo.
function inspectRepo(cwd, gitRun = defaultGitRun) {
  const top = gitRun(['rev-parse', '--show-toplevel'], cwd);
  if (top.code !== 0 || !top.out) return { git: false };
  const head = gitRun(['rev-parse', 'HEAD'], cwd).out;
  const branch = gitRun(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).out;
  const headDate = Number(gitRun(['log', '-1', '--format=%ct', 'HEAD'], cwd).out) || 0;
  const has = (sha) => gitRun(['cat-file', '-e', sha + '^{commit}'], cwd).code === 0;
  const contains = (sha) => gitRun(['merge-base', '--is-ancestor', sha, 'HEAD'], cwd).code === 0;
  const out = { git: true, top: top.out, head, branch, headDate, stale: false, staleReasons: [] };
  const newest = gitRun(['for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(objectname) %(committerdate:unix) %(refname:short)', 'refs/heads', 'refs/remotes'], cwd).out.split(' ');
  if (newest[0] && newest[0] !== head && Number(newest[1]) > headDate && !contains(newest[0])) {
    out.stale = true;
    out.staleReasons.push(`本地有更新的分支 ${newest[2]}（${newest[0].slice(0, 8)}）未包含在当前检出中`);
  }
  const up = gitRun(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd).out;
  const m = /^([^/]+)\/(.+)$/.exec(up || '');
  const remote = m ? m[1] : 'origin';
  const ref = m ? m[2] : (branch && branch !== 'HEAD' ? branch : '');
  if (ref) {
    const ls = gitRun(['ls-remote', remote, 'refs/heads/' + ref], cwd, 20e3);
    const remoteSha = ls.code === 0 ? (ls.out.split(/\s+/)[0] || '') : '';
    out.remote = remoteSha ? { name: `${remote}/${ref}`, sha: remoteSha } : { name: `${remote}/${ref}`, sha: '', unknown: true };
    if (remoteSha && remoteSha !== head && (!has(remoteSha) || !contains(remoteSha))) {
      out.stale = true;
      out.staleReasons.push(`远端 ${remote}/${ref} 为 ${remoteSha.slice(0, 8)}，当前检出 ${head.slice(0, 8)} 落后于它`);
    }
  }
  return out;
}

const EVIDENCE_PATH_RE = /((?:[A-Za-z]:[\\/]|~[\\/]|\/)?[\w.@~\-]+(?:[\\/][\w.@\-]+)*\.[A-Za-z0-9]{1,8}):(\d+)(?:\s*[-–~]\s*(\d+))?/;
const SNIPPET_RE = /`([^`\n]{3,200})`|「([^」\n]{3,200})」|“([^”\n]{3,200})”/;
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Open every cited file:line and commit. A citation passes when the file has that line and (if a snippet or
// identifiers are given) the text appears within ±15 lines. Items citing neither are not counted.
function checkEvidence(evidence, { cwd, top = '', home = os.homedir(), gitRun = defaultGitRun, facts = null } = {}) {
  const res = { checked: 0, passed: 0, failed: [] };
  const fileCache = new Map();
  const readLines = (p) => {
    if (!fileCache.has(p)) { let v = null; try { v = fs.readFileSync(p, 'utf8').split(/\r?\n/); } catch {} fileCache.set(p, v); }
    return fileCache.get(p);
  };
  const resolvePath = (p) => {
    if (/^~[\\/]/.test(p)) return [path.join(home, p.slice(2))];
    if (path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) return [p];
    return [path.join(cwd, p), ...(top ? [path.join(top, p)] : [])];
  };
  for (const raw of Array.isArray(evidence) ? evidence : []) {
    const item = String(raw || '');
    // fleet:<machine>.<harness> `value` -- must exist in the snapshot the server sent, with that value in it.
    const fl = /fleet:([A-Za-z0-9_.-]+?)\.([a-z]+)\b/.exec(item);
    if (fl) {
      res.checked++;
      const h = facts && facts[fl[1]] && facts[fl[1]].harnesses ? facts[fl[1]].harnesses[fl[2]] : null;
      const sm = SNIPPET_RE.exec(item.slice(fl.index + fl[0].length));
      const snippet = sm ? norm(sm[1] || sm[2] || sm[3]) : '';
      if (!h) res.failed.push({ item: item.slice(0, 200), why: `快照里没有 ${fl[1]} 的 ${fl[2]}` });
      else if (snippet && !JSON.stringify(h).includes(snippet)) res.failed.push({ item: item.slice(0, 200), why: `快照里 ${fl[1]}.${fl[2]} 不含「${snippet.slice(0, 40)}」` });
      else res.passed++;
      continue;
    }
    const fm = EVIDENCE_PATH_RE.exec(item);
    if (fm) {
      res.checked++;
      const line = Number(fm[2]), end = Number(fm[3] || fm[2]);
      const file = resolvePath(fm[1]).find((p) => readLines(p));
      const lines = file ? readLines(file) : null;
      if (!lines) { res.failed.push({ item: item.slice(0, 200), why: `文件不存在：${fm[1]}` }); continue; }
      if (line < 1 || line > lines.length) { res.failed.push({ item: item.slice(0, 200), why: `${fm[1]} 只有 ${lines.length} 行，没有第 ${line} 行` }); continue; }
      const win = norm(lines.slice(Math.max(0, line - 16), Math.min(lines.length, end + 15)).join('\n'));
      const rest = item.slice(fm.index + fm[0].length);
      const sm = SNIPPET_RE.exec(rest);
      const snippet = sm ? norm(sm[1] || sm[2] || sm[3]) : '';
      if (snippet) {
        if (!win.includes(snippet)) { res.failed.push({ item: item.slice(0, 200), why: `${fm[1]}:${line} 附近找不到片段「${snippet.slice(0, 60)}」` }); continue; }
      } else {
        const ids = [...new Set((rest.match(/[A-Za-z_][A-Za-z0-9_]{4,}/g) || []))].slice(0, 6);
        if (ids.length && !ids.some((t) => win.includes(t))) { res.failed.push({ item: item.slice(0, 200), why: `${fm[1]}:${line} 附近没有 ${ids.slice(0, 3).join('/')}` }); continue; }
      }
      res.passed++;
      continue;
    }
    const cm = /(?:^|[^0-9a-f])([0-9a-f]{7,40})(?![0-9a-f])/.exec(item);
    if (cm && /[a-f]/.test(cm[1]) && /\d/.test(cm[1])) {
      res.checked++;
      // the commit may live in a repo the evidence names ("E:/CEM_PO 的 git log …"), not in the working directory
      const dirs = [cwd, ...(top ? [top] : [])];
      for (const m of item.matchAll(/((?:[A-Za-z]:[\\/]|~[\\/]|\/)[\w.@~\-\\/]+)/g)) {
        for (const p of resolvePath(m[1].replace(/[\\/]+$/, ''))) { try { if (fs.statSync(p).isDirectory()) dirs.push(p); } catch {} }
      }
      if (dirs.some((d) => gitRun(['cat-file', '-e', cm[1] + '^{commit}'], d).code === 0)) res.passed++;
      else res.failed.push({ item: item.slice(0, 200), why: `提交 ${cm[1]} 在当前目录和证据提到的仓库里都不存在` });
    }
  }
  return res;
}

// Hard gates that keep a result out of low-risk auto-approval.
function gateResult(parsed, { repo, evidence }) {
  const reasons = [];
  if (repo && repo.stale) reasons.push(...repo.staleReasons);
  if (evidence && evidence.checked && evidence.failed.length / evidence.checked > 0.25) {
    reasons.push(`证据核对未过：${evidence.failed.length}/${evidence.checked} 条对不上`);
  }
  if ((parsed.verdict === 'outdated' || parsed.verdict === 'false') && (!evidence || !evidence.checked)) {
    reasons.push('结论为过时/有误，但没有可核对的文件行号或提交号证据');
  }
  return reasons;
}

function isQuotaError(text) {
  return /(quota|rate.?limit|429|exhausted|credit|capacity|too many requests|limit reached)/i.test(String(text || ''));
}

function defaultSpawnExec(cmd, args, { cwd, env, stdin, timeoutMs }) {
  return new Promise((resolve) => {
    const winCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        windowsHide: true,
        shell: winCmd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ ok: false, code: -1, out: '', err: e.message || String(e), timedOut: false });
    }
    let out = '', err = '', done = false, timedOut = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, code, out, err, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000).unref();
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      if (out.length < MAX_OUTPUT_BYTES) out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (err.length < MAX_OUTPUT_BYTES) err += chunk.toString('utf8');
    });
    child.on('error', (e) => {
      err += (err ? '\n' : '') + (e.message || String(e));
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
    if (stdin != null) {
      try { child.stdin.write(stdin); } catch {}
    }
    try { child.stdin.end(); } catch {}
  });
}

function createAgentMemoryVerifier({
  harness,
  control = false,
  home = os.homedir(),
  exec = defaultSpawnExec,
  gitRun = defaultGitRun,
  agyStyle = probeAgyStyle,
  platform = process.platform,
  log = console.error,
} = {}) {
  async function verify(req = {}) {
    if (!control) {
      return { ok: false, code: 'no_control', msg: '该机器未开启远程控制，拒绝启动只读核查 Agent' };
    }
    const rawCwd = String(req.cwd || '').trim();
    const isMachineMemory = req.memory && req.memory.scope === 'machine';
    let cwd = rawCwd || (isMachineMemory ? home : '');
    if (!cwd) {
      return { ok: false, code: 'no_cwd', msg: '缺少可核查的目标工作目录' };
    }
    const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
    // A machine memory's directory hint comes from its text and may be stale (an old drive letter) or a file:
    // use the file's folder, else the home directory, instead of giving up.
    if (!isDir(cwd) && isMachineMemory) cwd = path.extname(cwd) && isDir(path.dirname(cwd)) ? path.dirname(cwd) : home;
    if (!isDir(cwd)) {
      return { ok: false, code: 'missing_dir', msg: `目标目录不存在：${cwd}` };
    }

    const harnessId = String(req.harness || 'claude').trim().toLowerCase();
    const model = String(req.model || '').trim();
    const bin = harness && typeof harness.find === 'function' ? harness.find(harnessId) : '';
    if (!bin) {
      return { ok: false, code: 'harness_not_installed', harness: harnessId, msg: `本机未安装 ${harnessId}` };
    }

    const claimsMode = req.mode === 'claims';
    const facts = req.facts && typeof req.facts === 'object' ? req.facts : null;
    const prompt = claimsMode
      ? buildClaimsPrompt({ memory: req.memory, focusMachine: String(req.focusMachine || ''), focusAlias: String(req.focusAlias || ''), facts, cwd })
      : buildVerifyPrompt({ memory: req.memory, question: req.question, cwd, facts });
    let cmdSpec;
    try {
      cmdSpec = buildReadonlyCommand(harnessId, bin, model, prompt, harnessId === 'agy' ? { agyStyle: agyStyle(bin) } : {});
    } catch (e) {
      return { ok: false, code: 'unsupported_harness', harness: harnessId, msg: e.message };
    }

    const proxy = harness && typeof harness.proxyFor === 'function' ? harness.proxyFor(harnessId) : '';
    const baseEnv = harness && typeof harness.childEnv === 'function' ? harness.childEnv(proxy) : { ...process.env };
    // agy: same environment as the mesh's background agy calls (agy-quota.js) -- no update check, and on headless
    // Linux the SSH_CONNECTION hint so agy reads its file token instead of GNOME Keyring.
    const env = { ...(harnessId === 'agy' ? quietAgyEnv(baseEnv, home) : baseEnv), AME_INTERNAL_SESSION: '1' };
    const timeoutMs = Math.max(15e3, Math.min(MAX_TIMEOUT_MS, Number(req.timeoutMs) || DEFAULT_TIMEOUT_MS));

    // agy on Linux: start it the way the mesh's headless sessions do -- through ~/.ametyping/launch.sh, which
    // sources the machine's proxy setup (agy talks to Google; the agent's own env has no proxy for it).
    const launchSh = path.join(home, '.ametyping', 'launch.sh');
    if (harnessId === 'agy' && platform !== 'win32' && fs.existsSync(launchSh)) {
      // `set --` before sourcing: a sourced file sees the caller's positional args, and ~/proxy.sh (sourced by
      // launch.sh) reads them as its proxy choice -- the agy command line would make it bail out without a proxy.
      cmdSpec = { bin: 'bash', args: ['-c', 'f=$1; shift; cmd=("$@"); set --; source "$f" >/dev/null 2>&1; exec "${cmd[@]}"', 'ame-verify', launchSh, cmdSpec.bin, ...cmdSpec.args], stdin: cmdSpec.stdin };
    }

    const t0 = Date.now();
    const res = await exec(cmdSpec.bin, cmdSpec.args, { cwd, env, stdin: cmdSpec.stdin, timeoutMs });
    const durationMs = Date.now() - t0;

    if (res.timedOut) {
      return { ok: false, code: 'timeout', harness: harnessId, model, durationMs, msg: `只读核查超时（>${Math.round(timeoutMs / 1000)}s）` };
    }
    const combined = `${res.out || ''}\n${res.err || ''}`;
    if (!res.ok) {
      const quotaHit = isQuotaError(combined);
      return {
        ok: false,
        code: quotaHit ? 'quota' : 'exec_failed',
        quota: quotaHit,
        harness: harnessId,
        model,
        durationMs,
        msg: (res.err || res.out || `进程退出码 ${res.code}`).trim().slice(0, 600),
      };
    }

    if (claimsMode) {
      const claimsObj = normalizeClaims(extractJsonPayload(res.out, (o) => Array.isArray(o.claims)));
      if (!claimsObj) {
        log && log(`[memory-verify] claims 输出解析失败 (${harnessId}:${model}): ${String(res.out || '').slice(0, 240)}`);
        return { ok: false, code: 'bad_output', harness: harnessId, model, durationMs, msg: '只读核查 Agent 未返回合法的 claims JSON' };
      }
      // A contradiction counts only when every cited file/commit/snapshot item checks out.
      let ev = { checked: 0, passed: 0, failed: [] };
      for (const c of claimsObj.claims) {
        if (c.verdict !== 'contradicted') continue;
        let e1 = { checked: 0, passed: 0, failed: [] };
        try { e1 = checkEvidence(c.evidence, { cwd, home, gitRun, facts }); } catch {}
        const cmdEvidence = c.evidence.filter((x) => /命令\s*`/.test(x)).length;
        ev.checked += e1.checked; ev.passed += e1.passed; ev.failed.push(...e1.failed);
        if (e1.failed.length || (!e1.checked && !cmdEvidence) || !c.correction) {
          c.verdict = 'unverifiable';
          c.note = e1.failed.length ? '证据对不上：' + e1.failed.map((f) => f.why).join('；') : !c.correction ? '没有给出改正句' : '没有可核对的证据';
          c.correction = '';
        }
      }
      claimsObj.checks = { evidence: { checked: ev.checked, passed: ev.passed, failed: ev.failed.slice(0, 8) } };
      return { ok: true, harness: harnessId, model, cwd, durationMs, result: claimsObj };
    }

    const rawObj = extractJsonPayload(res.out);
    const parsed = normalizeVerifyResult(rawObj);
    if (!parsed) {
      log && log(`[memory-verify] 输出解析失败 (${harnessId}:${model}): ${String(res.out || '').slice(0, 240)}`);
      return {
        ok: false,
        code: 'bad_output',
        harness: harnessId,
        model,
        durationMs,
        msg: '只读核查 Agent 未返回合法的 JSON 结论',
      };
    }

    // 提示词只给 Agent 正文，来源段在这里原样接回，避免被模型改写或丢失。
    if (parsed.suggestedBody) {
      parsed.suggestedBody = joinProvenance(splitProvenance(req.memory && req.memory.body).provenance, parsed.suggestedBody);
    }
    // Hard checks: is the tree current, do the cited lines and commits exist. Any failure removes lowRisk.
    let repo = { git: false }, evidence = { checked: 0, passed: 0, failed: [] };
    try { repo = inspectRepo(cwd, gitRun); } catch {}
    try { evidence = checkEvidence(parsed.evidence, { cwd, top: repo.top || '', home, gitRun, facts }); } catch {}
    const gates = gateResult(parsed, { repo, evidence });
    if (gates.length) parsed.lowRisk = false;
    parsed.checks = {
      repo: repo.git ? { head: repo.head, branch: repo.branch, headDate: repo.headDate, remote: repo.remote || null, stale: repo.stale, staleReasons: repo.staleReasons } : { git: false },
      evidence: { checked: evidence.checked, passed: evidence.passed, failed: evidence.failed.slice(0, 8) },
      gates,
    };
    return {
      ok: true,
      harness: harnessId,
      model,
      cwd,
      durationMs,
      result: parsed,
    };
  }

  return { verify };
}

module.exports = {
  createAgentMemoryVerifier,
  buildVerifyPrompt,
  buildReadonlyCommand,
  extractJsonPayload,
  normalizeVerifyResult,
  isQuotaError,
  inspectRepo,
  checkEvidence,
  gateResult,
  buildClaimsPrompt,
  normalizeClaims,
  CLAUDE_READONLY_TOOLS,
  INTERNAL_VERIFY_RE,
  isInternalVerifyText,
};
