'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { inspectTerminalScreen, createDraftGuard } = require('../../app/terminal-input-guard');
const { createRemoteControl } = require('../../app/remote-control');
const { createSwarmDelivery } = require('../server/mesh/swarm/delivery');
const { createSwarmReview } = require('../server/mesh/swarm/review');

const RULE = '─'.repeat(80);

describe('AmeMesh native queue delivery (allowQueueWhileBusy) & urgent interrupt', () => {
  it('terminal-input-guard allows running-state queue send when allowQueueWhileBusy=true, while still blocking menus and protecting user drafts', () => {
    const agyRunning = [
      '⣻ Running command... 4s',
      RULE,
      '>',
      RULE,
      'esc to cancel                                     accept-edits · Gemini Neon · high',
    ].join('\n');

    // Legacy strict mode blocks busy
    const strict = inspectTerminalScreen(agyRunning, 'agy');
    assert.equal(strict.blocked, true);
    assert.equal(strict.isBusy, true);
    assert.equal(strict.reason, 'busy');

    // Native-queue mode allows sending while running when input box is empty
    const queued = inspectTerminalScreen(agyRunning, 'agy', { allowQueueWhileBusy: true });
    assert.equal(queued.blocked, false);
    assert.equal(queued.isBusy, true);
    assert.equal(queued.hasDraft, false);

    // Interactive menu STILL blocks even when allowQueueWhileBusy=true
    const menu = ['Select model:', '❯ 1. Opus', '  2. Sonnet', 'Enter to select · Esc to cancel'].join('\n');
    const rm = inspectTerminalScreen(menu, 'claude', { allowQueueWhileBusy: true });
    assert.equal(rm.blocked, true);
    assert.equal(rm.reason, 'menu');

    // Real user draft while busy is STILL protected by draftGuard
    const busyWithDraft = [
      '* Working…',
      RULE,
      '> 我正在写备注',
      RULE,
      '  ⏵⏵ auto mode on · esc to interrupt',
    ].join('\n');
    const guard = createDraftGuard({ idleMs: 10_000, now: () => 1000 });
    const v = guard.evaluate('s1', {
      text: busyWithDraft,
      cursor: { x: 14, y: 2 },
      dimRows: [false, true, false, true, false],
    }, 'claude', { allowQueueWhileBusy: true });
    assert.equal(v.action, 'defer');
    assert.equal(v.reason, 'typing');
  });

  it('remote-control supports allowQueueWhileBusy and safe Esc interrupt (waits until idle, refuses menus, skips Esc when already idle)', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-int-'));
    try {
      const log = [];
      let screenText = [
        '⣻ Running command... 4s',
        RULE,
        '>',
        RULE,
        'esc to cancel                                     accept-edits · Gemini Neon · high',
      ].join('\n');
      const s = { id: 'agy:11111111-1111-1111-1111-111111111111', rawSession: '11111111-1111-1111-1111-111111111111', provider: 'agy', state: 'thinking', asking: false, lines: [], claudePid: 99, terminal: true };
      const bridge = {
        screenMeta: async () => ({ text: screenText, cursor: { x: 2, y: 2 }, dimRows: [false, true, false, true, false] }),
        screen: async () => screenText,
        key: async (pid, k) => {
          log.push(['key', pid, k]);
          if (k === 'esc') {
            screenText = [
              '已取消。',
              RULE,
              '>',
              RULE,
              '? for shortcuts                                   accept-edits · Gemini Neon · high',
            ].join('\n');
          }
          return { ok: true };
        },
        send: async (pid, t) => { log.push(['send', pid, t]); return { ok: true }; },
        type: async (pid, t) => { log.push(['type', pid, t]); return { ok: true }; },
      };
      const rc = createRemoteControl({
        sessions: new Map([[s.id, s]]),
        permissions: { list: () => [] },
        bridge,
        procAlive: async () => true,
        pushBubble: () => {},
        home: () => home,
      });

      // 1. allowQueueWhileBusy sends straight into running AGY without Esc
      const r1 = await rc.chatSend(s.id, '补充一个参数', { deferIfBusy: true, allowQueueWhileBusy: true });
      assert.equal(r1.ok, true);
      assert.equal(log.some((e) => e[0] === 'key' && e[2] === 'esc'), false);
      assert.ok(log.some((e) => e[0] === 'send' && e[2] === '补充一个参数'));

      // 2. interrupt:true sends Esc, waits for esc-to-cancel to disappear, then sends urgent message
      log.length = 0;
      const r2 = await rc.chatSend(s.id, '[紧急插话] 立刻停下！', { interrupt: true });
      assert.equal(r2.ok, true);
      assert.equal(r2.interrupted, true);
      assert.deepEqual(log.slice(0, 2), [['key', 99, 'esc'], ['key', 99, 'clear']]);
      assert.ok(log.some((e) => e[0] === 'send' && e[2] === '[紧急插话] 立刻停下！'));

      // 3. Already idle -> interrupt:true skips Esc and sends directly
      s.state = 'idle';
      log.length = 0;
      const r3 = await rc.chatSend(s.id, '[紧急插话] 直接发', { interrupt: true });
      assert.equal(r3.ok, true);
      assert.equal(r3.interrupted, undefined);
      assert.equal(log.some((e) => e[0] === 'key' && e[2] === 'esc'), false);

      // 4. Open menu -> interrupt:true refuses without pressing Esc
      screenText = 'Select model:\n❯ 1. Opus\n  2. Sonnet\nEnter to select · Esc to cancel';
      log.length = 0;
      const r4 = await rc.chatSend(s.id, '[紧急插话] 别误触菜单', { interrupt: true });
      assert.equal(r4.ok, false);
      assert.equal(r4.busy, true);
      assert.equal(log.length, 0);

      // 5. Codex daemon interrupt calls native /interrupt then text
      const daemonLog = [];
      const cdx = { id: 'codex:t1', rawSession: 't1', provider: 'codex', codexDaemon: true, state: 'thinking', asking: false, lines: [] };
      const rcDaemon = createRemoteControl({
        sessions: new Map([[cdx.id, cdx]]),
        codexControl: async (sid, txt) => { daemonLog.push([sid, txt]); return { ok: true }; },
        permissions: { list: () => [] },
        bridge,
        procAlive: async () => true,
        pushBubble: () => {},
        home: () => home,
      });
      const r5 = await rcDaemon.chatSend(cdx.id, '[紧急插话] 换方案', { interrupt: true });
      assert.equal(r5.ok, true);
      assert.deepEqual(daemonLog, [['t1', '/interrupt'], ['t1', '[紧急插话] 换方案']]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('mesh delivery queues directly to busy workers, coalesces for busy master, and enforces interrupt permissions', async () => {
    const master = { id: 'node_m', alias: 'master', role: 'master', machine: 'pc1', sessionId: 's-m', reviewStatus: 'running', inbox: [] };
    const worker = { id: 'node_w', alias: 'worker1', role: 'worker', machine: 'pc1', sessionId: 's-w', tool: 'claude', reviewStatus: 'running', inbox: [] };
    const proj = { id: 'proj_1', name: 'P', status: 'active', nodes: [master, worker], edges: [] };
    const sent = [];
    let workerLive = { online: true, state: 'thinking', asking: false };
    let masterLive = { online: true, state: 'thinking', asking: false };
    const liveSessionOf = (_m, sid) => (sid === 's-m' ? masterLive : workerLive);

    let boardSeq = 0;
    const ctx = {
      data: { projects: [proj] },
      save: () => {},
      recordEvent: () => {},
      notify: () => {},
      board: { append: (_pid, e) => ({ seq: ++boardSeq, ts: Date.now(), ...e }) },
      sendToAgent: async (m, payload) => {
        sent.push({ m, payload });
        return { ok: true, ...(payload.interrupt ? { interrupted: true } : {}) };
      },
      liveSessionOf,
      resolveCaller: ({ nodeId }) => ({
        project: proj,
        node: proj.nodes.find((n) => n.id === nodeId) || null,
        isUiOrigin: false,
      }),
      findBySession: () => null,
      store: { info: () => null },
      enrichProject: (p) => p,
      isMasterOrUi: () => true,
      assertInFence: () => ({ ok: true }),
      closeNodeForMachine: async () => ({ ok: true, closed: true }),
    };

    const { deliverToNode } = createSwarmDelivery(ctx);
    const { sendMessage } = createSwarmReview(ctx, {
      deliverToNode,
      resumeNodeTerminal: async () => ({ ok: true }),
      boardProxies: () => [],
      parentAccess: () => ({ ok: true }),
      collectPeerBoundaries: () => [],
      postBoard: async () => ({ ok: true }),
      handoffNode: async () => ({ ok: true }),
      closeNodeWindow: async () => ({ closed: true }),
    });

    // 1. Master -> busy Worker (normal): straight to Harness native queue (allowQueueWhileBusy: true)
    const r1 = await sendMessage({ projectId: 'proj_1', fromNodeId: 'node_m', toNodeId: 'node_w', text: '顺便把日志也存下来' });
    assert.equal(r1.ok, true);
    assert.equal(r1.delivered, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.allowQueueWhileBusy, true);
    assert.equal(sent[0].payload.deferIfBusy, true);
    assert.equal(sent[0].payload.interrupt, undefined);

    // 2. Worker -> busy Master (normal): held in Master inbox until idle
    sent.length = 0;
    const r2 = await sendMessage({ projectId: 'proj_1', fromNodeId: 'node_w', toNodeId: 'node_m', text: '阶段进展汇报' });
    assert.equal(r2.ok, true);
    assert.equal(r2.queued, true);
    assert.equal(sent.length, 0);
    assert.equal(master.inbox.length, 1);

    // 3. Master -> busy Worker (interrupt: true): sends interrupt: true with [紧急插话]
    const r3 = await sendMessage({ projectId: 'proj_1', fromNodeId: 'node_m', toNodeId: 'node_w', text: '方向错了立刻停下', interrupt: true });
    assert.equal(r3.ok, true);
    assert.equal(r3.interrupted, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.interrupt, true);
    assert.equal(sent[0].payload.deferIfBusy, false);
    assert.match(sent[0].payload.text, /\[紧急插话\]/);

    // 4. Worker -> Master (interrupt: true): forbidden!
    const r4 = await sendMessage({ projectId: 'proj_1', fromNodeId: 'node_w', toNodeId: 'node_m', text: '反向打断', interrupt: true });
    assert.equal(r4.ok, false);
    assert.equal(r4.forbidden, true);

    // 5. Master -> asking Worker (permission card): held in inbox, never interrupts permission prompt
    workerLive = { online: true, state: 'waiting', asking: true };
    sent.length = 0;
    const r5 = await sendMessage({ projectId: 'proj_1', fromNodeId: 'node_m', toNodeId: 'node_w', text: '先停下', interrupt: true });
    assert.equal(r5.ok, true);
    assert.equal(r5.queued, true);
    assert.equal(sent.length, 0);
  });
});
