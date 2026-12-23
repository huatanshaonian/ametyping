'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { Duplex } = require('node:stream');
const cli = require('./codex-cli');

function isDaemon(pid, home = os.homedir()) {
  try {
    const root = process.env.CODEX_HOME || path.join(home, '.codex');
    return !!pid && JSON.parse(fs.readFileSync(path.join(root, 'app-server-daemon', 'daemon.pid'), 'utf8')).pid === pid;
  } catch { return false; }
}

// One short-lived proxy per action. Never replay a write after a disconnect.
async function withProxy(action, launch = () => {
  const c = cli.command();
  if (!c) throw Error('找不到 Codex CLI');
  return spawn(c.exe, [...c.args, 'app-server', 'proxy'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
}) {
  // The desktop app bundles ws. The standalone Windows agent installs remote dependencies only.
  let WS;
  try { WS = require('ws'); }
  catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    WS = require('../remote/node_modules/ws');
  }
  const child = launch();
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  stream.setNoDelay = stream.setKeepAlive = stream.setTimeout = () => stream;
  let ws, pending, seq = 0, failure;
  const fail = err => {
    failure = err;
    pending?.reject(err);
  };
  child.on('error', fail);
  stream.on('error', fail);
  const timer = setTimeout(() => fail(Error('Codex 响应超时，请先核对对话再重试')), 12000);
  try {
    ws = new WS('ws://localhost/', { createConnection: () => stream, handshakeTimeout: 5000 });
    ws.on('error', fail);
    ws.on('close', () => fail(Error('Codex 连接断开，请核对对话状态')));
    await new Promise((resolve, reject) => {
      pending = { reject };
      ws.once('open', resolve);
    });
    ws.on('message', data => {
      let m;
      try { m = JSON.parse(data); } catch { return fail(Error('Codex 返回格式异常')); }
      if (m.method || !pending || m.id !== pending.id) return;
      if (m.error) pending.reject(Error(m.error.message));
      else pending.resolve(m.result);
    });
    function call(method, params) {
      if (failure) throw failure;
      return new Promise((resolve, reject) => {
        const id = ++seq;
        pending = { id, resolve, reject };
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

async function control(threadId, text, connect = withProxy) {
  try {
    if (!threadId || !text?.trim()) throw Error('缺少会话或指令');
    const cmd = text.trim();
    const [op] = cmd.split(/\s+/, 1);
    const arg = cmd.slice(op.length).trim();
    return await connect(async call => {
      const thread = await read(call, threadId);
      const state = thread.status?.type;
      if (cmd === '/status') return { ok: true, msg: [thread.model, thread.reasoningEffort, state].filter(Boolean).join(' · ') };
      if (!['active', 'idle'].includes(state)) throw Error('此会话未加载或异常，请先在 Codex 中打开');
      const stop = cmd === '/interrupt';
      if (cmd === '/pwd' || cmd === '/cwd') return { ok: true, msg: thread.cwd };
      if (cmd === '/goal' || cmd === '/goal status') {
        const { goal } = await call('thread/goal/get', { threadId });
        return { ok: true, msg: goal ? goal.status + ' · ' + goal.objective : '未设置目标' };
      }
      const busy = msg => ({ ok: false, busy: true, msg });
      if (!stop && thread.status.activeFlags?.length) return busy('Codex 正在等待确认或输入，请先处理');
      if (!stop && thread.canAcceptDirectInput === false) throw Error('此会话不接受直接输入');
      if (op === '/rename' && arg) {
        await call('thread/name/set', { threadId, name: arg });
        return { ok: true, msg: '会话已重命名' };
      }
      if (op === '/goal' && arg) {
        const status = { pause: 'paused', resume: 'active' }[arg];
        if (arg === 'clear') await call('thread/goal/clear', { threadId });
        else await call('thread/goal/set', { threadId, ...(typeof status === 'string' ? { status } : { objective: arg }) });
        return { ok: true, msg: '目标已更新' };
      }
      if (op === '/queue' && arg) {
        await call('thread/queue/add', { threadId, input: [{ type: 'text', text: arg }], clientUserMessageId: require('node:crypto').randomUUID() });
        return { ok: true, msg: '已加入队列' };
      }
      if (op === '/model' && arg) {
        const [model, effort, extra] = arg.split(/\s+/);
        if (extra || (effort && !/^(none|minimal|low|medium|high|xhigh)$/.test(effort))) throw Error('用法 /model 模型名 [推理强度]');
        await call('thread/settings/update', { threadId, model, effort });
        return { ok: true, msg: '已提交模型设置' };
      }
      if (cmd === '/compact') {
        if (state !== 'idle') return busy('请等本轮结束后再压缩上下文');
        await call('thread/compact/start', { threadId });
        return { ok: true, msg: '已请求压缩上下文' };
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

module.exports = { isDaemon, withProxy, read, control };
