'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  DEFAULT_CONFIG,
  loadMeshConfig,
  createWatchdog,
  normalizeErrorSig,
} = require('../server/mesh-watchdog');
const { createMesh } = require('../server/mesh');

describe('mesh-watchdog', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-test-watchdog-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  describe('loadMeshConfig', () => {
    it('creates default config file if not existing', () => {
      const cfgMgr = loadMeshConfig(tmpDir);
      assert.ok(fs.existsSync(cfgMgr.cfgFile));
      const cfg = cfgMgr.getConfig();
      assert.equal(cfg.idleNudgeMin, 3);
      assert.equal(cfg.idleAlertMin, 10);
      assert.equal(cfg.askingAlertMin, 10);
      assert.equal(cfg.silentAlertMin, 60);
      assert.equal(cfg.loopCount, 5);
      assert.equal(cfg.autoRestart, true);
    });

    it('hot-reloads config on external file changes', () => {
      const cfgMgr = loadMeshConfig(tmpDir);
      assert.equal(cfgMgr.getConfig().idleNudgeMin, 3);

      // Externally modify mesh-config.json
      const modified = { ...DEFAULT_CONFIG, idleNudgeMin: 1, idleAlertMin: 5 };
      // Give mtime a clear change
      fs.writeFileSync(cfgMgr.cfgFile, JSON.stringify(modified, null, 2));
      const stat = fs.statSync(cfgMgr.cfgFile);
      fs.utimesSync(cfgMgr.cfgFile, stat.atime, new Date(Date.now() + 2000));

      const reloaded = cfgMgr.getConfig();
      assert.equal(reloaded.idleNudgeMin, 1);
      assert.equal(reloaded.idleAlertMin, 5);
    });

    it('updates config and writes to disk via updateConfig', () => {
      const cfgMgr = loadMeshConfig(tmpDir);
      const res = cfgMgr.updateConfig({ idleNudgeMin: 2, loopCount: 7 });
      assert.equal(res.idleNudgeMin, 2);
      assert.equal(res.loopCount, 7);

      const diskData = JSON.parse(fs.readFileSync(cfgMgr.cfgFile, 'utf8'));
      assert.equal(diskData.idleNudgeMin, 2);
      assert.equal(diskData.loopCount, 7);
    });
  });

  describe('normalizeErrorSig', () => {
    it('normalizes error paths, numbers, and hex addresses', () => {
      const e1 = "Error: ENOENT: no such file, open 'C:\\project\\run_1\\data.csv'";
      const e2 = "Error: ENOENT: no such file, open 'D:\\project\\run_2\\data.csv'";
      assert.equal(normalizeErrorSig(e1), normalizeErrorSig(e2));
      assert.ok(normalizeErrorSig(e1).includes('enoent'));
    });
  });

  describe('Watchdog Rules (W1 - W6)', () => {
    let curTime;
    let now;
    let proj;
    let workerNode;
    let masterNode;
    let liveStateMap;
    let machinesMap;
    let agentMessages;
    let pushNotifs;
    let recordedEvents;
    let watchdog;

    beforeEach(() => {
      curTime = 1000000;
      now = () => curTime;
      agentMessages = [];
      pushNotifs = [];
      recordedEvents = [];

      masterNode = {
        id: 'node-master',
        alias: '主控节点',
        role: 'master',
        machine: 'pc-master',
        sessionId: 'sess-master',
        reviewStatus: 'running',
        inbox: [],
      };

      workerNode = {
        id: 'node-worker',
        alias: '仿真Worker',
        role: 'worker',
        machine: 'pc-worker',
        sessionId: 'sess-worker',
        reviewStatus: 'running',
        goal: '完成FEKO求解',
        inbox: [],
        watchdogAlert: null,
      };

      proj = {
        id: 'proj-1',
        name: '雷达散射截面仿真',
        nodes: [masterNode, workerNode],
        edges: [{ from: 'node-master', to: 'node-worker', type: 'master-worker' }],
        events: [],
      };

      liveStateMap = new Map();
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'idle',
        asking: false,
        lastAct: '等待指令',
        last: curTime,
      });
      liveStateMap.set('pc-master|sess-master', {
        online: true,
        state: 'idle',
        asking: false,
        lastAct: '',
        last: curTime,
      });

      machinesMap = new Map();
      machinesMap.set('pc-worker', { name: 'pc-worker', online: true });
      machinesMap.set('pc-master', { name: 'pc-master', online: true });

      watchdog = createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => machinesMap,
        liveSessionOf: (m, s) => liveStateMap.get(`${m}|${s}`) || null,
        deliverToNode: async (p, node, text) => {
          node.inbox = node.inbox || [];
          node.inbox.push({ text, at: now() });
          return { ok: true };
        },
        sendToAgent: async (machine, payload) => {
          agentMessages.push({ machine, payload });
          return { ok: true };
        },
        recordEvent: (p, evt) => {
          recordedEvents.push(evt);
          p.events = p.events || [];
          p.events.push(evt);
        },
        notify: async (msg) => {
          pushNotifs.push(msg);
          return { sent: 1 };
        },
        save: () => {},
        now: () => curTime,
      });
    });

    it('W1: sends nudge at 3 min idle, alerts + pushes + notifies master at 13 min idle, and clears on report', () => {
      // Initially at t=0
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);
      assert.equal(agentMessages.length, 0);

      // Advance by 3 minutes (180,000 ms)
      curTime += 3 * 60e3;
      watchdog.tick();

      // Nudge should fire
      assert.ok(workerNode.watchdogAlert);
      assert.equal(workerNode.watchdogAlert.code, 'W1_NUDGE');
      assert.equal(agentMessages.length, 1);
      assert.ok(agentMessages[0].payload.text.includes('Watchdog 提醒'));
      assert.equal(pushNotifs.length, 0); // No push on nudge

      // Another tick at 4 min: should not fire another nudge
      curTime += 60e3;
      watchdog.tick();
      assert.equal(agentMessages.length, 1);

      // Advance to 13 minutes total idle (3 + 10 min)
      curTime += 9 * 60e3;
      watchdog.tick();

      // Alert should fire
      assert.equal(workerNode.watchdogAlert.code, 'W1_IDLE');
      assert.equal(pushNotifs.length, 1);
      assert.ok(pushNotifs[0].title.includes('干完未汇报'));
      assert.ok(masterNode.inbox.some((m) => m.text.includes('看门狗告警')));

      // Worker reports done -> alert cleared
      watchdog.onNodeReport('proj-1', 'node-worker', 'done');
      assert.equal(workerNode.watchdogAlert, null);
    });

    it('W2: alerts and pushes phone notification when asking >= 10 min', () => {
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'waiting',
        asking: true,
        lastAct: '等待权限确认',
        last: curTime,
      });

      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // Advance 10 minutes
      curTime += 10 * 60e3;
      watchdog.tick();

      assert.ok(workerNode.watchdogAlert);
      assert.equal(workerNode.watchdogAlert.code, 'W2_ASKING');
      assert.equal(pushNotifs.length, 1);
      assert.ok(pushNotifs[0].title.includes('权限确认超时'));
    });

    it('W3: alerts and pushes phone notification when working silently >= 60 min', () => {
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'working',
        asking: false,
        lastAct: '正在执行数值积分求解...',
        last: curTime,
      });

      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // Advance 59 minutes: no alert
      curTime += 59 * 60e3;
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // Advance 1 more minute (total 60 min)
      curTime += 60e3;
      watchdog.tick();

      assert.ok(workerNode.watchdogAlert);
      assert.equal(workerNode.watchdogAlert.code, 'W3_SILENT');
      assert.equal(pushNotifs.length, 1);
      assert.ok(pushNotifs[0].title.includes('疑似卡住'));
    });

    it('W4: detects repeated error loop (5 times in 10 min), sends nudge and pushes phone', () => {
      // Simulate 5 errors within 10 min
      for (let i = 0; i < 5; i++) {
        curTime += 60e3; // 1 min apart
        liveStateMap.set('pc-worker|sess-worker', {
          online: true,
          state: 'idle',
          asking: false,
          lastAct: `Error: fail to allocate memory in solver thread ${i}`,
          last: curTime,
        });
        watchdog.tick();
      }

      assert.ok(workerNode.watchdogAlert);
      assert.equal(workerNode.watchdogAlert.code, 'W4_LOOP');
      assert.ok(agentMessages.some((m) => m.payload.text.includes('反复出现相同错误')));
      assert.equal(pushNotifs.length, 1);
      assert.ok(pushNotifs[0].title.includes('错误循环告警'));
    });

    it('W5: auto-restarts once on first exit; on second exit within 30 min does not restart and pushes phone', () => {
      // Start in active working state
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'working',
        asking: false,
        lastAct: '运行中',
        last: curTime,
      });
      watchdog.tick();

      // Session suddenly closes unexpectedly to 'history'
      curTime += 60e3;
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'history',
        asking: false,
        lastAct: '（会话已关闭，可唤醒续聊）',
        last: curTime,
      });
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null, 'not counted before exitConfirmSec (60 s)');
      assert.ok(!agentMessages.some((m) => m.payload.t === 'resume'));
      curTime += 60e3;
      watchdog.tick();

      // First exit: the window is reopened (resume, foreground), nothing typed into it, NO phone push
      assert.equal(workerNode.watchdogAlert.code, 'W5_RESTARTED');
      assert.ok(agentMessages.some((m) => m.payload.t === 'resume' && m.payload.id === 'sess-worker'));
      assert.ok(!agentMessages.some((m) => m.payload.t === 'send'), 'no message typed');
      assert.equal(pushNotifs.length, 0);

      // Session came back to life after restart
      curTime += 30e3;
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'working',
        asking: false,
        lastAct: '恢复运行',
        last: curTime,
      });
      watchdog.tick();

      // Second unexpected exit occurs 5 minutes later (well within 30 min restartWindowMin)
      curTime += 5 * 60e3;
      liveStateMap.set('pc-worker|sess-worker', {
        online: true,
        state: 'history',
        asking: false,
        lastAct: '再次退出',
        last: curTime,
      });
      const msgsBefore = agentMessages.length;
      watchdog.tick();
      curTime += 60e3;
      watchdog.tick();

      // Second exit: should NOT auto restart again; MUST push to phone
      assert.equal(workerNode.watchdogAlert.code, 'W5_EXIT');
      assert.equal(agentMessages.length, msgsBefore); // no new restart command sent
      assert.equal(pushNotifs.length, 1);
      assert.ok(pushNotifs[0].title.includes('会话意外退出需人工介入'));
    });

    it('W5: a reopen that does not bring the session back within 2 min is reported as failed', () => {
      liveStateMap.set('pc-worker|sess-worker', { online: true, state: 'working', asking: false, lastAct: '运行中', last: curTime });
      watchdog.tick();
      curTime += 60e3;
      liveStateMap.set('pc-worker|sess-worker', { online: true, state: 'history', asking: false, lastAct: '', last: curTime });
      watchdog.tick();
      curTime += 60e3;
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert.code, 'W5_RESTARTED');
      curTime += 60e3;
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert.code, 'W5_RESTARTED', 'still within the check window');
      curTime += 70e3;
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert.code, 'W5_RESUME_FAILED');
      assert.ok(pushNotifs.some((n) => /重新打开失败/.test(n.title)));
      // it comes back later: the failure alert clears
      liveStateMap.set('pc-worker|sess-worker', { online: true, state: 'idle', asking: false, lastAct: 'ok', last: curTime });
      curTime += 15e3;
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);
    });

    it('W5: a gap shorter than exitConfirmSec (the local pet restarting) is not an exit; a lasting one still is', () => {
      const set = (state) => liveStateMap.set('pc-worker|sess-worker', { online: true, state, asking: false, lastAct: '', last: curTime });
      set('working'); // (working, not idle: 20 min idle would bring W1 into this test)
      watchdog.tick();
      // pet restarted twice, 20 min apart (2026-12-23 field case): each time the session is gone for one or two ticks
      for (let i = 0; i < 2; i += 1) {
        curTime += 15e3; set('history'); watchdog.tick();
        curTime += 15e3; watchdog.tick();
        curTime += 15e3; set('working'); watchdog.tick();
        curTime += 20 * 60e3; watchdog.tick();
      }
      assert.equal(workerNode.watchdogAlert, null);
      assert.ok(!agentMessages.some((m) => m.payload.t === 'resume'), 'no window reopened for a live session');
      assert.ok(!recordedEvents.some((e) => /^W5_/.test(e.kind)));
      assert.equal(pushNotifs.length, 0);
      // a real exit: ended for 60 s
      set('history'); watchdog.tick();
      curTime += 45e3; watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);
      curTime += 15e3; watchdog.tick();
      assert.equal(workerNode.watchdogAlert.code, 'W5_RESTARTED');
    });

    it('W5 false-positive guards: startup/reconnect grace, auto-clear on recovery, and idle master skip', () => {
      // 1) During startup grace (< 45s), closed session must not fire W5
      liveStateMap.set('pc-worker|sess-worker', { online: true, state: 'history', asking: false, lastAct: 'closed', last: curTime });
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // 2) Stale persisted W5_RESTARTED clears automatically once node is active
      workerNode.watchdogAlert = { code: 'W5_RESTARTED', label: '意外退出已自动恢复', at: curTime - 1000 };
      liveStateMap.set('pc-worker|sess-worker', { online: true, state: 'idle', asking: false, lastAct: 'ok', last: curTime });
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // 3) After machine reconnect, within reconnectGraceMs (< 30s), history must not fire W5
      curTime += 60e3;
      machinesMap.set('pc-worker', { name: 'pc-worker', online: false });
      liveStateMap.set('pc-worker|sess-worker', { online: false, state: 'offline', asking: false, lastAct: '', last: curTime });
      watchdog.tick();
      curTime += 10e3;
      machinesMap.set('pc-worker', { name: 'pc-worker', online: true });
      liveStateMap.set('pc-worker|sess-worker', { online: true, state: 'history', asking: false, lastAct: 'reconnecting', last: curTime });
      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // 4) Master node with no active non-master workers does not trigger W5
      workerNode.reviewStatus = 'done';
      workerNode.archived = true;
      const masterNode = {
        id: 'node_m1', role: 'master', alias: '主控', machine: 'pc-master',
        sessionId: 'sess-master', reviewStatus: 'running', archived: false, watchdogAlert: null,
      };
      proj.nodes.push(masterNode);
      machinesMap.set('pc-master', { name: 'pc-master', online: true });
      liveStateMap.set('pc-master|sess-master', { online: true, state: 'history', asking: false, lastAct: 'closed', last: curTime });
      curTime += 60e3;
      watchdog.tick();
      assert.equal(masterNode.watchdogAlert, null);
    });

    it('W6: alerts and pushes phone notification when machine offline >= 2 min', () => {
      machinesMap.set('pc-worker', { name: 'pc-worker', online: false });
      liveStateMap.set('pc-worker|sess-worker', {
        online: false,
        state: 'offline',
        asking: false,
        lastAct: '',
        last: curTime,
      });

      watchdog.tick();
      assert.equal(workerNode.watchdogAlert, null);

      // Advance 2 minutes
      curTime += 2 * 60e3;
      watchdog.tick();

      assert.ok(workerNode.watchdogAlert);
      assert.equal(workerNode.watchdogAlert.code, 'W6_OFFLINE');
      assert.equal(pushNotifs.length, 1);
      assert.ok(pushNotifs[0].title.includes('节点机器离线'));
    });

    it('dismissAlert: clears alert on demand', () => {
      workerNode.watchdogAlert = { code: 'W1_IDLE', label: '干完未汇报', at: curTime };
      const res = watchdog.dismissAlert('proj-1', 'node-worker');
      assert.equal(res.ok, true);
      assert.equal(workerNode.watchdogAlert, null);
    });
  });

  describe('Watchdog Swarm Rules (W7 & W8)', () => {
    it('W7: nudges unanswered @mention up to 2 times, alerts @master + notifies, and clears when replied', async () => {
      let curTime = 2000000;
      const sentMsgs = [];
      const notifs = [];
      const boardPosts = [];

      const masterNode = {
        id: 'node-master',
        alias: 'master',
        role: 'master',
        machine: 'pc-a',
        sessionId: 'sess-master',
        reviewStatus: 'running',
        inbox: [],
      };
      const workerNode = {
        id: 'node-worker',
        alias: 'worker-1',
        role: 'worker',
        machine: 'pc-a',
        sessionId: 'sess-worker',
        reviewStatus: 'running',
        lastMentionedSeq: 5,
        lastMentionedAt: curTime,
        lastPostSeq: 2,
        inbox: [],
        watchdogAlert: null,
      };
      const proj = { id: 'proj-w7', name: 'W7 测试', nodes: [masterNode, workerNode], events: [], tasks: [] };

      const wd = createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: () => ({ online: true, state: 'idle', asking: false, lastAct: '等待中', last: curTime }),
        sendToAgent: async (machine, payload) => { sentMsgs.push({ machine, payload }); return { ok: true }; },
        postBoard: async (d) => { boardPosts.push(d); },
        notify: async (m) => { notifs.push(m); return { sent: 1 }; },
        now: () => curTime,
      });

      // t=0: no nudge yet
      wd.tick();
      assert.equal(sentMsgs.filter((m) => m.payload.text.includes('W7') || m.payload.text.includes('催醒')).length, 0);

      // t=+10 min: nudge 1/2
      curTime += 10 * 60e3;
      wd.tick();
      assert.equal(sentMsgs.filter((m) => m.payload.text.includes('催醒 (1/2)')).length, 1);
      assert.notEqual(workerNode.watchdogAlert && workerNode.watchdogAlert.code, 'W7_UNANSWERED_MENTION');

      // t=+20 min: nudge 2/2
      curTime += 10 * 60e3;
      wd.tick();
      assert.equal(sentMsgs.filter((m) => m.payload.text.includes('催醒 (2/2)')).length, 1);
      assert.notEqual(workerNode.watchdogAlert && workerNode.watchdogAlert.code, 'W7_UNANSWERED_MENTION');

      // t=+30 min: W7_UNANSWERED_MENTION alert + board post @master + phone push
      curTime += 10 * 60e3;
      wd.tick();
      assert.ok(workerNode.watchdogAlert);
      assert.equal(workerNode.watchdogAlert.code, 'W7_UNANSWERED_MENTION');
      assert.equal(notifs.filter((n) => n.title.includes('点名未回帖')).length, 1);
      assert.equal(boardPosts.length, 1);
      assert.equal(boardPosts[0].kind, 'watchdog');
      assert.match(boardPosts[0].text, /@master/);

      // Worker replies on board (lastPostSeq >= lastMentionedSeq) -> alert cleared
      workerNode.lastPostSeq = 6;
      curTime += 15e3;
      wd.tick();
      assert.equal(workerNode.watchdogAlert, null);
    });

    it('W7: does not re-nudge after mesh_board_read (lastReadSeq >= lastMentionedSeq) or across a server restart once worked on', () => {
      let curTime = 2500000;
      const sentMsgs = [];
      let liveState = 'idle';
      const readNode = {
        id: 'node-read',
        alias: 'master-read',
        role: 'master',
        machine: 'pc-a',
        sessionId: 'sess-read',
        reviewStatus: 'running',
        lastMentionedSeq: 495,
        lastMentionedAt: curTime,
        lastPostSeq: 494,
        lastReadSeq: 495,
        inbox: [],
      };
      const workedNode = {
        id: 'node-worked',
        alias: 'master-worked',
        role: 'master',
        machine: 'pc-a',
        sessionId: 'sess-worked',
        reviewStatus: 'running',
        lastMentionedSeq: 495,
        lastMentionedAt: curTime,
        lastPostSeq: 494,
        lastReadSeq: 493,
        inbox: [],
      };
      const proj = { id: 'proj-w7-persist', name: 'W7 持久化测试', nodes: [readNode, workedNode], events: [], tasks: [] };

      const makeWd = () => createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: (m, sid) => ({ online: true, state: sid === 'sess-worked' ? liveState : 'idle', asking: false, lastAct: '', last: curTime }),
        sendToAgent: async (machine, payload) => { sentMsgs.push({ machine, payload }); return { ok: true }; },
        now: () => curTime,
      });

      const wd1 = makeWd();
      wd1.tick();
      // workedNode wakes up and works after @495, then returns to idle without posting
      curTime += 60e3;
      liveState = 'working';
      wd1.tick();
      assert.equal(workedNode.lastWorkAt, curTime);
      curTime += 60e3;
      liveState = 'idle';
      wd1.tick();

      // Simulate NAS server restart: brand new watchdog instance (in-memory tracks reset to 0)
      const wd2 = makeWd();
      wd2.tick();
      curTime += 25 * 60e3;
      wd2.tick();
      assert.equal(sentMsgs.length, 0, 'neither readNode nor restarted workedNode should receive W7 nudge');
    });

    it('W7: triggers onQuotaExhausted immediately when unanswered idle node shows quota/429 error', () => {
      let curTime = 3000000;
      const quotaCalls = [];

      const workerNode = {
        id: 'node-w',
        alias: 'worker-q',
        role: 'worker',
        machine: 'pc-a',
        sessionId: 'sess-w',
        reviewStatus: 'running',
        lastMentionedSeq: 3,
        lastMentionedAt: curTime,
        lastPostSeq: 0,
        inbox: [],
      };
      const proj = { id: 'proj-q', name: 'Quota 测试', nodes: [workerNode], events: [], tasks: [] };

      const wd = createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: () => ({ online: true, state: 'idle', asking: false, lastAct: 'API Error: 429 RESOURCE_EXHAUSTED', last: curTime }),
        onQuotaExhausted: (p, n, reason) => quotaCalls.push({ p, n, reason }),
        now: () => curTime,
      });

      wd.tick();
      assert.equal(quotaCalls.length, 1);
      assert.match(quotaCalls[0].reason, /429 RESOURCE_EXHAUSTED/);

      // Next tick for same seq should not spam onQuotaExhausted
      curTime += 15e3;
      wd.tick();
      assert.equal(quotaCalls.length, 1);
    });

    it('W8: fires W8_SWARM_STALL when tasks are unfinished and all non-master nodes stay idle >= 5 min, clears when working', () => {
      let curTime = 4000000;
      const boardPosts = [];
      const notifs = [];
      let workerState = 'idle';

      const masterNode = { id: 'm1', alias: 'master', role: 'master', machine: 'pc-a', sessionId: 's-m', reviewStatus: 'running' };
      const worker1 = { id: 'w1', alias: 'worker-1', role: 'worker', machine: 'pc-a', sessionId: 's-w1', reviewStatus: 'running' };
      const proj = {
        id: 'proj-w8',
        name: 'W8 停滞测试',
        nodes: [masterNode, worker1],
        tasks: [{ id: 't1', title: '未完成任务', status: 'in_progress' }],
        events: [],
      };

      const wd = createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: (m, s) => ({ online: true, state: s === 's-m' ? 'idle' : workerState, asking: false, lastAct: '', last: curTime }),
        recordEvent: (p, evt) => { p.events = p.events || []; p.events.push(evt); },
        postBoard: async (d) => { boardPosts.push(d); },
        notify: async (m) => { notifs.push(m); return { sent: 1 }; },
        now: () => curTime,
      });

      wd.tick();
      assert.equal(boardPosts.length, 0);

      // Advance 4 min -> not yet
      curTime += 4 * 60e3;
      wd.tick();
      assert.equal(boardPosts.length, 0);

      // Advance 1 more min (total 5 min) -> fires once
      curTime += 60e3;
      wd.tick();
      assert.equal(boardPosts.length, 1);
      assert.equal(boardPosts[0].kind, 'watchdog');
      assert.match(boardPosts[0].text, /@master.*\[W8\]/);
      assert.equal(notifs.length, 1);
      assert.ok(proj.events.some((e) => e.kind === 'W8_SWARM_STALL'));

      // Subsequent tick in same stall episode does not duplicate
      curTime += 60e3;
      wd.tick();
      assert.equal(boardPosts.length, 1);

      // Worker resumes working -> stall episode resets; stalling again with nothing changed is not reported again
      workerState = 'working';
      curTime += 30e3;
      wd.tick();

      workerState = 'idle';
      curTime += 10e3;
      wd.tick();
      curTime += 5 * 60e3;
      wd.tick();
      assert.equal(boardPosts.length, 1, 'same tasks, same nodes, no new post: not reported twice');

      // something changed (a task moved) and it stalls again -> reported
      proj.tasks[0].status = 'blocked';
      workerState = 'working';
      curTime += 30e3;
      wd.tick();
      workerState = 'idle';
      curTime += 10e3;
      wd.tick();
      curTime += 5 * 60e3;
      wd.tick();
      assert.equal(boardPosts.length, 2);
    });
  });

  describe('Trigger Rate-Limiting & Deduplication', () => {
    it('deduplicates identical events within 5 seconds', async () => {
      const mesh = createMesh({
        dataDir: tmpDir,
        machines: new Map(),
      });

      const pRes = mesh.saveProject({ name: '测试去重项目' });
      const projId = pRes.project.id;

      const evtPayload = {
        projectId: projId,
        source: 'run',
        kind: 'exit_ok',
        label: '任务A',
        exitCode: 0,
        durationMs: 1200,
      };

      const r1 = await mesh.emitEvent(evtPayload);
      assert.equal(r1.ok, true);
      assert.equal(r1.deduped, undefined);

      // Second identical event immediately after
      const r2 = await mesh.emitEvent(evtPayload);
      assert.equal(r2.ok, true);
      assert.equal(r2.deduped, true);

      const proj = mesh.getProject(projId);
      assert.equal(proj.events.length, 1);
    });

    it('enforces triggerMaxPerHour rate-limiting on folder triggers', async () => {
      const mesh = createMesh({
        dataDir: tmpDir,
        machines: new Map(),
      });

      const pRes = mesh.saveProject({ name: '测试限频项目' });
      const projId = pRes.project.id;

      const trigRes = mesh.upsertTrigger(projId, {
        type: 'folder',
        machine: 'pc-1',
        path: 'D:\\sim',
        glob: '*.ffe',
        label: '求解监听',
      });
      assert.equal(trigRes.ok, true);
      const trigId = trigRes.trigger.id;

      // Default triggerMaxPerHour is 6
      for (let i = 0; i < 6; i++) {
        const r = await mesh.emitEvent({
          projectId: projId,
          triggerId: trigId,
          source: 'folder',
          kind: 'files_ready',
          machine: 'pc-1',
          path: 'D:\\sim',
          files: [`file_${i}.ffe`],
        });
        assert.equal(r.ok, true, `fire ${i + 1} should succeed`);
      }

      // 7th fire in the same hour should be rate-limited
      const r7 = await mesh.emitEvent({
        projectId: projId,
        triggerId: trigId,
        source: 'folder',
        kind: 'files_ready',
        machine: 'pc-1',
        path: 'D:\\sim',
        files: ['file_overflow.ffe'],
      });
      assert.equal(r7.ok, false);
      assert.ok(r7.msg.includes('每小时上限'));
    });
  });

  describe('Watchdog Pause, Auto-Resume & Master MCP Control', () => {
    it('pauses watchdog, clears existing alerts, skips W1/W6/W8/L3 while paused, and resets timers on resume', () => {
      let curTime = 1_700_000_000_000;
      let l3Called = 0;
      const notifs = [];
      const proj = {
        id: 'proj-pause',
        name: '暂停测试项目',
        deliveryGate: 'L3',
        autoJudgeDone: false,
        tasks: [{ id: 't1', title: '待办任务', status: 'in_progress' }],
        nodes: [
          { id: 'n-master', alias: 'Master', role: 'master', machine: 'pc-a', sessionId: 's-m', reviewStatus: 'running', archived: false, watchdogAlert: null },
          { id: 'n-worker', alias: 'Worker', role: 'worker', machine: 'pc-a', sessionId: 's-w', reviewStatus: 'running', archived: false, watchdogAlert: { code: 'W1_IDLE', label: '干完未汇报', at: curTime - 1000 } },
        ],
        events: [],
      };

      const wd = createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: () => ({ online: true, state: 'idle', asking: false, lastAct: '', last: curTime }),
        recordEvent: (p, evt) => { p.events = p.events || []; p.events.push(evt); },
        notify: async (m) => { notifs.push(m); return { sent: 1 }; },
        onL3Idle: async () => { l3Called += 1; },
        now: () => curTime,
      });

      // Pause clears existing alerts and records WATCHDOG_PAUSED
      const pauseRes = wd.setProjectPaused('proj-pause', true, { reason: '阶段休整', by: 'Master' });
      assert.equal(pauseRes.ok, true);
      assert.equal(pauseRes.watchdogPaused, true);
      assert.equal(pauseRes.clearedAlerts, 1);
      assert.equal(proj.nodes[1].watchdogAlert, null);
      assert.ok(proj.events.some((e) => e.kind === 'WATCHDOG_PAUSED'));

      // Even after 30 minutes of idle, no alerts, no W8, no L3 judge fire while paused
      wd.tick();
      curTime += 30 * 60e3;
      wd.tick();
      assert.equal(proj.nodes[1].watchdogAlert, null);
      assert.equal(notifs.length, 0);
      assert.equal(l3Called, 0);

      // Resume resets timers: immediate tick must not fire stale alerts
      const resumeRes = wd.setProjectPaused('proj-pause', false, { by: 'Master' });
      assert.equal(resumeRes.ok, true);
      assert.equal(resumeRes.watchdogPaused, false);
      assert.ok(proj.events.some((e) => e.kind === 'WATCHDOG_RESUMED'));

      wd.tick();
      assert.equal(proj.nodes[1].watchdogAlert, null);

      // After idleNudgeMin (3 min) post-resume, W1_NUDGE fires normally
      curTime += 3 * 60e3;
      wd.tick();
      assert.ok(proj.nodes[1].watchdogAlert);
      assert.equal(proj.nodes[1].watchdogAlert.code, 'W1_NUDGE');
    });

    it('W8 ignores archived non-master nodes', () => {
      let curTime = 1_700_000_000_000;
      const notifs = [];
      const proj = {
        id: 'proj-arch-w8',
        name: '归档W8项目',
        tasks: [{ id: 't1', title: '遗留任务', status: 'in_progress' }],
        nodes: [
          { id: 'n-master', alias: 'Master', role: 'master', machine: 'pc-a', sessionId: 's-m', reviewStatus: 'running', archived: false, watchdogAlert: null },
          { id: 'n-worker', alias: 'Worker', role: 'worker', machine: 'pc-a', sessionId: 's-w', reviewStatus: 'done', archived: true, watchdogAlert: null },
        ],
        events: [],
      };
      const wd = createWatchdog({
        dataDir: tmpDir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc-a', { name: 'pc-a', online: true }]]),
        liveSessionOf: () => ({ online: true, state: 'idle', asking: false, lastAct: '', last: curTime }),
        notify: async (m) => { notifs.push(m); return { sent: 1 }; },
        now: () => curTime,
      });

      wd.tick();
      curTime += 10 * 60e3;
      wd.tick();
      assert.equal(notifs.length, 0);
    });

    it('keeps paused watchdog paused when external trigger events arrive, records & holds all events, and delivers them together on resume', async () => {
      const delivered = [];
      const machines = new Map([['pc-1', {
        name: 'pc-1',
        online: true,
        control: true,
        files: true,
        sessions: new Map([
          ['sess-master', { id: 'sess-master', state: 'idle', lines: [], perms: [] }],
          ['sess-worker', { id: 'sess-worker', state: 'idle', lines: [], perms: [] }],
        ]),
      }]]);
      const mesh = createMesh({
        dataDir: tmpDir,
        machines,
        dispatchControl: async (m, payload) => {
          delivered.push({ m, payload });
          return { ok: true };
        },
      });
      try {
        const pRes = mesh.saveProject({ name: 'MCP暂停与触发暂存恢复项目' });
        const projId = pRes.project.id;
        const mRes = mesh.upsertNode(projId, { role: 'master', alias: '主控', machine: 'pc-1', sessionId: 'sess-master' });
        const wRes = mesh.upsertNode(projId, { role: 'worker', alias: '工人', machine: 'pc-1', sessionId: 'sess-worker' });
        const masterId = mRes.node.id;
        const workerId = wRes.node.id;

        const callRpc = async (payload) => {
          let sent = null;
          await mesh.fromAgentRpc('pc-1', { t: 'mesh-req', rid: 'r1', ...payload }, {
            send: (str) => { sent = JSON.parse(str); },
          });
          return sent;
        };

        // Worker is rejected from pausing watchdog
        const workerDeny = await callRpc({ op: 'trigger', action: 'watchdog_pause', projectId: projId, fromNodeId: workerId });
        assert.equal(workerDeny.ok, false);
        assert.match(workerDeny.msg, /Master/);

        // Master pauses watchdog
        const masterPause = await callRpc({ op: 'trigger', action: 'watchdog_pause', projectId: projId, fromNodeId: masterId, reason: '等待算例' });
        assert.equal(masterPause.ok, true);
        assert.equal(masterPause.watchdogPaused, true);

        // Status query reports paused
        const st = await callRpc({ op: 'trigger', action: 'watchdog_status', projectId: projId, fromNodeId: masterId });
        assert.equal(st.ok, true);
        assert.equal(st.watchdogPaused, true);
        assert.equal(st.watchdogPauseReason, '等待算例');

        // External events arrive while paused -> MUST stay paused, MUST NOT wake nodes yet, MUST record & hold all events
        const ev1 = await mesh.emitEvent({
          projectId: projId,
          nodeId: masterId,
          source: 'run',
          kind: 'exit_ok',
          label: 'FEKO求解-1',
          exitCode: 0,
          durationMs: 5000,
        });
        const ev2 = await mesh.emitEvent({
          projectId: projId,
          nodeId: masterId,
          source: 'run',
          kind: 'exit_ok',
          label: 'CST求解-2',
          exitCode: 0,
          durationMs: 8000,
        });
        assert.equal(ev1.ok, true);
        assert.equal(ev1.held, true);
        assert.equal(ev2.ok, true);
        assert.equal(ev2.held, true);

        const projDuring = mesh.getProject(projId);
        assert.equal(projDuring.watchdogPaused, true, 'watchdogPaused must NOT be lifted by mesh_run completion');
        assert.equal(delivered.filter((d) => d.payload.t === 'send').length, 0, 'no wake sent during pause');
        assert.equal(projDuring.nodes.find((n) => n.id === masterId).inbox.filter((m) => m.held).length, 2);

        // Explicit resume delivers all accumulated events together without loss
        const resumeRes = await callRpc({ op: 'trigger', action: 'watchdog_resume', projectId: projId, fromNodeId: masterId });
        assert.equal(resumeRes.ok, true);
        assert.equal(resumeRes.watchdogPaused, false);
        await new Promise((r) => setTimeout(r, 30));

        const projAfter = mesh.getProject(projId);
        assert.equal(projAfter.watchdogPaused, false);
        assert.ok(projAfter.events.some((e) => e.kind === 'WATCHDOG_RESUMED'));
        const sends = delivered.filter((d) => d.payload.t === 'send' && d.payload.id === 'sess-master');
        assert.equal(sends.length, 1);
        assert.match(sends[0].payload.text, /共记录 2 条事件/);
        assert.match(sends[0].payload.text, /FEKO求解-1/);
        assert.match(sends[0].payload.text, /CST求解-2/);
      } finally {
        mesh.watchdog.stop();
      }
    });

    it('supports project lifecycle (complete -> retroProfile + skip watchdog + reopen) via Master MCP', async () => {
      let archivedCallbackCount = 0;
      const mesh = createMesh({
        dataDir: tmpDir,
        machines: new Map(),
        onProjectArchived: () => { archivedCallbackCount += 1; },
      });
      try {
        const pRes = mesh.saveProject({ name: '生命周期结项测试' });
        const projId = pRes.project.id;
        const mRes = mesh.upsertNode(projId, { role: 'master', alias: '主控', machine: 'pc-1', sessionId: 'sess-m' });
        const wRes = mesh.upsertNode(projId, { role: 'worker', alias: '执行者', machine: 'pc-1', sessionId: 'sess-w' });
        const vRes = mesh.upsertNode(projId, { role: 'verifier', alias: '验收员', machine: 'pc-1', sessionId: 'sess-v' });
        await mesh.manageTask({ projectId: projId, action: 'add', taskId: 'T1', title: '步骤1', status: 'done' });
        await mesh.manageTask({ projectId: projId, action: 'add', taskId: 'T2', title: '步骤2', blockedBy: ['T1'] });

        const callRpc = async (payload) => {
          let sent = null;
          await mesh.fromAgentRpc('pc-1', { t: 'mesh-req', rid: 'r1', ...payload }, {
            send: (str) => { sent = JSON.parse(str); },
          });
          return sent;
        };

        // Worker cannot complete project
        const deny = await callRpc({ op: 'trigger', action: 'project_complete', projectId: projId, fromNodeId: wRes.node.id });
        assert.equal(deny.ok, false);

        // Master completes project
        const comp = await callRpc({
          op: 'trigger',
          action: 'project_complete',
          projectId: projId,
          fromNodeId: mRes.node.id,
          summary: '完成双频段算例并归档 npz',
        });
        assert.equal(comp.ok, true);
        assert.equal(comp.status, 'completed');
        assert.ok(comp.retroProfile);
        assert.equal(comp.retroProfile.nodeCount, 3);
        assert.equal(comp.retroProfile.taskCount, 2);
        assert.equal(comp.retroProfile.doneTaskCount, 1);
        assert.equal(comp.retroProfile.summary, '完成双频段算例并归档 npz');
        assert.equal(archivedCallbackCount, 1);

        // External event does NOT reopen a completed project
        await mesh.emitEvent({ projectId: projId, source: 'run', kind: 'exit_ok', label: '残留作业', exitCode: 0 });
        assert.equal(mesh.getProject(projId).status, 'completed');

        // Master reopens project
        const reopen = await callRpc({ op: 'trigger', action: 'project_reopen', projectId: projId, fromNodeId: mRes.node.id });
        assert.equal(reopen.ok, true);
        assert.equal(reopen.status, 'active');
        assert.equal(mesh.getProject(projId).status, 'active');
        assert.ok(vRes.node.id);
      } finally {
        mesh.watchdog.stop();
      }
    });

    it('supports sequential task auto-handoff and iterative worker-verifier loop with circuit breaker', async () => {
      const notifs = [];
      const mesh = createMesh({
        dataDir: tmpDir,
        machines: new Map(),
        notify: async (m) => { notifs.push(m); return { sent: 1 }; },
      });
      try {
        const pRes = mesh.saveProject({ name: '接力与迭代闭环测试' });
        const projId = pRes.project.id;
        const mRes = mesh.upsertNode(projId, { role: 'master', alias: 'Master', machine: 'pc-1', sessionId: 's-m' });
        const vRes = mesh.upsertNode(projId, { role: 'verifier', alias: 'Verifier', machine: 'pc-1', sessionId: 's-v' });
        const w1 = mesh.upsertNode(projId, { role: 'worker', alias: 'WorkerA', machine: 'pc-1', sessionId: 's-w1', verifierNodeId: vRes.node.id, maxRejects: 2 });
        const w2 = mesh.upsertNode(projId, { role: 'worker', alias: 'WorkerB', machine: 'pc-1', sessionId: 's-w2' });

        // 1. Sequential handoff: T1 -> T2 (owned by WorkerB)
        await mesh.manageTask({ projectId: projId, action: 'add', taskId: 'T1', title: '生成网格', ownerNodeId: w1.node.id });
        await mesh.manageTask({ projectId: projId, action: 'add', taskId: 'T2', title: '跑求解器', ownerNodeId: w2.node.id, blockedBy: ['T1'], doneWhen: ['输出 npz'] });
        w2.node.reviewStatus = 'done';
        const upd = await mesh.manageTask({ projectId: projId, action: 'update', taskId: 'T1', status: 'done', artifacts: ['/data/mesh.nas'] });
        assert.equal(upd.ok, true);
        assert.equal(upd.unlockedTasks.length, 1);
        assert.equal(upd.unlockedTasks[0].id, 'T2');
        const entriesAfterSeq = mesh.readBoard({ projectId: projId, since: 0, limit: 20 }).entries;
        assert.ok(entriesAfterSeq.some((e) => e.text.includes('流水线自动接力') && e.text.includes('@WorkerB') && e.text.includes('/data/mesh.nas')));
        const w2Live = mesh.getProject(projId).nodes.find((n) => n.id === w2.node.id);
        assert.equal(w2Live.reviewStatus, 'running');

        // 2. Iterative loop: WorkerA reports waiting_review -> routed to Verifier (not Master)
        const rep = await mesh.reportResult({ projectId: projId, fromNodeId: w1.node.id, summary: '初版完成', reviewStatus: 'waiting_review' });
        assert.equal(rep.ok, true);
        assert.match(rep.entry.text, /@Verifier/);
        assert.doesNotMatch(rep.entry.text, /@Master/);

        // Reject 1 & 2 (within maxRejects=2) -> stays running, notifies WorkerA
        const r1 = await mesh.reviewNode({ projectId: projId, nodeId: w1.node.id, action: 'reject', note: '边界条件缺漏', fromNodeId: vRes.node.id });
        assert.equal(r1.ok, true);
        assert.equal(r1.circuitBroken, false);
        assert.equal(r1.rejectCount, 1);
        assert.equal(r1.node.reviewStatus, 'running');

        const r2 = await mesh.reviewNode({ projectId: projId, nodeId: w1.node.id, action: 'reject', note: '残差仍超标', fromNodeId: vRes.node.id });
        assert.equal(r2.ok, true);
        assert.equal(r2.circuitBroken, false);
        assert.equal(r2.rejectCount, 2);

        // Reject 3 (> maxRejects=2) -> triggers circuit breaker, sets blocked, alerts Master
        const r3 = await mesh.reviewNode({ projectId: projId, nodeId: w1.node.id, action: 'reject', note: '仍未收敛', fromNodeId: vRes.node.id });
        assert.equal(r3.ok, true);
        assert.equal(r3.circuitBroken, true);
        assert.equal(r3.node.reviewStatus, 'blocked');
        assert.ok(notifs.some((n) => n.title.includes('迭代熔断')));
        const allEntries = mesh.readBoard({ projectId: projId, since: 0, limit: 50 }).entries;
        assert.ok(allEntries.some((e) => e.text.includes('[迭代熔断]') && e.text.includes('@Master')));

        // Verifier approve notifies Master and resets rejectCount
        const app = await mesh.reviewNode({ projectId: projId, nodeId: w1.node.id, action: 'approve', note: '残差达标', fromNodeId: vRes.node.id });
        assert.equal(app.ok, true);
        assert.equal(app.masterNotified, true);
        assert.equal(mesh.getProject(projId).nodes.find((n) => n.id === w1.node.id).rejectCount, 0);
        assert.ok(mRes.node.id);
      } finally {
        mesh.watchdog.stop();
      }
    });
  });
});
