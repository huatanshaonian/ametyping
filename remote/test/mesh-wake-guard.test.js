'use strict';
// Wake guard: only a *pure* timed wait by a mesh node (AME_NODE_ID) is taken over — the whole command just sleeps
// (>= 60 s, echo/date noise allowed) or calls ScheduleWakeup / CronCreate. Real hook processes (Claude Code, Codex, AGY)
// deny it and register an AmeMesh timer through the local mesh bridge; with no bridge they deny with the manual call.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const { classifyCommand, detectWake } = require('../agent/wake-guard');

const ROOT = path.resolve(__dirname, '..', '..');

describe('pure timed wait classification', () => {
  const TAKE = [
    ['sleep 600', 600], ['sleep 600 && echo "醒了，继续"', 600], ['Start-Sleep -Seconds 900', 900], ['Start-Sleep 300', 300],
    ['sleep 10m', 600], ['sleep 1m 30s', 90], ['timeout /t 300 /nobreak > nul', 300], ['ping -n 601 127.0.0.1 > nul', 600],
    ['bash -lc "sleep 900"', 900], ['powershell -NoProfile -Command "Start-Sleep -s 120; Write-Host done"', 120],
    ['sleep 600 >/dev/null 2>&1', 600], ['echo hi; sleep 120; date', 120], ['# wait\nsleep 120', 120],
  ];
  const LEAVE = ['sleep 30', 'sleep 5; npm test', 'python train.py', 'while ! test -f out.npz; do sleep 60; done',
    'crontab -l', 'schtasks /create /tn x /tr run.bat', 'timeout 600 python a.py', 'sleep 600; git status', 'sleep $T',
    'echo "a; sleep 900"', 'ping -n 601 example.com', 'python -c "import time; time.sleep(600)"', ''];

  it('takes over pure waits of >= 60 s', () => {
    for (const [cmd, secs] of TAKE) assert.equal((classifyCommand(cmd) || {}).seconds, secs, cmd);
    assert.equal(classifyCommand(['bash', '-lc', 'sleep 900']).seconds, 900, 'Codex argv form');
    assert.equal(classifyCommand('sleep 600 && echo "醒了，继续"').text, '醒了，继续');
  });

  it('leaves anything that does real work, short waits and condition polling alone', () => {
    for (const cmd of LEAVE) assert.equal(classifyCommand(cmd), null, cmd);
  });

  it('applies only to mesh nodes, and covers the shell tools and wake schedulers of each harness', () => {
    const env = { AME_NODE_ID: 'n1' };
    assert.equal(detectWake({ toolName: 'Bash', toolInput: { command: 'sleep 600' }, env: {} }), null);
    assert.equal(detectWake({ toolName: 'Bash', toolInput: { command: 'sleep 600' }, env: { AME_NODE_ID: 'n1', AME_WAKE_GUARD: 'off' } }), null);
    assert.equal(detectWake({ toolName: 'Bash', toolInput: { command: 'sleep 600', run_in_background: true }, env }).seconds, 600);
    assert.equal(detectWake({ toolName: 'PowerShell', toolInput: { command: 'Start-Sleep -Seconds 600' }, env }).seconds, 600);
    assert.equal(detectWake({ toolName: 'run_command', toolInput: { CommandLine: 'Start-Sleep -Seconds 600' }, env }).seconds, 600);
    assert.equal(detectWake({ toolName: 'Read', toolInput: { file_path: 'sleep 600' }, env }), null);
    const sw = detectWake({ toolName: 'ScheduleWakeup', toolInput: { delaySeconds: 1200, reason: '检查 CI' }, env });
    assert.deepEqual([sw.seconds, sw.text], [1200, '检查 CI']);
    assert.equal(detectWake({ toolName: 'ScheduleWakeup', toolInput: { stop: true }, env }), null);
    assert.equal(detectWake({ toolName: 'CronCreate', toolInput: {}, env }).recurring, true);
  });
});

describe('real hook processes', () => {
  let home, bridge, bridgePort, received;
  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-wake-home-'));
    received = [];
    bridge = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const ok = req.headers['x-ame-mesh'] === 'tok' && req.url === '/mesh/rpc';
        const d = ok ? JSON.parse(body) : null;
        if (d) received.push(d);
        res.writeHead(ok ? 200 : 403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ok ? { ok: true, msg: '已登记定时唤醒，10 分钟后（12:00）唤醒「w1」。请直接结束本轮回复。' } : { ok: false }));
      });
    });
    await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
    bridgePort = bridge.address().port;
    fs.mkdirSync(path.join(home, '.ametyping'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ametyping', `mesh-token-${bridgePort}`), JSON.stringify({ port: bridgePort, token: 'tok' }));
  });
  after(() => { bridge.close(); fs.rmSync(home, { recursive: true, force: true }); });

  function run(script, input, { args = [], node = true, meshPort = bridgePort } = {}) {
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [path.join(ROOT, script), ...args], {
        env: {
          ...process.env, HOME: home, USERPROFILE: home, AME_PORT: '1', AME_MESH_PORT: String(meshPort),
          AME_MASTER_GUARD_FILE: path.join(home, 'no-guard.json'),
          AME_PROJECT_ID: node ? 'proj_w' : '', AME_NODE_ID: node ? 'node_w1' : '',
        },
        windowsHide: true,
      });
      let out = '';
      const t = setTimeout(() => { p.kill(); reject(new Error('hook timed out')); }, 8000);
      p.stdout.on('data', (c) => { out += c; });
      p.on('error', reject);
      p.on('exit', () => { clearTimeout(t); resolve(out); });
      p.stdin.end(JSON.stringify(input));
    });
  }
  const reasonOf = (out) => {
    const j = JSON.parse(out || '{}');
    return (j.hookSpecificOutput && j.hookSpecificOutput.permissionDecision === 'deny' && j.hookSpecificOutput.permissionDecisionReason)
      || (j.decision === 'deny' && j.reason) || '';
  };

  it('Claude Code: sleep 600 is denied and registered as a timer; npm test and non-mesh sessions pass', async () => {
    received.length = 0;
    const out = await run('master-guard-hook.js', { session_id: 's1', cwd: 'D:/repo', tool_name: 'Bash', tool_input: { command: 'sleep 600 && echo "看 loss"' } });
    assert.match(reasonOf(out), /已改用 AmeMesh 定时器代办/);
    assert.equal(received.length, 1);
    assert.deepEqual([received[0].op, received[0].action, received[0].after, received[0].fromNodeId, received[0].text, received[0].source],
      ['trigger', 'timer', 600, 'node_w1', '看 loss', 'hook']);
    assert.equal(await run('master-guard-hook.js', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'sleep 5; npm test' } }), '');
    assert.equal(await run('master-guard-hook.js', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'sleep 600' } }, { node: false }), '');
    assert.equal(received.length, 1);
  });

  it('Claude Code: ScheduleWakeup is taken over; CronCreate gets the manual timer advice', async () => {
    received.length = 0;
    assert.match(reasonOf(await run('master-guard-hook.js', { session_id: 's1', tool_name: 'ScheduleWakeup', tool_input: { delaySeconds: 1200, reason: '查 CI', prompt: '/loop' } })), /定时器代办/);
    assert.equal(received[0].after, 1200);
    const cron = reasonOf(await run('master-guard-hook.js', { session_id: 's1', tool_name: 'CronCreate', tool_input: { cron: '*/10 * * * *', prompt: 'x' } }));
    assert.match(cron, /mesh_trigger\(action="timer"/);
    assert.equal(received.length, 1, 'a recurring cron is not converted');
  });

  it('without a reachable bridge the call is still denied, with the exact mesh_trigger call to make', async () => {
    const out = await run('master-guard-hook.js', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'sleep 900' } }, { meshPort: 9 });
    assert.match(reasonOf(out), /mesh_trigger\(action="timer", after="900s"/);
    assert.match(reasonOf(out), /自动登记未成功/);
  });

  it('Codex: a pure Start-Sleep is denied and registered', async () => {
    received.length = 0;
    const out = await run('codex-hook.js', { hook_event_name: 'PreToolUse', session_id: 'cs1', cwd: 'D:/repo', tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'sleep 900'] } });
    assert.match(reasonOf(out), /定时器代办/);
    assert.equal(received[0].after, 900);
  });

  it('AGY: run_command with a pure Start-Sleep is denied and registered; a real command is allowed', async () => {
    received.length = 0;
    const out = await run('agy-hook.js', { conversationId: 'c1', hook_event_name: 'PreToolUse', tool_name: 'run_command', tool_input: '{"CommandLine":"Start-Sleep -Seconds 600"}' }, { args: ['PreToolUse'] });
    assert.match(reasonOf(out), /定时器代办/);
    assert.equal(received[0].after, 600);
    assert.equal(received[0].sessionId, 'agy:c1');
    const ok = JSON.parse(await run('agy-hook.js', { conversationId: 'c1', hook_event_name: 'PreToolUse', tool_name: 'run_command', tool_input: '{"CommandLine":"npm test"}' }, { args: ['PreToolUse'] }));
    assert.equal(ok.decision, 'allow');
  });
});
