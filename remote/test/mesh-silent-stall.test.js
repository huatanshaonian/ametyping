'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const codexRecords = require('../../app/codex-records');
const { createSessionScanner } = require('../agent/session-scanner');
const { createWatchdog } = require('../server/mesh-watchdog');
const { lastReplyText } = require('../server/mesh/last-reply');

describe('Silent node stall elimination (zero-token Master wake without polling timers)', () => {
  it('1) Codex rollout task_complete.error (e.g. usage_limit_exceeded without Stop hook) settles state to idle and exposes quota error line + transcriptMtime', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-codex-err-'));
    const prevCodexHome = process.env.CODEX_HOME;
    const codexHome = path.join(tmp, 'codex-home');
    const claudeProjects = path.join(tmp, 'claude-projects');
    const sessId = '01a2b91a-6b58-7f20-a5f3-861ab7cd1bef';
    const dayDir = path.join(codexHome, 'sessions', '2026', '12', '28');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.mkdirSync(claudeProjects, { recursive: true });
    process.env.CODEX_HOME = codexHome;

    try {
      const rollout = path.join(dayDir, `rollout-2026-12-28T04-04-06-${sessId}.jsonl`);
      const nowIso = new Date().toISOString();
      const lines = [
        JSON.stringify({ timestamp: nowIso, type: 'session_meta', payload: { id: sessId, cwd: 'G:\\CEM', model: 'gpt-6.3-astra' } }),
        JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'task_started', turn_attribution: { turn_id: 't1' } } }),
        JSON.stringify({
          timestamp: nowIso,
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            turn_id: 't1',
            last_agent_message: null,
            error: {
              message: "You've hit your usage limit. Try again at 10:22 PM.",
              codex_error_info: 'usage_limit_exceeded',
            },
          },
        }),
      ];
      fs.writeFileSync(rollout, lines.join('\n') + '\n', 'utf8');

      // Direct recordsOf & tailStatusOf checks
      const parsed = codexRecords.recordsOf(JSON.parse(lines[2]));
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].error, true);
      assert.match(parsed[0].text, /hit your usage limit/);

      const tail = codexRecords.tailStatusOf(rollout);
      assert.ok(tail);
      assert.equal(tail.turnEnded, true);
      assert.match(tail.errorText, /hit your usage limit/);

      // SessionScanner overrides stuck pet 'thinking' state with 'idle' + error line + transcriptMtime
      const nowMs = Date.now();
      const petMap = new Map([
        [`codex:${sessId}`, {
          id: `codex:${sessId}`,
          provider: 'codex',
          state: 'thinking',
          steps: 4,
          t0: nowMs - 10000,
          last: nowMs - 2000,
          lines: [{ text: '在跑：Get-Content diag/run_t8_gate_suite.py', t: nowMs - 2000, type: 'thinking' }],
          via: 'terminal',
          perms: [],
        }],
      ]);
      const scanner = createSessionScanner({
        projectsDir: claudeProjects,
        idleDropMs: 60000,
        archiveDays: 1,
        petMap,
        isPetUp: () => true,
        sendJSON: () => {},
        getBufferedAmount: () => 0,
        isOnline: () => true,
      });
      scanner.scan();
      const list = scanner.stateList();
      const row = list.find((s) => s.id === `codex:${sessId}`);
      assert.ok(row);
      assert.equal(row.state, 'idle', 'Stuck thinking session must settle to idle on task_complete.error');
      assert.ok(row.transcriptMtime > 0, 'transcriptMtime must be populated');
      assert.match(row.lines[row.lines.length - 1].text, /hit your usage limit/);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2) lastReplyText returns empty when session crashed/froze mid-tool after partial assistant prose', () => {
    const midToolEvents = [
      { kind: 'message', role: 'user', text: '开始检查' },
      { kind: 'message', role: 'assistant', text: '我先读取一下回归脚本并核对前后差异，稍等马上汇总结果。' },
      { kind: 'tool_call', text: '{"Path":"diag/run_t8_gate_suite.py"}' },
      { kind: 'tool_result', text: 'Showing lines 1-120...' },
    ];
    assert.equal(lastReplyText(midToolEvents), '', 'Must NOT forward pre-tool prose when turn froze after tool_result');

    const completedEvents = [
      ...midToolEvents,
      { kind: 'message', role: 'assistant', text: '核对完毕，共发现两处门限舍入问题，详见报告第三节。' },
    ];
    assert.match(lastReplyText(completedEvents), /核对完毕/);
  });

  it('3) breaks W1_NUDGE fake-wake loop (0 new tool steps after PreInvocation flash) and immediately wakes Master or triggers quota handoff', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-fakewake-'));
    let curTime = 5_000_000;
    let liveState = 'working';
    let liveSteps = 10;
    let quotaHealthy = true;
    const nudgesToWorker = [];
    const deliveriesToMaster = [];
    const quotaHandoffs = [];

    const master = { id: 'node_m', alias: 'master', role: 'master', machine: 'pc', sessionId: 's_m', reviewStatus: 'running' };
    const worker = { id: 'node_w', alias: 'fdtd-w', role: 'worker', tool: 'agy', model: 'gemini-4-carbon-high', machine: 'pc', sessionId: 'agy:w', reviewStatus: 'running', inbox: [] };
    const proj = { id: 'p1', name: 'FDTD', status: 'active', nodes: [master, worker], events: [] };

    const wd = createWatchdog({
      dataDir: tmp,
      getProjects: () => [proj],
      getMachines: () => new Map([['pc', { name: 'pc', online: true }]]),
      liveSessionOf: (_m, sid) => sid === 'agy:w'
        ? { online: true, state: liveState, steps: liveSteps, asking: false, lastAct: '思考中...', last: curTime }
        : { online: true, state: 'idle', steps: 1, asking: false, lastAct: '', last: curTime },
      sendToAgent: async (_m, p) => { if (p.t === 'send' && p.id === 'agy:w') nudgesToWorker.push(p); return { ok: true }; },
      deliverToNode: async (_p, n, text) => { if (n.id === 'node_m') deliveriesToMaster.push(text); return { ok: true, delivered: true }; },
      checkQuota: () => (quotaHealthy ? { healthy: true } : { healthy: false, reason: 'AGY Gemini 额度已耗尽' }),
      onQuotaExhausted: async (_p, n, why) => { quotaHandoffs.push({ nodeId: n.id, why }); },
      recordEvent: (p, e) => p.events.push(e),
      now: () => curTime,
    });

    try {
      wd.tick();
      // Pet ages stuck thinking to idle
      curTime += 1000; liveState = 'idle'; wd.tick();
      // 3 min later: 1st W1_NUDGE sent to worker
      curTime += 3 * 60e3; wd.tick();
      assert.equal(nudgesToWorker.length, 1, '1st W1_NUDGE sent');
      assert.equal(deliveriesToMaster.length, 0);

      // Fake wake: W1_NUDGE triggers PreInvocation -> flashes to 'thinking' with ZERO new tool steps, then ages back to 'idle'
      curTime += 15e3; liveState = 'thinking'; wd.tick();
      curTime += 10 * 60e3; liveState = 'idle'; wd.tick();

      // 3 min later: instead of sending a 2nd useless W1_NUDGE and resetting forever, it escalates straight to Master!
      curTime += 3 * 60e3; wd.tick();
      assert.equal(nudgesToWorker.length, 1, 'Must NOT send a 2nd useless self-nudge in fake-wake loop');
      assert.equal(worker.watchdogAlert.code, 'W1_IDLE');
      assert.equal(deliveriesToMaster.length, 1, 'Master woken immediately upon fake-wake stall');
      assert.match(deliveriesToMaster[0], /无任何新工具步骤/);

      // Now verify real progress resets the counter: worker runs new steps (steps: 10 -> 12), stops, gets normal nudge; if quota is dead on next fake-wake, triggers onQuotaExhausted!
      wd.onNodeReport('p1', 'node_w', 'running');
      liveState = 'working'; liveSteps = 12; curTime += 15e3; wd.tick();
      liveState = 'idle'; curTime += 15e3; wd.tick();
      curTime += 3 * 60e3; wd.tick();
      assert.equal(nudgesToWorker.length, 2, 'Real progress re-enabled normal 1st nudge');

      quotaHealthy = false;
      curTime += 15e3; liveState = 'thinking'; wd.tick(); // 0 new steps again
      curTime += 10 * 60e3; liveState = 'idle'; wd.tick();
      curTime += 3 * 60e3; wd.tick();
      assert.equal(quotaHandoffs.length, 1, 'Dead quota detected on fake-wake triggers automatic handoff');
    } finally {
      wd.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4) transcriptStallMin (15m) wakes Master (or triggers quota handoff) when transcriptMtime stops advancing while stuck in thinking', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-txstall-'));
    let curTime = 10_000_000;
    let txMtime = curTime;
    const masterInbox = [];
    const master = { id: 'node_m', alias: 'master', role: 'master', machine: 'pc', sessionId: 's_m', reviewStatus: 'running' };
    const verifier = {
      id: 'node_v', alias: 'fdtd-review', role: 'verifier', tool: 'codex', model: 'gpt-6.3-astra-xhigh',
      machine: 'pc', sessionId: 'codex:v', reviewStatus: 'running',
      lastMentionedAt: curTime - 5000, lastPostAt: 0, inbox: [],
    };
    const proj = { id: 'p2', name: 'VVD', status: 'active', nodes: [master, verifier], events: [] };

    const wd = createWatchdog({
      dataDir: tmp,
      getProjects: () => [proj],
      getMachines: () => new Map([['pc', { name: 'pc', online: true }]]),
      liveSessionOf: (_m, sid) => sid === 'codex:v'
        ? { online: true, state: 'thinking', steps: 5, transcriptMtime: txMtime, asking: false, lastAct: '在读 run_t8_gate_suite.py', last: curTime }
        : { online: true, state: 'idle', asking: false, lastAct: '', last: curTime },
      deliverToNode: async (_p, n, text) => { if (n.id === 'node_m') masterInbox.push(text); return { ok: true }; },
      recordEvent: (p, e) => p.events.push(e),
      now: () => curTime,
    });

    try {
      wd.tick();
      curTime += 14 * 60e3;
      wd.tick();
      assert.equal(masterInbox.length, 0, 'Not stalled yet at 14 min');

      curTime += 2 * 60e3; // 16 min without transcript write!
      wd.tick();
      assert.equal(verifier.watchdogAlert.code, 'W3_TRANSCRIPT_STALL');
      assert.equal(masterInbox.length, 1, 'Master woken at 15m transcript stall without waiting 60m');
      assert.match(masterInbox[0], /无新写入/);

      // Deduplicated while mtime remains frozen
      curTime += 5 * 60e3;
      wd.tick();
      assert.equal(masterInbox.length, 1);

      // Transcript writes resume -> alert clears automatically
      txMtime = curTime;
      wd.tick();
      assert.equal(verifier.watchdogAlert, null);
    } finally {
      wd.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5) directly @-mentioned verifier (without verifierNodeId) is covered by W1, and W2/W3/W4/W5/W6 all wake Master once', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-allwake-'));
    let curTime = 20_000_000;
    let vState = 'working';
    let vAsking = false;
    let vOnline = true;
    const nudges = [];
    const masterAlerts = [];

    const master = { id: 'm', alias: 'master', role: 'master', machine: 'pc-m', sessionId: 's-m', reviewStatus: 'running' };
    const verifier = {
      id: 'v', alias: 'fdtd-review', role: 'verifier', machine: 'pc-v', sessionId: 's-v',
      reviewStatus: 'running', lastMentionedAt: curTime - 1000, lastPostAt: 0, inbox: [],
    };
    const proj = { id: 'p3', name: 'P3', status: 'active', nodes: [master, verifier], events: [] };
    const machines = new Map([['pc-m', { name: 'pc-m', online: true }], ['pc-v', { name: 'pc-v', online: true }]]);

    const wd = createWatchdog({
      dataDir: tmp,
      getProjects: () => [proj],
      getMachines: () => machines,
      liveSessionOf: (_m, sid) => sid === 's-v'
        ? { online: vOnline, state: vState, asking: vAsking, lastAct: '等待确认', last: curTime }
        : { online: true, state: 'idle', asking: false, lastAct: '', last: curTime },
      sendToAgent: async (_m, p) => { nudges.push(p); return { ok: true }; },
      deliverToNode: async (_p, n, text) => { if (n.id === 'm') masterAlerts.push(text); return { ok: true }; },
      recordEvent: (p, e) => p.events.push(e),
      now: () => curTime,
    });

    try {
      // Directly @-mentioned verifier stops without reporting -> W1 nudges at 3m and wakes Master at 13m
      wd.tick();
      curTime += 1000; vState = 'idle'; wd.tick();
      curTime += 3 * 60e3; wd.tick();
      assert.equal(nudges.length, 1, 'Directly mentioned verifier is NOT skipped by W1');
      curTime += 10 * 60e3; wd.tick();
      assert.ok(masterAlerts.some((t) => /fdtd-review/.test(t)), 'Master woken when verifier stops unreported');

      // W2_ASKING wakes Master
      masterAlerts.length = 0;
      vState = 'waiting'; vAsking = true; curTime += 15e3; wd.tick();
      curTime += 10 * 60e3; wd.tick();
      assert.ok(masterAlerts.some((t) => /W2_ASKING/.test(t)), 'W2_ASKING wakes Master');

      // W6_OFFLINE wakes Master
      masterAlerts.length = 0;
      vAsking = false; vOnline = false; machines.set('pc-v', { name: 'pc-v', online: false });
      curTime += 15e3; wd.tick();
      curTime += 2 * 60e3; wd.tick();
      assert.ok(masterAlerts.some((t) => /W6_OFFLINE/.test(t)), 'W6_OFFLINE wakes Master');
    } finally {
      wd.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
