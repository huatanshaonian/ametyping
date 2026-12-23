'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { Duplex } = require('node:stream');

function findCodexCommand() {
  if (process.platform === 'win32') return require('./codex-cli').command();
  const exe = require('../headless/codex').codexBin();
  return exe ? { exe, args: [] } : null;
}

function isDaemon(pid, home = os.homedir()) {
  try {
    const root = process.env.CODEX_HOME || path.join(home, '.codex');
    return !!pid && JSON.parse(fs.readFileSync(path.join(root, 'app-server-daemon', 'daemon.pid'), 'utf8')).pid === pid;
  } catch { return false; }
}

// One short-lived proxy per action. Never replay a write after a disconnect.
async function withProxy(action, launch = () => {
  const c = findCodexCommand();
  if (!c) throw Error('找不到 Codex CLI');
  return spawn(c.exe, [...c.args, 'app-server', 'proxy'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
}) {
  // The desktop app bundles ws. The standalone agent installs remote dependencies only.
  let WS;
  try { WS = require('ws'); }
  catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    WS = require('../remote/node_modules/ws');
  }
  const child = launch();
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  stream.setNoDelay = stream.setKeepAlive = stream.setTimeout = () => stream;
  let ws, openWait, seq = 0, failure;
  const pending = new Map();
  const fail = err => {
    if (failure) return;
    failure = err;
    if (openWait) { const w = openWait; openWait = null; w.reject(err); }
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  child.on('error', fail);
  stream.on('error', fail);
  const timer = setTimeout(() => fail(Error('Codex 响应超时，请先核对对话再重试')), 15000);
  try {
    ws = new WS('ws://localhost/', { createConnection: () => stream, handshakeTimeout: 5000 });
    ws.on('error', fail);
    ws.on('close', () => fail(Error('Codex 连接断开，请核对对话状态')));
    await new Promise((resolve, reject) => {
      openWait = { reject };
      ws.once('open', () => { openWait = null; resolve(); });
    });
    ws.on('message', data => {
      let m;
      try { m = JSON.parse(data); } catch { return fail(Error('Codex 返回格式异常')); }
      if (m.method || m.id === undefined) return;
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(Error(m.error.message || 'Codex 请求失败'));
      else p.resolve(m.result);
    });
    function call(method, params) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ method, params, id }));
      });
    }
    await call('initialize', { clientInfo: { name: 'ametyping', version: '0.2.0' }, capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    return await action(call);
  } finally {
    clearTimeout(timer);
    ws?.terminate();
    stream.destroy();
    child.kill();
  }
}

async function read(call, threadId) {
  const { thread } = await call('thread/read', { threadId, includeTurns: false });
  if (thread?.id !== threadId) throw Error('Codex 会话 ID 不匹配');
  return thread;
}

function fmtReset(ts) {
  if (!ts) return '';
  const n = Number(ts);
  if (!Number.isFinite(n)) return String(ts);
  const ms = n > 1e12 ? n : n * 1000;
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; }
}

function formatModels(res, thread) {
  const list = Array.isArray(res?.data) ? res.data : [];
  const items = list.slice(0, 60).map(m => {
    const id = String(m.model || m.id || '');
    const efforts = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts.map(e => (typeof e === 'string' ? e : e?.reasoningEffort)).filter(Boolean)
      : [];
    return {
      id,
      name: String(m.displayName || id),
      desc: String(m.description || '').slice(0, 120),
      efforts,
      defaultEffort: m.defaultReasoningEffort || '',
      isDefault: !!m.isDefault,
    };
  }).filter(x => x.id);
  const current = [thread.model, thread.reasoningEffort].filter(Boolean).join(' ');
  const lines = [
    `当前模型：${current || '未知'}`,
    '',
    ...items.map(m => {
      const mark = m.id === thread.model ? '● ' : '  ';
      const ef = m.efforts.length ? ` [${m.efforts.join('/')}]` : '';
      return `${mark}${m.id}${m.name !== m.id ? ` (${m.name})` : ''}${ef}`;
    }),
    '',
    '切换用法：/model 模型名 [none|minimal|low|medium|high|xhigh]',
  ];
  return {
    ok: true,
    msg: `共 ${items.length} 个可用模型，当前：${current || '默认'}`,
    output: lines.join('\n'),
    picker: { kind: 'model', title: '切换 Codex 模型', current: thread.model || '', effort: thread.reasoningEffort || '', cmdPrefix: '/model', items },
  };
}

function formatPermissions(res, thread) {
  const list = Array.isArray(res?.data) ? res.data : [];
  const items = list.slice(0, 40).map(p => ({
    id: String(p.name || p.id || ''),
    name: String(p.displayName || p.name || p.id || ''),
    desc: String(p.description || '').slice(0, 140),
  })).filter(x => x.id);
  const current = thread.activePermissionProfile?.name || thread.approvalPolicy || '';
  const lines = [
    `当前权限：${current || '默认'}`,
    ...(items.length ? ['', ...items.map(p => `${p.id === current ? '● ' : '  '}${p.id}${p.desc ? ' — ' + p.desc : ''}`)] : ['（未配置自定义权限档位）']),
    '',
    '如需打开终端交互菜单：/permissions --menu',
  ];
  return {
    ok: true,
    msg: `权限档位：${current || '默认'}（共 ${items.length} 项）`,
    output: lines.join('\n'),
    picker: { kind: 'permissions', title: 'Codex 权限档位', current, cmdPrefix: '/permissions', items },
  };
}

function formatUsage(limitsRes, usageRes) {
  const lines = [];
  const snap = limitsRes?.rateLimits;
  const buckets = limitsRes?.rateLimitsByLimitId && typeof limitsRes.rateLimitsByLimitId === 'object'
    ? Object.entries(limitsRes.rateLimitsByLimitId)
    : (snap ? [['default', snap]] : []);
  if (buckets.length) {
    lines.push('【额度窗口】');
    for (const [key, b] of buckets) {
      if (!b) continue;
      const parts = [];
      for (const [k, label] of [['primary', '主窗口'], ['secondary', '长窗口']]) {
        const w = b[k];
        if (!w) continue;
        const used = w.usedPercent != null ? `已用 ${Math.round(w.usedPercent)}%` : '';
        const rst = w.resetsAt ? `重置 ${fmtReset(w.resetsAt)}` : '';
        parts.push([label, used, rst].filter(Boolean).join(' · '));
      }
      if (b.credits && b.credits.balance != null) parts.push(`Credits: ${b.credits.balance}`);
      lines.push(`- ${b.limitName || key}：${parts.join(' | ') || '可用'}`);
    }
  }
  const tu = usageRes?.threadUsage;
  if (tu && typeof tu === 'object') {
    lines.push('', '【当前会话用量】');
    const pairs = Object.entries(tu).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => `${k}: ${v}`);
    if (pairs.length) lines.push(pairs.join(' · '));
  }
  const sum = usageRes?.summary;
  if (sum && typeof sum === 'object') {
    lines.push('', '【账号用量汇总】');
    const pairs = Object.entries(sum).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => `${k}: ${v}`);
    if (pairs.length) lines.push(pairs.join(' · '));
  }
  const output = lines.join('\n').trim() || '暂无用量数据';
  return { ok: true, msg: '已读取 Codex 用量与额度', output };
}

function formatMcp(res) {
  const list = Array.isArray(res?.data) ? res.data : [];
  if (!list.length) return { ok: true, msg: '未配置 MCP 服务器', output: '当前会话没有已配置的 MCP 服务器。' };
  const lines = list.map(m => {
    const tools = m.tools && typeof m.tools === 'object' ? Object.keys(m.tools).length : 0;
    const auth = m.authStatus || 'unknown';
    return `- ${m.name} · 认证: ${auth} · 工具: ${tools}`;
  });
  return { ok: true, msg: `MCP 服务器共 ${list.length} 个`, output: lines.join('\n') };
}

function formatHooks(res) {
  const list = Array.isArray(res?.data) ? res.data : [];
  const rows = [];
  for (const entry of list) {
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : (entry ? [entry] : []);
    for (const h of hooks) {
      const ev = h.event || h.eventName || h.hookEvent || '';
      const name = h.name || h.command || h.source || JSON.stringify(h).slice(0, 80);
      rows.push(`- ${ev ? `[${ev}] ` : ''}${name}`);
    }
  }
  return { ok: true, msg: `已加载 ${rows.length} 条 Hook`, output: rows.length ? rows.join('\n') : '当前会话未加载 Hook。' };
}

function formatSkills(res) {
  const list = Array.isArray(res?.data) ? res.data : [];
  const rows = [];
  for (const entry of list) {
    const skills = Array.isArray(entry?.skills) ? entry.skills : [];
    for (const sk of skills) {
      rows.push(`- $${sk.name}${sk.description ? ' — ' + String(sk.description).slice(0, 100) : ''}`);
    }
  }
  return { ok: true, msg: `可用技能共 ${rows.length} 个`, output: rows.length ? rows.join('\n') : '未发现可用技能。' };
}

function formatPlugins(res) {
  const markets = Array.isArray(res?.marketplaces) ? res.marketplaces : [];
  const rows = [];
  for (const mk of markets) {
    const plugins = Array.isArray(mk?.plugins) ? mk.plugins : [];
    for (const pl of plugins) {
      const tag = pl.installed ? (pl.enabled === false ? '已装/禁用' : '已启用') : '未安装';
      rows.push(`- ${pl.name || pl.id} [${tag}]${pl.description ? ' — ' + String(pl.description).slice(0, 90) : ''}`);
    }
  }
  return { ok: true, msg: `插件共 ${rows.length} 项`, output: rows.length ? rows.join('\n') : '未发现插件。' };
}

async function control(threadId, text, connect = withProxy) {
  try {
    if (!threadId || !text?.trim()) throw Error('缺少会话或指令');
    const cmd = text.trim();
    const [op] = cmd.split(/\s+/, 1);
    const arg = cmd.slice(op.length).trim();
    const lowOp = op.toLowerCase();
    return await connect(async call => {
      const thread = await read(call, threadId);
      const state = thread.status?.type;
      if (lowOp === '/status' && !arg) {
        const summary = [thread.model, thread.reasoningEffort, state].filter(Boolean).join(' · ');
        const lines = [
          `会话 ID：${thread.id}`,
          `状态：${state || '未知'}`,
          thread.model ? `模型：${thread.model}${thread.reasoningEffort ? ' (' + thread.reasoningEffort + ')' : ''}` : null,
          thread.cwd ? `目录：${thread.cwd}` : null,
          thread.approvalPolicy ? `审批策略：${thread.approvalPolicy}` : null,
          thread.activePermissionProfile?.name ? `权限档位：${thread.activePermissionProfile.name}` : null,
        ].filter(Boolean);
        return { ok: true, msg: summary || '已读取状态', output: lines.join('\n') };
      }
      if (lowOp === '/unarchive' && !arg) {
        await call('thread/unarchive', { threadId });
        return { ok: true, msg: '会话已取消归档' };
      }
      if (!['active', 'idle'].includes(state)) throw Error('此会话未加载或异常，请先在 Codex 中打开');
      const stop = cmd === '/interrupt';
      if ((lowOp === '/pwd' || lowOp === '/cwd') && !arg) return { ok: true, msg: thread.cwd || '未知目录', output: thread.cwd || '' };
      if (cmd === '/goal' || cmd === '/goal status') {
        const { goal } = await call('thread/goal/get', { threadId });
        const txt = goal ? goal.status + ' · ' + goal.objective : '未设置目标';
        return { ok: true, msg: txt, output: txt };
      }
      // Read-only protocol inspection commands (safe even while a turn is active or waiting)
      if (lowOp === '/usage' && !arg) {
        const [lim, usg] = await Promise.allSettled([
          call('account/rateLimits/read', { threadId }),
          call('account/usage/read', { threadId }),
        ]);
        return formatUsage(lim.status === 'fulfilled' ? lim.value : null, usg.status === 'fulfilled' ? usg.value : null);
      }
      if (lowOp === '/mcp' && !arg) return formatMcp(await call('mcpServerStatus/list', { threadId }));
      if (lowOp === '/hooks' && !arg) return formatHooks(await call('hooks/list', { threadId }));
      if (lowOp === '/skills' && !arg) return formatSkills(await call('skills/list', { cwds: thread.cwd ? [thread.cwd] : [] }));
      if (lowOp === '/plugins' && !arg) return formatPlugins(await call('plugin/list', thread.cwd ? { cwds: [thread.cwd] } : {}));
      if (lowOp === '/model' && !arg) return formatModels(await call('model/list', {}), thread);
      if (lowOp === '/permissions') {
        if (arg === '--menu') return { menu: true };
        if (!arg) return formatPermissions(await call('permissionProfile/list', { cwd: thread.cwd || undefined }), thread);
      }

      const busy = msg => ({ ok: false, busy: true, msg });
      if (!stop && thread.status.activeFlags?.length) return busy('Codex 正在等待确认或输入，请先处理');
      if (!stop && thread.canAcceptDirectInput === false) throw Error('此会话不接受直接输入');
      if (lowOp === '/rename' && arg) {
        await call('thread/name/set', { threadId, name: arg });
        return { ok: true, msg: '会话已重命名' };
      }
      if (lowOp === '/goal' && arg) {
        const status = { pause: 'paused', resume: 'active' }[arg];
        if (arg === 'clear') await call('thread/goal/clear', { threadId });
        else await call('thread/goal/set', { threadId, ...(typeof status === 'string' ? { status } : { objective: arg }) });
        return { ok: true, msg: '目标已更新' };
      }
      if (lowOp === '/queue' && arg) {
        await call('thread/queue/add', { threadId, input: [{ type: 'text', text: arg }], clientUserMessageId: require('node:crypto').randomUUID() });
        return { ok: true, msg: '已加入队列' };
      }
      if (lowOp === '/model' && arg) {
        const [model, effort, extra] = arg.split(/\s+/);
        if (extra || (effort && !/^(none|minimal|low|medium|high|xhigh)$/.test(effort))) throw Error('用法 /model 模型名 [推理强度]');
        await call('thread/settings/update', { threadId, model, ...(effort ? { effort } : {}) });
        return { ok: true, msg: `已提交模型设置：${model}${effort ? ' · ' + effort : ''}` };
      }
      if (lowOp === '/permissions' && arg) {
        const policies = new Set(['untrusted', 'on-failure', 'on-request', 'never']);
        if (policies.has(arg)) {
          await call('thread/settings/update', { threadId, approvalPolicy: arg });
          return { ok: true, msg: `已切换审批策略：${arg}` };
        }
        await call('thread/settings/update', { threadId, permissionProfile: arg });
        return { ok: true, msg: `已切换权限档位：${arg}` };
      }
      if (lowOp === '/compact' && !arg) {
        if (state !== 'idle') return busy('请等本轮结束后再压缩上下文');
        await call('thread/compact/start', { threadId });
        return { ok: true, msg: '已请求压缩上下文' };
      }
      if (lowOp === '/fork' && !arg) {
        if (state !== 'idle') return busy('请等本轮结束后再分支会话');
        const res = await call('thread/fork', { threadId, excludeTurns: true });
        const newId = res?.thread?.id || '';
        return { ok: true, msg: newId ? `已分支新会话：${newId}` : '已分支新会话', output: newId ? `新会话 ID：${newId}\n继续命令：codex resume ${newId}` : undefined };
      }
      if (lowOp === '/archive' && !arg) {
        if (state !== 'idle') return busy('请等本轮结束后再归档会话');
        await call('thread/archive', { threadId });
        return { ok: true, msg: '会话已归档（可发 /unarchive 恢复）' };
      }
      if (lowOp === '/delete') {
        if (arg !== '--confirm') {
          return { ok: false, msg: '高危操作：请发送 /delete --confirm 确认永久删除此会话' };
        }
        if (state !== 'idle') return busy('请等本轮结束后再删除会话');
        await call('thread/delete', { threadId });
        return { ok: true, msg: '会话已永久删除' };
      }
      if (lowOp === '/revert' || lowOp === '/rewind') {
        if (!arg) {
          const { data } = await call('thread/turns/list', { threadId, sortDirection: 'desc', limit: 8, itemsView: 'notLoaded' });
          const turns = Array.isArray(data) ? data : [];
          if (!turns.length) return { ok: true, msg: '没有可回退的轮次', output: '当前会话没有可回退的轮次。' };
          const lines = [
            '最近轮次（仅回退对话记录，不改动本地文件）：',
            ...turns.map((t, i) => `${i + 1}. ${t.id} [${t.status || 'done'}]`),
            '',
            '用法：/revert <turnId>（回退到该轮之前）',
          ];
          return { ok: true, msg: `共列出 ${turns.length} 个最近轮次`, output: lines.join('\n') };
        }
        if (state !== 'idle') return busy('请等本轮结束后再回退');
        await call('thread/revert', { threadId, beforeTurnId: arg });
        return { ok: true, msg: `已回退到轮次 ${arg} 之前` };
      }
      if (lowOp === '/review') {
        if (state !== 'idle') return busy('请等本轮结束后再开始审查');
        let target;
        if (!arg) target = { type: 'uncommittedChanges' };
        else if (/^branch\s+\S+/i.test(arg)) target = { type: 'baseBranch', branch: arg.replace(/^branch\s+/i, '').trim() };
        else if (/^commit\s+\S+/i.test(arg)) target = { type: 'commit', sha: arg.replace(/^commit\s+/i, '').trim() };
        else target = { type: 'custom', instructions: arg };
        await call('review/start', { threadId, target, delivery: 'inline' });
        return { ok: true, msg: '已启动代码审查' };
      }
      if (lowOp === '/!' || lowOp === '/shell') {
        if (!arg) throw Error('用法 /! <shell 命令>');
        const res = await call('thread/shellCommand', { threadId, command: arg });
        const out = typeof res?.output === 'string' ? res.output : (typeof res?.stdout === 'string' ? res.stdout : '');
        return { ok: true, msg: '已提交 Shell 命令', ...(out ? { output: out } : {}) };
      }
      if (!stop && /^\/[^/\s]*(?:\s|$)/u.test(cmd)) return { menu: true };
      const input = [{ type: 'text', text }];
      if (state === 'active') {
        const { data } = await call('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' });
        const turn = data?.[0];
        if (!turn?.id || turn.status !== 'inProgress') return busy('执行轮次已变化，请刷新后重试');
        if (stop) await call('turn/interrupt', { threadId, turnId: turn.id });
        else await call('turn/steer', { threadId, expectedTurnId: turn.id, input });
      } else {
        if (stop) return { ok: false, msg: '当前没有执行中的任务' };
        await call('turn/start', { threadId, input });
      }
      return { ok: true };
    });
  } catch (err) { return { ok: false, msg: 'Codex：' + err.message }; }
}

module.exports = { isDaemon, withProxy, read, control, findCodexCommand };
