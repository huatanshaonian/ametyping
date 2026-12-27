'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createMesh } = require('../server/mesh');
const { createWatchdog } = require('../server/mesh-watchdog');
const { createSessionScanner } = require('../agent/session-scanner');
const { createRemoteControl } = require('../../app/remote-control');

describe('Live session truth, noHeadless interactive resume fallback, and W5 waiting-node recovery', () => {
  it('session-scanner marks disk-only sessions absent from petMap as ended when petUp=true, and preserves file state when petUp=false', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-scan-ghost-'));
    try {
      const projDir = path.join(tmp, 'proj-a');
      fs.mkdirSync(projDir, { recursive: true });
      const sid = '11111111-2222-3333-4444-555555555555';
      fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'run' }, timestamp: new Date().toISOString() }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, timestamp: new Date().toISOString() }),
      ].join('\n') + '\n');

      const petMap = new Map();
      let petUp = true;
      const scanner = createSessionScanner({
        projectsDir: tmp,
        idleDropMs: 30 * 60e3,
        petMap,
        isPetUp: () => petUp,
        sendJSON: () => {},
        getBufferedAmount: () => 0,
        isOnline: () => true,
      });
      scanner.scan();

      // 1) Pet is up and session is NOT in petMap -> must report state='ended', via='off'
      const rowGhost = scanner.stateList().find((s) => s.id === sid);
      assert.ok(rowGhost, 'disk-scanned session still listed for transcript viewing');
      assert.equal(rowGhost.state, 'ended');
      assert.equal(rowGhost.via, 'off');

      // 2) Pet is down (monitor-only machine) -> falls back to file-derived 'done'
      petUp = false;
      const rowMonitor = scanner.stateList().find((s) => s.id === sid);
      assert.equal(rowMonitor.state, 'done');

      // 3) Pet is up and session IS in petMap -> reports live pet state
      petUp = true;
      petMap.set(sid, { id: sid, state: 'idle', via: 'terminal', steps: 1, perms: [] });
      const rowLive = scanner.stateList().find((s) => s.id === sid);
      assert.equal(rowLive.state, 'idle');
      assert.equal(rowLive.via, 'terminal');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('liveSessionOf treats explicit via="off" on control=true machines as ended, and deliverToNode falls back to interactive resume on gone=true', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-live-rec-'));
    try {
      const calls = [];
      let returnGoneOnSend = false;
      const sessions = new Map([
        ['agy:10bc84d6-3e1d-4606-ba54-fbcac30e140d', {
          id: 'agy:10bc84d6-3e1d-4606-ba54-fbcac30e140d',
          state: 'done',
          via: 'off', // ghost file-scanner entry from before reboot
          lines: [{ text: 'old reply' }],
          perms: [],
        }],
        ['agy:22222222-3e1d-4606-ba54-fbcac30e140d', {
          id: 'agy:22222222-3e1d-4606-ba54-fbcac30e140d',
          state: 'idle',
          via: 'terminal',
          lines: [{ text: 'alive a moment ago' }],
          perms: [],
        }],
      ]);
      const machines = new Map([['pc-a', { name: 'pc-a', online: true, control: true, sessions }]]);
      const mesh = createMesh({
        dataDir: dir,
        machines,
        dispatchControl: async (m, payload) => {
          calls.push({ m, payload });
          if (payload.t === 'send' && returnGoneOnSend) {
            return { ok: false, gone: true, msg: '目标会话进程已退出，需重新拉起交互终端' };
          }
          return { ok: true };
        },
      });
      try {
        const proj = mesh.saveProject({ name: 'RecoveryProj', workspaces: [{ machine: 'pc-a', path: 'D:\\repo', mode: 'rw' }] }).project;
        const nGhost = mesh.upsertNode(proj.id, {
          machine: 'pc-a', sessionId: 'agy:10bc84d6-3e1d-4606-ba54-fbcac30e140d',
          alias: 'fdtd-w', role: 'worker', tool: 'agy', cwd: 'D:\\repo',
        }).node;
        const nRace = mesh.upsertNode(proj.id, {
          machine: 'pc-a', sessionId: 'agy:22222222-3e1d-4606-ba54-fbcac30e140d',
          alias: 'race-w', role: 'worker', tool: 'agy', cwd: 'D:\\repo',
        }).node;

        // 1) Explicit via='off' on control=true machine is treated as ended -> resumeNodeTerminal reopens window (not alreadyOnline!)
        const resTerm = await mesh.resumeNodeTerminal(proj.id, nGhost.id);
        assert.equal(resTerm.ok, true);
        assert.equal(resTerm.resumed, true);
        assert.ok(calls.some((c) => c.payload.t === 'resume' && c.payload.id === nGhost.sessionId));

        // 2) Sub-second race: session looked live ('terminal') but died right before t:'send' ->
        //    send carries noHeadless:true, agent replies gone:true, delivery immediately falls back to interactive t:'resume' + inbox queue!
        calls.length = 0;
        returnGoneOnSend = true;
        const deliv = await mesh.sendMessage({
          projectId: proj.id, toNodeId: nRace.id, text: '核对 5080 算例状态', _origin: 'ui',
        });
        assert.equal(deliv.ok, true);
        assert.equal(deliv.resumed, true);
        assert.ok(calls.some((c) => c.payload.t === 'send' && c.payload.noHeadless === true));
        assert.ok(calls.some((c) => c.payload.t === 'resume' && c.payload.id === nRace.sessionId));
        const liveRace = mesh.getProject(proj.id).nodes.find((n) => n.id === nRace.id);
        assert.ok(liveRace.inbox.length >= 1, 'message queued in inbox until reopened window is ready');
      } finally {
        mesh.watchdog.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('app/remote-control chatSend honors noHeadless:true by returning gone:true instead of spawning headless -p', async () => {
    const sessions = new Map([
      ['agy:dead-1', { id: 'agy:dead-1', provider: 'agy', rawSession: 'dead-1', state: 'ended', claudePid: null, lines: [] }],
    ]);
    const rc = createRemoteControl({
      sessions,
      permissions: { list: () => [] },
      bridge: { ancestors: async () => [] },
      procAlive: async () => false,
      pushBubble: () => {},
      home: () => os.tmpdir(),
    });
    const r = await rc.chatSend('agy:dead-1', '继续干活', { noHeadless: true });
    assert.equal(r.ok, false);
    assert.equal(r.gone, true);
  });

  it('W5 watches [waiting] workers for unexpected exit, resets waiting->running, reopens window, and enqueues self-check prompt into inbox', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-w5-wait-'));
    try {
      let now = 1000000;
      const resumed = [];
      const proj = {
        id: 'proj_w5w',
        name: 'WaitingW5',
        mode: 'team',
        status: 'active',
        nodes: [
          { id: 'n_m', machine: 'pc-a', sessionId: 'claude:m', role: 'master', alias: 'master', reviewStatus: 'running', inbox: [] },
          { id: 'n_w', machine: 'pc-a', sessionId: 'agy:w', role: 'worker', alias: 'fdtd-w', reviewStatus: 'waiting', waitingUntil: now + 40 * 60e3, inbox: [] },
        ],
        events: [],
      };
      const liveMap = new Map([
        ['pc-a|claude:m', { online: true, state: 'idle', asking: false }],
        ['pc-a|agy:w', { online: true, state: 'idle', asking: false }],
      ]);
      const wd = createWatchdog({
        dataDir: dir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: (m, sid) => liveMap.get(`${m}|${sid}`) || null,
        onResumeNode: async (p, n) => { resumed.push(n.id); return { ok: true }; },
        recordEvent: (p, e) => p.events.push(e),
        save: () => {},
        now: () => now,
        startupGraceMs: 0,
        reconnectGraceMs: 0,
      });
      wd.updateConfig({ exitConfirmSec: 60 });

      // 1) Alive in [waiting] state -> seenActive recorded, zero W1/W5 alerts
      wd.tick();
      assert.equal(proj.nodes[1].reviewStatus, 'waiting');
      assert.equal(proj.nodes[1].watchdogAlert, undefined);

      // 2) Machine reboots -> [waiting] worker transitions to ended well before waitingUntil
      liveMap.set('pc-a|agy:w', { online: true, state: 'ended', asking: false });
      wd.tick();
      now += 65e3;
      wd.tick();
      await new Promise((r) => setTimeout(r, 30));

      assert.deepEqual(resumed, ['n_w']);
      assert.equal(proj.nodes[1].reviewStatus, 'running');
      assert.equal(proj.nodes[1].waitingUntil, 0);
      assert.equal(proj.nodes[1].watchdogAlert && proj.nodes[1].watchdogAlert.code, 'W5_RESTARTED');
      assert.equal(proj.nodes[1].inbox.length, 1);
      assert.match(proj.nodes[1].inbox[0].text, /意外退出.*核对/);

      // 3) Master unexpected exit reopens silently without enqueuing an unsolicited self-check prompt
      liveMap.set('pc-a|claude:m', { online: true, state: 'ended', asking: false });
      wd.tick();
      now += 65e3;
      wd.tick();
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(resumed, ['n_w', 'n_m']);
      assert.equal(proj.nodes[0].inbox.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
