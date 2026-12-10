// Read-only memory verification runner on each remote agent.
// Invokes a short-lived, strictly read-only CLI agent (Claude Code / Codex / Antigravity / OpenCode)
// in the target project directory to verify ambiguous/uncertain memory claims against real code & git state.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_TIMEOUT_MS = 120e3;
const MAX_TIMEOUT_MS = 180e3;
const MAX_OUTPUT_BYTES = 512 * 1024;
const VALID_VERDICTS = new Set(['confirmed', 'outdated', 'false', 'unverifiable']);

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
].join(',');

function buildVerifyPrompt({ memory = {}, question = '', cwd = '' }) {
  const scopeDesc = memory.scope === 'project'
    ? `项目 ${memory.owner || ''}`
    : memory.scope === 'machine'
      ? `机器 ${memory.owner || ''}`
      : '共享全局';
  return [
    '你是严格只读的「记忆事实核查员」。你的任务是在当前工作目录中，通过阅读代码、配置文件和 git 历史，核实下面这条长期记忆里模棱两可或疑似过时的表述，并给出准确的修订正文。',
    '',
    '【硬性约束】',
    '1. 严格只读：禁止修改、创建、删除任何文件，禁止执行写入型命令、git commit/push、部署或重启服务。',
    '2. 证据优先：所有结论必须基于你在当前目录中实际查到的文件行号、配置项或 git commit，严禁凭空猜测。',
    '3. 若当前目录确实找不到相关依据，verdict 返回 "unverifiable"，不要编造。',
    '4. suggestedBody 必须消除「是否部署还需实际查看」「待确认」「待核实」等模棱两可的表述，替换为带实测依据和日期的准确事实，同时保留原记忆中依然有效的其他规则与约束。',
    '5. 最终回复只输出一个合法 JSON 对象（不要附加多余解释），字段严格如下：',
    '{"verdict":"confirmed|outdated|false|unverifiable","summary":"一句话核实结论","evidence":["文件:行号 或 git commit 实测依据"],"suggestedBody":"修订后的完整 Markdown 正文（若无需修改或无法核实可留空字符串）","lowRisk":true}',
    '',
    `当前目录：${cwd}`,
    `记忆名称：${memory.name || '未命名'}（${scopeDesc}）`,
    `核查重点：${question || '核实记忆中不确定的、模棱两可的或疑似过时的状态描述，确认真实情况'}`,
    '',
    '【原记忆正文】',
    String(memory.body || '').slice(0, 12000),
  ].join('\n');
}

function buildReadonlyCommand(harnessId, bin, model, prompt) {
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
    const args = ['exec', '--sandbox', 'read-only', '--color', 'never'];
    if (m) args.push('-m', m);
    args.push('-');
    return { bin, args, stdin: prompt };
  }
  if (h === 'agy') {
    const args = ['-p', '--approval-mode', 'plan'];
    if (m) args.push('--model', m);
    return { bin, args, stdin: prompt };
  }
  if (h === 'opencode') {
    const args = ['run'];
    if (m) args.push('--model', m);
    args.push(prompt);
    return { bin, args, stdin: null };
  }
  throw Error(`不支持的只读核查 harness：${h}`);
}

function tryParseResultObj(text) {
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.verdict === 'string') {
      return obj;
    }
  } catch {}
  return null;
}

function extractJsonPayload(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const direct = tryParseResultObj(s);
  if (direct) return direct;
  // Try fenced ```json ... ``` blocks from last to first
  const blocks = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1].trim());
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = tryParseResultObj(blocks[i]);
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
        const parsed = tryParseResultObj(s.slice(i, end + 1));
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
  const evidence = (Array.isArray(obj.evidence) ? obj.evidence : [])
    .map((x) => (typeof x === 'string' ? x.trim() : JSON.stringify(x)))
    .filter(Boolean)
    .slice(0, 12)
    .map((x) => x.slice(0, 400));
  const suggestedBody = typeof obj.suggestedBody === 'string' ? obj.suggestedBody.trim().slice(0, 20000) : '';
  const lowRisk = obj.lowRisk !== false;
  return { verdict, summary, evidence, suggestedBody, lowRisk };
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
  log = console.error,
} = {}) {
  async function verify(req = {}) {
    if (!control) {
      return { ok: false, code: 'no_control', msg: '该机器未开启远程控制，拒绝启动只读核查 Agent' };
    }
    const rawCwd = String(req.cwd || '').trim();
    const cwd = rawCwd || (req.memory && req.memory.scope === 'machine' ? home : '');
    if (!cwd) {
      return { ok: false, code: 'no_cwd', msg: '缺少可核查的目标工作目录' };
    }
    let stat;
    try { stat = fs.statSync(cwd); } catch {}
    if (!stat || !stat.isDirectory()) {
      return { ok: false, code: 'missing_dir', msg: `目标目录不存在：${cwd}` };
    }

    const harnessId = String(req.harness || 'claude').trim().toLowerCase();
    const model = String(req.model || '').trim();
    const bin = harness && typeof harness.find === 'function' ? harness.find(harnessId) : '';
    if (!bin) {
      return { ok: false, code: 'harness_not_installed', harness: harnessId, msg: `本机未安装 ${harnessId}` };
    }

    const prompt = buildVerifyPrompt({ memory: req.memory, question: req.question, cwd });
    let cmdSpec;
    try {
      cmdSpec = buildReadonlyCommand(harnessId, bin, model, prompt);
    } catch (e) {
      return { ok: false, code: 'unsupported_harness', harness: harnessId, msg: e.message };
    }

    const proxy = harness && typeof harness.proxyFor === 'function' ? harness.proxyFor(harnessId) : '';
    const env = harness && typeof harness.childEnv === 'function' ? harness.childEnv(proxy) : { ...process.env };
    const timeoutMs = Math.max(15e3, Math.min(MAX_TIMEOUT_MS, Number(req.timeoutMs) || DEFAULT_TIMEOUT_MS));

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
  CLAUDE_READONLY_TOOLS,
};
