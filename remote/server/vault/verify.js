// Server-side coordinator for read-only memory verification.
// Reuses AmeTeam's modelRouter ('fast-coder' pool = sonnet tier) to select a healthy harness+model,
// dispatches read-only verification RPCs to online agents in the target project directory,
// and falls back across pool candidates (marking cooldowns on quota exhaustion).
'use strict';
const crypto = require('crypto');
const { splitProvenance } = require('../../agent/memory-provenance');

const VERIFY_POOL = 'fast-coder';
// only when the model router is not there; normally the fast-coder pool decides (AI 与额度 › 模型路由)
const DEFAULT_FALLBACK_CANDIDATES = [
  { harness: 'claude', model: 'sonnet' },
  { harness: 'codex', model: 'gpt-6.2-sol' },
];
const RPC_TIMEOUT_MS = 150e3;
// 只用能强制只读的 harness（claude: plan + 只读工具白名单；codex: --sandbox read-only；agy: plan 审批模式）。
// OpenCode 的 run 没有只读参数，不参与核实。
const READONLY_HARNESSES = ['claude', 'codex', 'agy'];

// Heuristic detector for ambiguous / uncertain / unverified memory phrasing.
const AMBIGUOUS_PATTERNS = [
  /是否(?:已)?(?:部署|合并|上线|生效|适用|存在|需要|同步|修复|清理|删除|开启|关闭)/,
  /(?:还需|需要|需|尚需|待)(?:实际|手动|人工|进一步|现场)?(?:查看|核实|确认|验证|检查|核对|测试)/,
  /(?:待确认|待核实|待验证|待检查|尚未确认|暂未核实|未核实|尚未核实|不确定是否|存疑|可能已过时|可能不再适用)/,
  /\b(?:to be confirmed|needs? verification|not yet verified|tbd)\b/i,
];

function findAmbiguousMatch(text) {
  const s = String(text || '');
  for (const re of AMBIGUOUS_PATTERNS) {
    const m = re.exec(s);
    if (m) return m[0];
  }
  return '';
}

// 默认核查重点：点出触发核实的原句，其余规则（A/B/C 分类、正文写法）由 Agent 端提示词统一规定。
function defaultVerifyQuestion(mem) {
  if (mem && mem.suspect === 1 && mem.suspect_reason) {
    return `这条记忆被标黄：「${String(mem.suspect_reason).slice(0, 300)}」。按目录可查的现状核对该说法，正文写成当前事实`;
  }
  const hit = findAmbiguousMatch(mem && mem.body) || findAmbiguousMatch(mem && mem.name);
  return hit
    ? `原文「${hit}」一类的说法需要核对：目录可查的按现状改正，目录外的说法保留原文、列进 unverifiable`
    : '逐条核对目录可查的说法，目录外的说法保留原文、列进 unverifiable';
}

function isAmbiguousMemory(mem) {
  if (!mem || !mem.enabled) return false;
  return Boolean(findAmbiguousMatch(mem.body) || findAmbiguousMatch(mem.name));
}

function pickOnlineSocket(machines, machineName) {
  if (!machines || !machineName) return null;
  const m = machines.get(machineName);
  if (!m || !m.online) return null;
  // a connection that cannot run a read-only harness (the NAS's in-process one) never receives verification work
  const sockets = [...(m.sockets || [])].reverse().filter((s) => s.verifyAllowed !== false);
  return sockets.find((s) => s.readyState === 1 && s.memoryAllowed)
    || sockets.find((s) => s.readyState === 1)
    || null;
}

function extractPathFromBody(body) {
  const s = String(body || '');
  const win = /([A-Za-z]:[\\/][^\s'"`<>|，。；：、（）()]+)/.exec(s);
  if (win) return win[1].replace(/[.,;:!?)]+$/, '');
  const posix = /(\/(?:home|Users|opt|srv|var|etc|data|mnt|workspace)[/][^\s'"`<>|，。；：、（）()]+)/.exec(s);
  if (posix) return posix[1].replace(/[.,;:!?)]+$/, '');
  return '';
}

// Resolve { machine, cwd } for a memory item using registered project mappings & online machines.
function resolveVerifyTarget(mem, memory, machines) {
  if (!mem) return null;
  const projects = typeof memory.projects === 'function' ? memory.projects() : [];

  if (mem.scope === 'project' && mem.owner) {
    const dirs = projects.filter((p) => p.id === mem.owner && p.machine && p.path);
    for (const d of dirs) {
      if (pickOnlineSocket(machines, d.machine)) {
        return { machine: d.machine, cwd: d.path, source: 'project-dir' };
      }
    }
    return null;
  }

  if (mem.scope === 'machine' && mem.owner) {
    if (!pickOnlineSocket(machines, mem.owner)) return null;
    // not from the provenance line: that names the source file, often on another machine
    const hinted = extractPathFromBody(splitProvenance(mem.body).body);
    return { machine: mem.owner, cwd: hinted || '', source: hinted ? 'body-path' : 'machine-home' };
  }

  // Global memory: only when it names a registered project directory explicitly. A bare project name is not
  // enough (an account or hardware fact that mentions "AmeTyping" has nothing to check in that repo).
  const text = `${mem.name || ''}\n${mem.body || ''}`.replace(/\\/g, '/');
  for (const d of projects) {
    if (!d.machine || !d.path) continue;
    if (!pickOnlineSocket(machines, d.machine)) continue;
    const normPath = d.path.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normPath.length >= 4 && text.includes(normPath)) {
      return { machine: d.machine, cwd: d.path, source: 'global-path' };
    }
  }
  return null;
}

// Which known machines a memory talks about. "本机" means the machine the memory came from: its owner for a
// machine memory, else the machine in its provenance line ("来源：huatanshaonian:..."). Longest names first so
// "dell97-ts" style aliases do not double count.
function mentionedMachines(mem, machines) {
  // names are taken from the body proper; the provenance line only tells which machine "本机" is
  const raw = String((mem && mem.body) || '');
  const { provenance, body } = splitProvenance(raw);
  const names = [...(machines ? machines.keys() : [])].filter((n) => n && n.length >= 3).sort((a, b) => b.length - a.length);
  const out = [], seen = new Set();
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const n of names) {
    if (seen.has(n)) continue;
    if (new RegExp(`(^|[^A-Za-z0-9_-])${esc(n)}(?![A-Za-z0-9_])`, 'i').test(body)) { seen.add(n); out.push({ name: n, via: 'name' }); }
  }
  if (/本机/.test(body)) {
    const self = mem && mem.scope === 'machine' ? mem.owner : ((/来源：\s*([A-Za-z0-9_.-]+):/.exec(provenance || raw) || [])[1] || '');
    if (self && machines && machines.has(self) && !seen.has(self)) out.push({ name: self, via: '本机' });
  }
  return out;
}

// Candidates: ambiguous phrasing, or flagged (suspect) memories. Nothing else.
function detectAmbiguousMemories(memories, memory, machines) {
  const out = [];
  for (const m of memories || []) {
    if (!m || !m.enabled || (m.tier || 'rule') === 'brief') continue;
    const matched = findAmbiguousMatch(m.body) || findAmbiguousMatch(m.name);
    const why = matched ? 'ambiguous' : m.suspect === 1 ? 'suspect' : '';
    if (!why) continue;
    const target = resolveVerifyTarget(m, memory, machines);
    out.push({
      id: m.id,
      name: m.name,
      scope: m.scope,
      owner: m.owner,
      matched: matched || '标黄：' + String(m.suspect_reason || '').slice(0, 80),
      why,
      target,
    });
  }
  return out;
}

function createMemoryVerifier({
  machines,
  memory,
  getModelRouter = () => null,
  poolName = VERIFY_POOL,
  rpcTimeoutMs = RPC_TIMEOUT_MS,
  log = console.error,
} = {}) {
  const pending = new Map(); // rid -> { resolve, timer }

  function handleMessage(machine, d) {
    if (!d || d.t !== 'memory-verify-result' || typeof d.rid !== 'string') return false;
    const waiter = pending.get(d.rid);
    if (!waiter) return true;
    pending.delete(d.rid);
    clearTimeout(waiter.timer);
    waiter.resolve(d);
    return true;
  }

  function sendVerifyRpc(machineName, payload) {
    return new Promise((resolve) => {
      const ws = pickOnlineSocket(machines, machineName);
      if (!ws) {
        return resolve({ ok: false, code: 'offline', msg: `机器「${machineName}」当前离线` });
      }
      const rid = 'mv_' + crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(rid);
        resolve({ ok: false, code: 'rpc_timeout', msg: `等待机器「${machineName}」核查结果超时` });
      }, rpcTimeoutMs);
      timer.unref();
      pending.set(rid, { resolve, timer });
      try {
        ws.send(JSON.stringify({ t: 'memory-verify', rid, ...payload }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(rid);
        resolve({ ok: false, code: 'send_failed', msg: e.message || '发送核查请求失败' });
      }
    });
  }

  function pickNextCandidate(exclude, machineName) {
    const router = typeof getModelRouter === 'function' ? getModelRouter() : null;
    const mObj = machines && machines.get(machineName);
    const installed = Array.isArray(mObj && mObj.harnesses)
      ? mObj.harnesses.filter((h) => h && h.installed && h.id).map((h) => h.id)
      : null;
    const availableHarnesses = (installed || READONLY_HARNESSES).filter((h) => READONLY_HARNESSES.includes(h));
    if (installed && !availableHarnesses.length) return null;

    if (router && typeof router.selectCandidate === 'function') {
      const ex = [...exclude];
      for (let i = 0; i < 8; i++) {
        const sel = router.selectCandidate(poolName, { exclude: ex, availableHarnesses });
        if (!(sel && sel.ok && sel.candidate)) break;
        if (READONLY_HARNESSES.includes(sel.candidate.harness)) {
          return { harness: sel.candidate.harness, model: sel.candidate.model, fromPool: poolName };
        }
        ex.push(sel.candidate.harness);
      }
    }

    const exSet = new Set(exclude);
    for (const c of DEFAULT_FALLBACK_CANDIDATES) {
      const key = `${c.harness}|${c.model}`;
      if (exSet.has(key) || exSet.has(c.harness)) continue;
      if (!availableHarnesses.includes(c.harness)) continue;
      return { ...c, fromPool: 'fallback' };
    }
    return null;
  }

  // ① Fleet snapshot of the machines a memory talks about: what each machine's own agent last reported
  // (harness installed / version / path / install method, agent commit, proxy). Given to the model as evidence.
  function machineFacts(names) {
    const out = {};
    for (const name of names) {
      const m = machines && machines.get(name);
      if (!m) continue;
      const f = m.fleet || {};
      const sock = [...(m.sockets || [])].find((s) => s && s.fleet) || null;
      const fl = sock ? sock.fleet : f;
      const harnesses = {};
      for (const h of (fl && Array.isArray(fl.harnesses) ? fl.harnesses : [])) {
        harnesses[h.id] = { installed: !!h.installed, version: h.version || '', path: h.path || '', method: h.method === 'npm' ? 'npm' : h.method === 'self' ? '独立安装器' : '' };
      }
      out[name] = {
        online: !!m.online,
        platform: (fl && fl.platform) || '',
        agentCommit: fl && fl.commit ? String(fl.commit).slice(0, 12) : '',
        proxy: (fl && fl.proxy) || '',
        harnesses,
      };
    }
    return out;
  }

  // One read-only job on one machine, falling back across pool candidates.
  async function dispatch(machineName, payload, { maxAttempts = 3, exclude: initialExclude = [] } = {}) {
    const router = typeof getModelRouter === 'function' ? getModelRouter() : null;
    // A cross-check passes the first run's "harness|model" here so a different model answers.
    const exclude = [...initialExclude];
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const cand = pickNextCandidate(exclude, machineName);
      if (!cand) break;
      const candKey = `${cand.harness}|${cand.model}`;
      const res = await sendVerifyRpc(machineName, { ...payload, harness: cand.harness, model: cand.model });
      if (res && res.ok && res.result) {
        return { ok: true, machine: machineName, cwd: res.cwd || payload.cwd, harness: res.harness || cand.harness, model: res.model || cand.model,
          pool: cand.fromPool, candidateKey: candKey, durationMs: res.durationMs || 0, result: res.result };
      }
      lastErr = res;
      if (res && res.code === 'harness_not_installed') { exclude.push(cand.harness); continue; }
      if (res && (res.quota || res.code === 'quota')) {
        if (router && typeof router.markCooldown === 'function') {
          try { router.markCooldown(cand.harness, cand.model, res.msg || 'memory-verify quota'); } catch {}
        }
        exclude.push(candKey);
        continue;
      }
      // Fatal environment errors (offline, no_control, missing_dir) shouldn't retry other models
      if (res && ['offline', 'no_control', 'missing_dir', 'no_cwd'].includes(res.code)) break;
      exclude.push(candKey);
    }
    return { ok: false, machine: machineName, code: (lastErr && lastErr.code) || 'exhausted', msg: (lastErr && lastErr.msg) || `模型池「${poolName}」暂无可用候选` };
  }

  const memPayload = (mem, over = {}) => ({ id: mem.id, name: mem.name, scope: mem.scope, owner: mem.owner, body: mem.body, ...over });

  async function verifyMemory(mem, { question = '', machine = '', cwd = '', maxAttempts = 3, exclude: initialExclude = [], crossMachine = true } = {}) {
    const target = machine
      ? { machine, cwd: cwd || '', source: 'explicit' }
      : resolveVerifyTarget(mem, memory, machines);
    if (!target) {
      return {
        ok: false,
        skipped: true,
        code: 'no_target',
        msg: '无法定位该记忆对应的在线机器或项目目录（机器可能离线或未登记项目路径）',
      };
    }
    const mentioned = mentionedMachines(mem, machines);
    const facts = machineFacts([...new Set([target.machine, ...mentioned.map((x) => x.name)])]);
    const primary = await dispatch(target.machine, {
      cwd: target.cwd,
      memory: memPayload(mem),
      question: question || defaultVerifyQuestion(mem),
      facts,
    }, { maxAttempts, exclude: initialExclude });

    // ② Each other machine the memory names checks only its own sentences, on that machine, read-only.
    const subChecks = [];
    if (crossMachine) {
      for (const { name, via } of mentioned) {
        if (name === target.machine) continue;
        if (!pickOnlineSocket(machines, name)) { subChecks.push({ machine: name, ok: false, code: 'offline', msg: `机器「${name}」离线或不能运行只读核实` }); continue; }
        const r = await dispatch(name, {
          cwd: '',
          mode: 'claims',
          focusMachine: name,
          focusAlias: via === '本机' ? '本机' : '',
          memory: memPayload(mem, { scope: 'machine', owner: name }),
          facts,
        }, { maxAttempts: 2 });
        subChecks.push(r.ok ? { machine: name, ok: true, harness: r.harness, model: r.model, claims: (r.result && r.result.claims) || [], checks: r.result && r.result.checks }
          : { machine: name, ok: false, code: r.code, msg: r.msg });
      }
    }

    if (primary.ok) return { ...primary, facts, subChecks };
    log && log(`[memory-verify] 核查失败 (${mem.name} @ ${target.machine}): ${primary.msg || '无可用模型候选'}`);
    return { ok: false, machine: target.machine, cwd: target.cwd, code: primary.code, msg: primary.msg, facts, subChecks };
  }

  function close() {
    for (const [, w] of pending) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, code: 'closed', msg: '服务已停止' });
    }
    pending.clear();
  }

  return {
    handleMessage,
    verifyMemory,
    resolveVerifyTarget: (mem) => resolveVerifyTarget(mem, memory, machines),
    detectAmbiguous: () => detectAmbiguousMemories(memory.list(), memory, machines),
    close,
  };
}

module.exports = {
  createMemoryVerifier,
  AMBIGUOUS_PATTERNS,
  findAmbiguousMatch,
  isAmbiguousMemory,
  resolveVerifyTarget,
  detectAmbiguousMemories,
  mentionedMachines,
  VERIFY_POOL,
  READONLY_HARNESSES,
  defaultVerifyQuestion,
};
