'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createHpcQueueStallWatch, diagnoseQueueBlock } = require('../server/mesh/hpc-queue-stall');
const { createWatchdog } = require('../server/mesh-watchdog');
const { createBgWatchdog } = require('../server/mesh/watchdog-bg');
const { createMeshStores } = require('../server/mesh/stores');

describe('HPC queue stall alert, W3_SILENT continuous-work anchor, and W1_BG_CHECK managed floor', () => {
  it('alerts once when a local queued job sits >= 15m with no running competing job, and skips normal serial queueing', async () => {
    const t0 = 1_700_000_000_000;
    const worker = { id: 'node_w1', alias: 'mom-perf-audit', role: 'worker', machine: 'huatanshaonian', sessionId: 'codex:s1', archived: false };
    const master = { id: 'node_m', alias: 'master', role: 'master', machine: 'huatanshaonian', sessionId: 'c-m', archived: false };
    const proj = { id: 'proj_1', name: 'VVD', status: 'active', nodes: [master, worker], events: [] };

    let jobs = [
      { id: 'qjob_stuck', projectId: 'proj_1', nodeId: 'node_w1', machine: 'huatanshaonian', resource: 'gpu', status: 'queued', startedAt: 0, createdAt: t0, label: 'MOM-GPU-LU' },
    ];
    const machines = new Map([
      ['huatanshaonian', {
        name: 'huatanshaonian',
        online: true,
        computeProbe: {
          hasGpu: true,
          gpuBusy: true,
          gpus: [{ index: 0, name: 'RTX 5080', memUsedMiB: 9216, memTotalMiB: 16384, utilPct: 14, busy: true, computeProcs: 1, graphicsProcs: 18 }],
        },
      }],
    ]);
    const delivered = [];
    const notified = [];
    const events = [];

    const watch = createHpcQueueStallWatch({
      data: { projects: [proj] },
      machines,
      computeQueue: { list: () => ({ jobs }), healthFor: () => ({ blocked: false }) },
      recordEvent: (_p, e) => events.push(e),
      deliverToNode: async (_p, n, text) => { delivered.push({ to: n.id, text }); return { ok: true }; },
      notify: async (n) => { notified.push(n); return { sent: 1 }; },
    }, { blockMin: 15 });

    // Before 15m -> no alert
    const r0 = await watch.tick(t0 + 10 * 60e3);
    assert.equal(r0.alerted, 0);

    // Normal serial queue (another GPU job is actively running) -> no alert even past 15m
    jobs.push({ id: 'qjob_run', projectId: 'proj_1', machine: 'huatanshaonian', resource: 'gpu', status: 'running', startedAt: t0 + 1000, createdAt: t0 - 1000 });
    const rSerial = await watch.tick(t0 + 20 * 60e3);
    assert.equal(rSerial.alerted, 0);

    // Competing job ends at t0 + 20m: must NOT false-fire during the handoff window (e.g. 5s later)
    jobs = [jobs[0]];
    const rHandoff = await watch.tick(t0 + 20 * 60e3 + 5000);
    assert.equal(rHandoff.alerted, 0);

    // After 15m of true idle blockage since slot freed (t0 + 35m) -> alerts once with exact probe diagnosis
    const r1 = await watch.tick(t0 + 35 * 60e3);
    assert.equal(r1.alerted, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].to, 'node_w1');
    assert.match(delivered[0].text, /GPU0 报 busy/);
    assert.match(delivered[0].text, /计算进程 1\/图形 18/);
    assert.equal(notified.length, 1);
    assert.equal(events[0].kind, 'HPC_QUEUE_BLOCKED');

    // Deduplicated on next tick
    const r2 = await watch.tick(t0 + 40 * 60e3);
    assert.equal(r2.alerted, 0);
    assert.equal(delivered.length, 1);

    // Cleared when job starts or cancels
    jobs = [];
    await watch.tick(t0 + 41 * 60e3);
    assert.equal(watch.warned.size, 0);

    // Offline host diagnosis
    assert.match(diagnoseQueueBlock({ machine: 'dell211', resource: 'gpu' }, { liveMachine: null }), /当前离线/);

    // Real compute-health.js degraded shape ({ degraded, reasons })
    assert.match(
      diagnoseQueueBlock(
        { machine: 'dell97', resource: 'gpu' },
        { liveMachine: { online: true }, health: { degraded: true, reasons: ['少了 1 张卡（应有 2 张，现在 1 张）'] } }
      ),
      /GPU 健康异常被阻断（少了 1 张卡/
    );
  });

  it('monitors local-agent hpc_submit jobs (mode=remote) while skipping cloud providers (colab/sugon)', async () => {
    const t0 = 1_700_000_000_000;
    const master = { id: 'node_m', alias: 'master', role: 'master', machine: 'dell97', sessionId: 'c-m', archived: false };
    const proj = { id: 'proj_1', name: 'CEM', status: 'active', nodes: [master], events: [] };
    const jobs = [
      { id: 'qjob_local_agent', projectId: 'proj_1', machine: 'dell97', resource: 'gpu', mode: 'remote', providerType: 'local-agent', status: 'queued', startedAt: 0, createdAt: t0, label: 'batch-1' },
      { id: 'qjob_colab', projectId: 'proj_1', machine: 'ubuntu_hpc', resource: 'gpu', mode: 'remote', providerType: 'colab', status: 'queued', startedAt: 0, createdAt: t0, label: 'colab-1' },
      { id: 'qjob_sugon', projectId: 'proj_1', machine: 'ubuntu_hpc', resource: 'cpu', mode: 'remote', providerType: 'sugon', status: 'queued', startedAt: 0, createdAt: t0, label: 'sugon-1' },
    ];
    const delivered = [];
    const watch = createHpcQueueStallWatch({
      data: { projects: [proj] },
      machines: new Map([['dell97', { name: 'dell97', online: true, computeProbe: { hasGpu: true, gpus: [] } }]]),
      computeQueue: {
        list: () => ({ jobs }),
        healthFor: () => ({ degraded: true, reasons: ['内核报 Xid 79'], since: t0, expectedGpus: 2 }),
      },
      recordEvent: () => {},
      deliverToNode: async (_p, n, text) => { delivered.push({ to: n.id, text }); return { ok: true }; },
      notify: async () => ({ sent: 1 }),
    }, { blockMin: 15 });

    const r = await watch.tick(t0 + 20 * 60e3);
    assert.equal(r.checked, 1);
    assert.equal(r.alerted, 1);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /GPU 健康异常被阻断（内核报 Xid 79）/);
  });

  it('ignores 3s handoff gap after prior job ends, aggregates 44 queued jobs into 1 alert, ignores queued-cancel endedAt, and re-arms after recovery', async () => {
    const t0 = 1_700_000_000_000;
    const preQueuedAt = t0 - 1626 * 60e3; // submitted yesterday
    const worker = { id: 'node_w1', alias: 'datacat-w', role: 'worker', machine: 'dell211', sessionId: 'c-w', archived: false };
    const master = { id: 'node_m', alias: 'master', role: 'master', machine: 'dell211', sessionId: 'c-m', archived: false };
    const proj = { id: 'proj_1', name: 'CEM', status: 'active', nodes: [master, worker], events: [] };

    const queued44 = Array.from({ length: 44 }, (_, i) => ({
      id: `qjob_q${String(i + 1).padStart(2, '0')}`,
      projectId: 'proj_1',
      nodeId: 'node_w1',
      machine: 'dell211',
      resource: 'gpu',
      mode: 'remote',
      providerType: 'local-agent',
      status: 'queued',
      startedAt: 0,
      createdAt: preQueuedAt + i * 1000,
      label: `CORE_P1_04_${i + 1}`,
    }));
    const prevDone = {
      id: 'qjob_prev',
      projectId: 'proj_1',
      machine: 'dell211',
      resource: 'gpu',
      mode: 'remote',
      providerType: 'local-agent',
      status: 'done',
      startedAt: t0 - 10 * 60e3,
      endedAt: t0 - 2000, // ended 2 seconds ago
    };
    let jobs = [prevDone, ...queued44];
    const events = [];
    const delivered = [];
    const notified = [];

    const watch = createHpcQueueStallWatch({
      data: { projects: [proj] },
      machines: new Map([['dell211', {
        name: 'dell211',
        online: true,
        computeProbe: { hasGpu: true, gpus: [{ index: 0, memUsedMiB: 11571, memTotalMiB: 24576, utilPct: 0, busy: true, computeProcs: 1 }] },
      }]]),
      computeQueue: { list: () => ({ jobs }), healthFor: () => ({ degraded: false, reasons: [] }) },
      recordEvent: (_p, e) => events.push(e),
      deliverToNode: async (_p, n, text) => { delivered.push({ to: n.id, text }); return { ok: true }; },
      notify: async (n) => { notified.push(n); return { sent: 1 }; },
    }, { blockMin: 15 });

    // 1) During the 2s handoff gap right after prevDone exited -> ZERO false alarms!
    const rGap = await watch.tick(t0);
    assert.equal(rGap.checked, 44);
    assert.equal(rGap.alerted, 0);
    assert.equal(notified.length, 0);
    assert.equal(delivered.length, 0);

    // 2) A queued-and-cancelled job (startedAt=0, endedAt recent) must NOT reset the idle-block timer
    jobs.push({
      id: 'qjob_cancelled_queued',
      projectId: 'proj_1',
      machine: 'dell211',
      resource: 'gpu',
      mode: 'remote',
      providerType: 'local-agent',
      status: 'cancelled',
      startedAt: 0,
      endedAt: t0 + 14 * 60e3,
    });

    // 3) Truly blocked for 15m after prevDone.endedAt -> exactly ONE consolidated alert for all 44 jobs, reporting ~15m (not 1626m)
    const rBlocked = await watch.tick(t0 + 15 * 60e3);
    assert.equal(rBlocked.alerted, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.count, 44);
    assert.equal(events[0].payload.waitMin, 15);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /共 44 个/);
    assert.match(delivered[0].text, /15 分钟/);
    assert.doesNotMatch(delivered[0].text, /1626/);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].tag, 'hpc-qblock-dell211-proj_1-gpu');
    assert.match(notified[0].title, /44单/);

    // 4) Adding another queued job while still blocked must NOT fire a second alert
    jobs.push({ ...queued44[0], id: 'qjob_q45', createdAt: t0 + 16 * 60e3, label: 'CORE_P1_04_45' });
    const rDup = await watch.tick(t0 + 18 * 60e3);
    assert.equal(rDup.alerted, 0);
    assert.equal(notified.length, 1);

    // 5) Once a competing GPU job runs again, warned clears and re-arms for future stalls
    const runningNow = { id: 'qjob_q01', projectId: 'proj_1', machine: 'dell211', resource: 'gpu', mode: 'remote', providerType: 'local-agent', status: 'running', startedAt: t0 + 20 * 60e3 };
    jobs = [runningNow, ...queued44.slice(1)];
    await watch.tick(t0 + 20 * 60e3);
    assert.equal(watch.warned.size, 0);

    // Next job finishes at t0 + 30m, then stalls again for 15m -> alerts cleanly a second time
    jobs = [{ ...runningNow, status: 'done', endedAt: t0 + 30 * 60e3 }, ...queued44.slice(1)];
    assert.equal((await watch.tick(t0 + 30 * 60e3 + 3000)).alerted, 0);
    assert.equal((await watch.tick(t0 + 45 * 60e3)).alerted, 1);
    assert.equal(notified.length, 2);
  });

  it('W3_SILENT does NOT false-fire seconds after a long-idle worker wakes up, and still fires after 60m continuous work', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-w3-anchor-'));
    try {
      let curTime = 1_700_000_000_000;
      const worker = { id: 'node_w1', alias: 'mom-perf-audit', role: 'worker', machine: 'pc1', sessionId: 's1', reviewStatus: 'running', archived: false };
      const proj = { id: 'proj_1', name: 'VVD', status: 'active', nodes: [worker] };
      let liveState = 'idle';
      let pendingJob = true;
      const events = [];

      const wd = createWatchdog({
        dataDir: dir,
        getProjects: () => [proj],
        getMachines: () => new Map([['pc1', { online: true }]]),
        liveSessionOf: () => ({ online: true, state: liveState, asking: false, lastAct: 'working', last: curTime }),
        hasPendingJobs: () => pendingJob,
        recordEvent: (_p, e) => events.push(e),
        now: () => curTime,
        startupGraceMs: 0,
        reconnectGraceMs: 0,
      });

      // Worker sits idle waiting on queued job for 7 hours
      wd.tick();
      curTime += 411 * 60e3;
      wd.tick();
      assert.equal(events.some((e) => e.kind === 'W3_SILENT'), false);

      // Job cancels and worker wakes up to working for 2 seconds -> must NOT false-fire W3_SILENT!
      pendingJob = false;
      liveState = 'working';
      curTime += 2000;
      wd.tick();
      assert.equal(events.some((e) => e.kind === 'W3_SILENT'), false);

      // Worker stays continuously working for 61 minutes without report -> W3_SILENT MUST fire
      curTime += 61 * 60e3;
      wd.tick();
      assert.equal(events.some((e) => e.kind === 'W3_SILENT'), true);
      wd.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('W1_BG_CHECK resets bgSince floor after leaving hasManagedJobs so lingering bgStartedAt never instant-fires', () => {
    const t0 = 1_700_000_000_000;
    const worker = { id: 'node_w1', alias: 'aca', role: 'worker', machine: 'pc1', sessionId: 's1', reviewStatus: 'running' };
    const proj = { id: 'proj_1', name: 'VVD', status: 'active', nodes: [worker] };
    const track = { activeAlerts: new Set(), bgSince: 0 };
    const events = [];
    const bgWatch = createBgWatchdog({
      recordEvent: (_p, e) => events.push(e),
      save: () => {},
    });

    // Managed job active for 7h while live.bgStartedAt still points to t0
    const live = { online: true, state: 'idle', bgWaiting: true, bgStartedAt: t0, bgActiveAt: t0, steps: 5 };
    bgWatch.checkNode({ proj, node: worker, live, track, cfg: { bgHangMin: 10 }, curTime: t0 + 411 * 60e3, isIdle: true, hasManagedJobs: true });
    assert.equal(events.length, 0);

    // 2 seconds after managed job cancels -> must NOT instant-fire 411m W1_BG_CHECK!
    bgWatch.checkNode({ proj, node: worker, live, track, cfg: { bgHangMin: 10 }, curTime: t0 + 411 * 60e3 + 2000, isIdle: true, hasManagedJobs: false });
    assert.equal(events.length, 0);

    // After 11 minutes of real post-managed silence -> fires W1_BG_CHECK cleanly
    bgWatch.checkNode({ proj, node: worker, live, track, cfg: { bgHangMin: 10 }, curTime: t0 + 422 * 60e3, isIdle: true, hasManagedJobs: false });
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'W1_BG_CHECK');
  });

  it('stores.listMachineProfiles forwards computeProcs and graphicsProcs from b3286b5 probe', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-stores-gpu-'));
    try {
      const machines = new Map([
        ['huatanshaonian', {
          name: 'huatanshaonian',
          online: true,
          control: true,
          files: true,
          computeProbe: {
            hasGpu: true,
            gpus: [{ index: 0, name: 'RTX 5080', memUsedMiB: 6375, memTotalMiB: 16303, utilPct: 14, busy: false, computeProcs: 0, graphicsProcs: 19 }],
          },
        }],
      ]);
      const stores = createMeshStores({
        dataDir: dir,
        machines,
        computeQueue: {
          topologyFor: () => ({ gpus: [{ index: 0, name: 'RTX 5080', busy: false, numaNode: null }], numaNodes: [] }),
          list: () => ({ jobs: [] }),
          healthFor: () => ({ blocked: false }),
          slotsFor: () => ({ gpu: 1, cpu: 1 }),
          listHealth: () => ({}),
        },
      });
      const row = stores.machinesSummary().find((m) => m.machine === 'huatanshaonian');
      assert.ok(row && row.compute && row.compute.gpus && row.compute.gpus.length === 1);
      assert.equal(row.compute.gpus[0].computeProcs, 0);
      assert.equal(row.compute.gpus[0].graphicsProcs, 19);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
