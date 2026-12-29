'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hookRelay = require('../hook-relay');
const { createSessions } = require('../headless/sessions');
const { claudeTailStatusOf } = require('../remote/agent/session-scanner');
const { createTopologyRelay } = require('../remote/server/mesh/topology/relay');
const { createSwarmDelivery } = require('../remote/server/mesh/swarm/delivery');
const { createSwarmEvents } = require('../remote/server/mesh/swarm/events');

describe('session state accuracy & inbox flush across harnesses', () => {
  it('hook-relay distinguishes idle_prompt vs permission_prompt notifications and marks StopFailure', () => {
    assert.equal(hookRelay.mapEvent({
      hook_event_name: 'Notification',
      notification_type: 'idle_prompt',
      message: 'Claude is waiting for your input',
    }), 'idle');
    assert.deepEqual(hookRelay.classifyNotification({
      notification_type: 'idle_prompt',
      message: 'Claude is waiting for your input',
    }), { event: 'idle', asking: false });

    assert.equal(hookRelay.mapEvent({
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    }), 'waiting');
    assert.deepEqual(hookRelay.classifyNotification({
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    }), { event: 'waiting', asking: true });
  });

  it('session state machine guards against out-of-order async hooks, subagent leakage, and swallowed /event/idle', () => {
    const sess = createSessions();

    // 1. Out-of-order PostToolUse (t=1000) arriving after Stop (t=2000) must not revert done -> thinking
    sess.event('message', { session: 's1', eventAt: 900, text: '收到：hi' });
    sess.event('done', { session: 's1', eventAt: 2000, text: '完成了' });
    assert.equal(sess.map.get('s1').state, 'done');
    sess.event('thinking', { session: 's1', hookEvent: 'PostToolUse', eventAt: 1000, text: '在读 a.js' });
    assert.equal(sess.map.get('s1').state, 'done');

    // 2. Background subagent tool event (agentId) must not regress an already finished session back to thinking
    sess.event('thinking', { session: 's1', agentId: 'sub-1', eventAt: 3000, text: '在读 b.js' });
    assert.equal(sess.map.get('s1').state, 'done');

    // 3. Explicit /event/idle (e.g. OpenCode session.idle or Claude idle_prompt) transitions thinking/error/paused -> idle
    sess.event('error', { session: 's2', eventAt: 1000, text: '出错了' });
    assert.equal(sess.map.get('s2').state, 'error');
    sess.event('idle', { session: 's2', forceIdle: true, eventAt: 2000, text: '空闲' });
    assert.equal(sess.map.get('s2').state, 'idle');
    assert.equal(sess.map.get('s2').asking, false);

    // 4. SessionStart must NOT overwrite an already-working session
    sess.event('thinking', { session: 's3', eventAt: 1000, text: '在跑' });
    sess.event('idle', { session: 's3', hookEvent: 'SessionStart', eventAt: 1500 });
    assert.equal(sess.map.get('s3').state, 'thinking');

    // 5. turnEnded: true on error settles directly to idle
    sess.event('error', { session: 's4', turnEnded: true, eventAt: 1000, text: 'API error' });
    assert.equal(sess.map.get('s4').state, 'idle');
  });

  it('claudeTailStatusOf detects Esc user interrupts and turn_duration completions from JSONL', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cl-tail-'));
    try {
      const f = path.join(dir, 'sess.jsonl');
      fs.writeFileSync(f, [
        JSON.stringify({ type: 'user', timestamp: '2026-12-29T06:00:00.000Z', message: { content: '开始' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T06:00:05.000Z', message: { stop_reason: 'tool_use', content: [] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-29T06:00:10.000Z', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
      ].join('\n') + '\n');
      const st1 = claudeTailStatusOf(f);
      assert.equal(st1.turnEnded, true);
      assert.equal(st1.interrupted, true);

      fs.appendFileSync(f, [
        JSON.stringify({ type: 'user', timestamp: '2026-12-29T06:01:00.000Z', message: { content: '继续' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T06:01:05.000Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '好了' }] } }),
        JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: '2026-12-29T06:01:05.100Z' }),
      ].join('\n') + '\n');
      const st2 = claudeTailStatusOf(f);
      assert.equal(st2.turnEnded, true);
      assert.equal(st2.interrupted, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('relay.liveSessionOf respects explicit asking:false even when transcript text mentions 需要确认', () => {
    const machines = new Map([
      ['pc', {
        online: true,
        control: true,
        sessions: new Map([
          ['s1', {
            id: 's1',
            state: 'waiting',
            asking: false,
            via: 'terminal',
            perms: [],
            lines: [{ text: '这一点还需要确认一下再定', t: Date.now(), type: 'assistant' }],
          }],
        ]),
      }],
    ]);
    const relay = createTopologyRelay({ machines });
    const live = relay.liveSessionOf('pc', 's1');
    assert.equal(live.asking, false);
  });

  it('events.onMachineState flushes inbox on paused and non-asking waiting, and re-queues without needsManualWake on busy', async () => {
    const sent = [];
    let sendReply = { ok: true };
    const node = {
      id: 'node_m',
      role: 'master',
      machine: 'pc',
      sessionId: 's1',
      inbox: [{ id: 'msg_1', text: '汇报内容', at: Date.now() }],
    };
    const proj = { id: 'proj_1', name: 'P', nodes: [node] };
    const machines = new Map([['pc', { online: true, sessions: new Map() }]]);
    const ctx = {
      data: { projects: [proj] },
      machines,
      store: { info: () => null },
      pendingSpawns: new Map(),
      save: () => {},
      recordEvent: () => {},
      board: { read: () => ({ entries: [] }), getChannels: () => [] },
      sendToAgent: async (m, payload) => { sent.push({ m, payload }); return sendReply; },
      syncMarksGroup: () => {},
      enrichProject: (p) => p,
      findBySession: (m, sid) => (m === 'pc' && sid === 's1' ? { project: proj, node } : null),
      checkWorkspaceAccess: () => ({ ok: true }),
      liveSessionOf: () => ({ online: true, state: 'paused', asking: false, via: 'terminal' }),
    };
    const delivery = createSwarmDelivery(ctx);
    const events = createSwarmEvents(ctx, { resumingNodes: delivery.resumingNodes, deliverToNode: delivery.deliverToNode });

    // 1. paused state flushes inbox!
    events.onMachineState('pc', [{ id: 's1', state: 'paused', asking: false, perms: [], via: 'terminal' }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.equal(node.inbox.length, 0);

    // 2. non-asking waiting state flushes inbox, and if agent returns busy:true (user typing), re-queues cleanly without needsManualWake
    node.inbox.push({ id: 'msg_2', text: '第二条汇报', at: Date.now() });
    sendReply = { ok: false, busy: true, msg: '检测到输入框有内容' };
    events.onMachineState('pc', [{ id: 's1', state: 'waiting', asking: false, perms: [], via: 'terminal' }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 2);
    assert.equal(node.inbox.length, 1);
    assert.equal(node.inbox[0].needsManualWake, undefined);
  });
});
