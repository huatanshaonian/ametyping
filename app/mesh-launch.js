// Following a mesh worker window the pet launched (remote-control.js launch): tell the server how far it got
// (window -> sent / failed -> claimed) and claim its session by the contract, so binding does not hang on a hook
// that may time out or a transcript that may never be written (12-21: an agy window took the contract but bound
// nothing, the server gave up after 180 s and handed the work on).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

let hookCommon = null;
try { hookCommon = require('../remote/agent/hook-common'); } catch {}   // a copy of the pet without remote/ has none

const normDir = (p) => String(p || '').replace(/^file:\/+/i, '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();

function readTail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

function readHead(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

// agy appends every typed message to history.jsonl with its workspace and conversation id. The contract carries
// the node id, so the entry naming this node, in this folder, since the launch is the window's conversation.
function findAgySession({ home = os.homedir(), cwd, nodeId, since = 0 }) {
  const text = readTail(path.join(home, '.gemini', 'antigravity-cli', 'history.jsonl'), 512 * 1024);
  const want = normDir(cwd);
  let found = '';
  for (const line of text.split('\n')) {
    if (!line.includes(nodeId)) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e || !e.conversationId || !String(e.display || '').includes(nodeId)) continue;
    if (Number(e.timestamp) < since - 5000 || normDir(e.workspace) !== want) continue;
    found = 'agy:' + e.conversationId;
  }
  return found;
}

// Codex writes a rollout file per session (sessions/YYYY/MM/DD), its first line the session's id and folder.
function findCodexSession({ home = os.homedir(), cwd, nodeId, since = 0, now = Date.now() }) {
  const want = normDir(cwd);
  const days = [now, now - 86400e3].map((t) => {
    const d = new Date(t);
    return path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  });
  for (const dir of days) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => /^rollout-.*\.jsonl$/.test(n)); } catch { continue; }
    for (const n of names) {
      const f = path.join(dir, n);
      try { if (fs.statSync(f).mtimeMs < since - 5000) continue; } catch { continue; }
      const head = readHead(f, 1024 * 1024);
      if (!head.includes(nodeId)) continue;
      let meta; try { meta = JSON.parse(head.slice(0, head.indexOf('\n'))); } catch { continue; }
      const p = meta && meta.payload;
      if (p && p.id && normDir(p.cwd) === want) return 'codex:' + p.id;
    }
  }
  return '';
}

const FINDERS = { agy: findAgySession, codex: findCodexSession };

// greet: the promise of the CLI's greet() ('sent' | 'ready' | 'stopped' | 'gone' | 'timeout').
async function followMeshLaunch({ tool, cwd, meshEnv, greet, home = os.homedir(), claimMs = 300e3, pollMs = 3000,
  report = hookCommon && hookCommon.reportMeshLaunchStage, bind = hookCommon && hookCommon.reportMeshNodeSession,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const nodeId = meshEnv && meshEnv.AME_NODE_ID;
  if (!nodeId || typeof report !== 'function') return { stage: 'skipped' };
  const env = { ...process.env, ...meshEnv };
  const t0 = now();
  const say = (stage, detail = '') => Promise.resolve(report({ stage, detail, env, home })).catch(() => false);
  await say('window');
  const outcome = await Promise.resolve(greet).catch(() => 'error');
  const why = { gone: '窗口在送达契约前就关了', timeout: '等了 150 秒输入框仍未就绪，契约没送出去', stopped: 'CLI 停在一个不认识的画面上，契约没送出去', error: '送契约时出错' };
  if (outcome !== 'sent') {
    const [kind, ...rest] = String(outcome || '').split(':');   // 'stopped:Hooks need review'
    const extra = rest.join(':').trim();
    await say('failed', (why[kind] || kind) + (extra ? `（画面：${extra}）` : ''));
    return { stage: 'failed', outcome };
  }
  await say('sent');
  const find = FINDERS[tool];
  if (!find) return { stage: 'sent' };
  while (now() - t0 < claimMs) {
    await sleep(pollMs);
    const sid = find({ home, cwd, nodeId, since: t0, now: now() });
    if (sid) {
      if (typeof bind === 'function') await Promise.resolve(bind({ sessionId: sid, cwd, env, home, useCache: false, timeoutMs: 3000 })).catch(() => false);
      await say('claimed', sid);
      return { stage: 'claimed', sessionId: sid };
    }
  }
  return { stage: 'sent' };
}

// What the pet's own environment may carry from an agent that started it (NO_COLOR=1, TERM=dumb in an agent's
// shell): a worker window inheriting it draws without colours, or a CLI falls back to a plain screen.
function cleanTermEnv(env) {
  if (!env) return env;
  delete env.NO_COLOR;
  if (String(env.TERM || '').toLowerCase() === 'dumb') delete env.TERM;
  return env;
}

const PS_CLEAN_TERM = "Remove-Item Env:NO_COLOR -ErrorAction SilentlyContinue; if ($env:TERM -eq 'dumb') { Remove-Item Env:TERM }; ";

module.exports = { followMeshLaunch, findAgySession, findCodexSession, cleanTermEnv, PS_CLEAN_TERM, normDir };
