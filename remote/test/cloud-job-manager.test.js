'use strict';
// Detached Colab & Sugon gateway jobs that outlive `ame-agent` restarts (agent/cloud-job-manager.js +
// agent/cloud-job-runner.js + compute-dispatcher.js), plus shutdown/draining requeue & abort reason diagnostics.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCloudJobManager } = require('../agent/cloud-job-manager');
const { runCloudJob } = require('../agent/cloud-job-runner');
const { createComputeDispatcher } = require('../agent/compute-dispatcher');
const { runColabJob } = require('../agent/colab-runner');
const { createComputeQueue } = require('../server/mesh-compute-queue');
const { createMeshHpc } = require('../server/mesh/hpc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 15000, step = 60) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(step);
  }
  return false;
}

const dirs = [];
function tmpDir(prefix = 'cloud-job-test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) { try { fs.rmSync(dirs.pop(), { recursive: true, force: true }); } catch {} }
});

// Writes a tiny standalone fake runner script that exercises the real detached `runCloudJob` lifecycle
// (spec.json -> runner.json -> heartbeat.json -> cancel.json -> exit.json) without touching real Colab/SSH.
function writeFakeCloudRunner(baseDir) {
  const runnerFile = path.join(baseDir, 'fake-cloud-runner.js');
  const realRunner = path.resolve(__dirname, '../agent/cloud-job-runner.js').replace(/\\/g, '/');
  const script = `'use strict';
const fs = require('fs');
const path = require('path');
const { runCloudJob } = require(${JSON.stringify(realRunner)});
const dir = path.resolve(process.argv[2]);
runCloudJob(dir, {
  cancelPollMs: 50,
  runColabFn: async ({ jobId, command, signal, onHeartbeat, keepSessionOnSuccess, reuseSessionId }) => {
    const mode = String(command || '');
    onHeartbeat({ phase: 'running', gpu: 'T4', sessionId: reuseSessionId || ('sess_' + jobId), memUsedGiB: 2.4, memPeakGiB: 3.1 });
    if (mode.startsWith('sleep:')) {
      const ms = Number(mode.slice(6)) || 800;
      const aborted = await new Promise((resolve) => {
        if (signal && signal.aborted) return resolve(true);
        const t = setTimeout(() => resolve(false), ms);
        if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(true); }, { once: true });
      });
      if (aborted) {
        const reason = (signal && signal.reason) || 'cancelled';
        return {
          ok: false, exitCode: 130, cancelled: reason === 'cancelled', abortReason: reason,
          gpu: 'T4', sessionId: reuseSessionId || ('sess_' + jobId), stopped: true,
          durationMs: 120, tail: 'graceful-stop:' + reason, error: 'Colab 作业已被手动中止并释放运行时',
        };
      }
    }
    return {
      ok: true, exitCode: 0, gpu: 'T4', sessionId: reuseSessionId || ('sess_' + jobId),
      reusedSession: Boolean(reuseSessionId), sessionKept: Boolean(keepSessionOnSuccess),
      stopped: !keepSessionOnSuccess, memPeakGiB: 3.1, durationMs: 250,
      acquireEvents: [{ at: Date.now(), gpu: 'T4', outcome: 'ok', latencyMs: 100 }],
      tail: 'DONE:' + jobId + '|proxy=' + (process.env.COLAB_PROXY || '') + '|fb=' + (process.env.COLAB_CONTROL_FALLBACK_PROXIES || ''),
    };
  },
  runSugonFn: async ({ jobId, command, signal, onHeartbeat }) => {
    onHeartbeat({ slurmJobId: '991234', profileId: 'hf-huatan' });
    const ms = String(command || '').startsWith('sleep:') ? Number(String(command).slice(6)) : 100;
    const aborted = await new Promise((resolve) => {
      if (signal && signal.aborted) return resolve(true);
      const t = setTimeout(() => resolve(false), ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(true); }, { once: true });
    });
    if (aborted) return { ok: false, exitCode: 130, slurmJobId: '991234', profileId: 'hf-huatan', error: '已取消曙光作业', tail: '' };
    return { ok: true, exitCode: 0, slurmJobId: '991234', profileId: 'hf-huatan', durationMs: ms, tail: 'SUGON_OK:' + jobId };
  },
});
`;
  fs.writeFileSync(runnerFile, script, 'utf8');
  return runnerFile;
}

describe('cloud-job-manager & detached Colab/Sugon survival across agent restart', () => {
  it('detached Colab job survives agent shutdown/restart, is adopted by new agent, forwards heartbeats, and reports once', async () => {
    const base = tmpDir();
    const root = path.join(base, 'cloud-jobs');
    const runnerPath = writeFakeCloudRunner(base);

    const sentA = [];
    const dispA = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: (m) => sentA.push(m),
      isOnline: () => true,
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {}, stopTimers: () => {} }),
      createCloudJobs: (o) => createCloudJobManager({ ...o, root, runnerPath, useSystemd: false, autoTimers: false }),
    });

    dispA.runRemoteColab({ jobId: 'qjob_survive1', gpu: 'T4', fallbackGpus: [], command: 'sleep:900', reuseSession: true });
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_survive1', 'heartbeat.json'))), 'runner wrote heartbeat.json');

    // Simulate `ame-agent.service` SIGTERM / fleet restart: shutdownColabJobs MUST NOT kill the detached Colab job!
    await dispA.shutdownColabJobs(1000);
    assert.equal(fs.existsSync(path.join(root, 'qjob_survive1', 'cancel.json')), false, 'agent restart must not cancel detached Colab job');
    assert.equal(sentA.filter((m) => m.t === 'compute-done').length, 0, 'old agent did not report abort');

    // New agent process starts up, adopts the running job, and reconnects
    const sentB = [];
    const watchdogStopped = [];
    let mgrB = null;
    const dispB = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: (m) => sentB.push(m),
      isOnline: () => true,
      idleReuseStopMs: 80,
      stopColab: async (sid) => { watchdogStopped.push(sid); return { stopped: true, stopError: '' }; },
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {}, stopTimers: () => {} }),
      createCloudJobs: (o) => {
        mgrB = createCloudJobManager({ ...o, root, runnerPath, useSystemd: false, autoTimers: false });
        return mgrB;
      },
    });
    assert.equal(mgrB.has('qjob_survive1'), true, 'new agent adopted running Colab job');

    // Re-sending the same jobId must be deduplicated, never started twice
    dispB.runRemoteColab({ jobId: 'qjob_survive1', gpu: 'T4', command: 'should-not-run' });

    // Reconnect immediately re-heartbeats adopted job with sessionId/gpu
    dispB.resetConnection();
    const hb = sentB.find((m) => m.t === 'compute-heartbeat' && m.jobId === 'qjob_survive1');
    assert.ok(hb, 're-heartbeated adopted job');
    assert.equal(hb.providerType, 'colab');
    assert.equal(hb.colabGpuActive, 'T4');
    assert.equal(hb.colabSessionId, 'sess_qjob_survive1');

    // Wait for detached runner to finish cleanly
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_survive1', 'exit.json'))), 'detached runner wrote exit.json');
    mgrB.tick();
    const doneMsgs = sentB.filter((m) => m.t === 'compute-done' && m.jobId === 'qjob_survive1');
    assert.equal(doneMsgs.length, 1);
    assert.equal(doneMsgs[0].exitCode, 0);
    assert.match(doneMsgs[0].tail, /^DONE:qjob_survive1\|/);
    assert.equal(doneMsgs[0].colab.reusable, true);
    assert.equal(doneMsgs[0].colab.sessionId, 'sess_qjob_survive1');
    assert.equal(Array.isArray(doneMsgs[0].acquireEvents), true);

    // Local idle reuse watchdog arms after adopting completion so reusable session never leaks CCU
    await sleep(140);
    assert.deepEqual(watchdogStopped, ['sess_qjob_survive1']);

    // Duplicate tick does not double-report; third agent does not re-adopt reported job
    mgrB.tick();
    assert.equal(sentB.filter((m) => m.t === 'compute-done').length, 1);
    const mgrC = createCloudJobManager({ sendJSON: () => {}, isOnline: () => true, root, runnerPath, useSystemd: false, autoTimers: false });
    assert.equal(mgrC.has('qjob_survive1'), false);
  });

  it('detached Sugon job also survives agent restart and reports slurmJobId/profileId', async () => {
    const base = tmpDir();
    const root = path.join(base, 'cloud-jobs');
    const runnerPath = writeFakeCloudRunner(base);

    const dispA = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: () => {},
      isOnline: () => true,
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {}, stopTimers: () => {} }),
      createCloudJobs: (o) => createCloudJobManager({ ...o, root, runnerPath, useSystemd: false, autoTimers: false }),
    });
    dispA.runRemoteSugon({ jobId: 'qjob_sug1', command: 'sleep:700', sugonProfile: 'hf-huatan' });
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_sug1', 'heartbeat.json'))));
    await dispA.shutdownColabJobs(1000);

    const sentB = [];
    let mgrB = null;
    const dispB = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: (m) => sentB.push(m),
      isOnline: () => true,
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {}, stopTimers: () => {} }),
      createCloudJobs: (o) => {
        mgrB = createCloudJobManager({ ...o, root, runnerPath, useSystemd: false, autoTimers: false });
        return mgrB;
      },
    });
    assert.equal(mgrB.has('qjob_sug1'), true);
    dispB.resetConnection();
    const hb = sentB.find((m) => m.t === 'compute-heartbeat' && m.jobId === 'qjob_sug1');
    assert.equal(hb.slurmJobId, '991234');
    assert.equal(hb.profileId, 'hf-huatan');

    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_sug1', 'exit.json'))));
    mgrB.tick();
    const done = sentB.find((m) => m.t === 'compute-done' && m.jobId === 'qjob_sug1');
    assert.equal(done.exitCode, 0);
    assert.equal(done.slurmJobId, '991234');
    assert.equal(done.tail, 'SUGON_OK:qjob_sug1');
  });

  it('explicit kill cancels detached Colab runner gracefully via cancel.json and lets cleanup complete', async () => {
    const base = tmpDir();
    const root = path.join(base, 'cloud-jobs');
    const runnerPath = writeFakeCloudRunner(base);
    const sent = [];
    let mgr = null;
    const disp = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: (m) => sent.push(m),
      isOnline: () => true,
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {}, stopTimers: () => {} }),
      createCloudJobs: (o) => {
        mgr = createCloudJobManager({ ...o, root, runnerPath, useSystemd: false, autoTimers: false });
        return mgr;
      },
    });

    disp.runRemoteColab({ jobId: 'qjob_cancel1', gpu: 'T4', command: 'sleep:20000' });
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_cancel1', 'heartbeat.json'))));
    disp.killRemoteColab('qjob_cancel1');

    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_cancel1', 'exit.json')), 10000));
    mgr.tick();
    const done = sent.find((m) => m.t === 'compute-done' && m.jobId === 'qjob_cancel1');
    assert.equal(done.exitCode, 130);
    assert.equal(done.colab.stopped, true);
    assert.equal(done.colab.cancelled, true);
    assert.match(done.tail, /graceful-stop:cancelled/);
  });

  it('on Linux systemd launches detached cloud jobs with KillMode=mixed and TimeoutStopSec=35', () => {
    const root = tmpDir();
    const calls = [];
    const stops = [];
    const mgr = createCloudJobManager({
      root,
      useSystemd: true,
      platform: 'linux',
      autoTimers: false,
      sendJSON: () => {},
      isOnline: () => true,
      execFileSync: (cmd, args) => { calls.push([cmd, args]); return ''; },
      execFile: (cmd, args, opts, cb) => { stops.push([cmd, args]); if (cb) cb(); },
      spawn: () => { throw new Error('must not spawn directly'); },
    });
    const r = mgr.start({ provider: 'colab', jobId: 'qjob_sys1', opts: { command: 'echo hi' } });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'systemd');
    const [cmd, args] = calls[0];
    assert.equal(cmd, 'systemd-run');
    assert.equal(args[args.indexOf('--unit') + 1], 'ame-cloud-qjob_sys1');
    assert.ok(args.includes('--property=KillMode=mixed'));
    assert.ok(args.includes('--property=TimeoutStopSec=35'));

    mgr.kill('qjob_sys1');
    assert.deepEqual(stops[0], ['systemctl', ['--user', 'stop', 'ame-cloud-qjob_sys1']]);
    assert.ok(fs.existsSync(path.join(root, 'qjob_sys1', 'cancel.json')));
  });

  it('if a detached Colab runner crashes without exit.json, manager best-effort stops leaked session from heartbeat.json', async () => {
    const root = tmpDir();
    const dir = path.join(root, 'qjob_crash1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      jobId: 'qjob_crash1', provider: 'colab', mode: 'detached', startedAt: Date.now() - 120000, runnerPid: 2147483,
    }));
    fs.writeFileSync(path.join(dir, 'heartbeat.json'), JSON.stringify({
      at: Date.now() - 90000, phase: 'running', gpu: 'T4', sessionId: 'ame_leaked_sess',
    }));

    const sent = [];
    const stoppedSessions = [];
    const mgr = createCloudJobManager({
      root,
      useSystemd: false,
      autoTimers: false,
      sendJSON: (m) => sent.push(m),
      isOnline: () => true,
      stopColab: async (sid) => { stoppedSessions.push(sid); return { stopped: true, stopError: '' }; },
    });
    mgr.tick();
    assert.ok(await waitFor(() => sent.some((m) => m.t === 'compute-done' && m.jobId === 'qjob_crash1')));
    assert.deepEqual(stoppedSessions, ['ame_leaked_sess']);
    const done = sent.find((m) => m.t === 'compute-done');
    assert.equal(done.exitCode, 1);
    assert.match(done.error, /意外退出.*已自动释放残留运行时/);
  });

  it('propagates agent env (COLAB_PROXY / fallback proxies) into detached transient runner even when child starts with clean env', async () => {
    const base = tmpDir();
    const root = path.join(base, 'cloud-jobs');
    const runnerPath = writeFakeCloudRunner(base);
    const { spawn: realSpawn } = require('child_process');
    const sent = [];

    const mgr = createCloudJobManager({
      root,
      runnerPath,
      useSystemd: false,
      autoTimers: false,
      sendJSON: (m) => sent.push(m),
      isOnline: () => true,
      env: {
        ...process.env,
        COLAB_PROXY: 'http://192.168.114.1:7891',
        COLAB_CONTROL_FALLBACK_PROXIES: 'http://192.168.114.1:7890,http://192.168.114.1:7896',
      },
      // Simulate `systemd-run --user` starting the transient unit WITHOUT ame-agent.service.d/proxy.conf
      spawn: (cmd, args, opts) => {
        const cleanEnv = { ...process.env };
        delete cleanEnv.COLAB_PROXY;
        delete cleanEnv.COLAB_CONTROL_FALLBACK_PROXIES;
        return realSpawn(cmd, args, { ...opts, env: cleanEnv });
      },
    });

    const r = mgr.start({ provider: 'colab', jobId: 'qjob_env1', opts: { command: 'fast' } });
    assert.equal(r.ok, true);
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_env1', 'exit.json'))));
    assert.equal(fs.existsSync(path.join(root, 'qjob_env1', 'spec.json')), false, 'spec.json removed after restoring env');
    mgr.tick();
    const done = sent.find((m) => m.t === 'compute-done' && m.jobId === 'qjob_env1');
    assert.equal(done.exitCode, 0);
    assert.equal(done.tail, 'DONE:qjob_env1|proxy=http://192.168.114.1:7891|fb=http://192.168.114.1:7890,http://192.168.114.1:7896');
  });

  it('standalone cloud-job-runner stays alive across sleepWithSignal acquire backoff (regression for empty-event-loop silent exit)', () => {
    const base = tmpDir();
    const jobDir = path.join(base, 'qjob_backoff1');
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, 'spec.json'), JSON.stringify({
      provider: 'colab',
      jobId: 'qjob_backoff1',
      opts: { command: 'echo ok' },
    }));
    const runnerMod = path.join(__dirname, '..', 'agent', 'cloud-job-runner.js');
    const colabMod = path.join(__dirname, '..', 'agent', 'colab-runner.js');
    const script = `
      const { runCloudJob } = require(${JSON.stringify(runnerMod)});
      const { sleepWithSignal } = require(${JSON.stringify(colabMod)});
      runCloudJob(${JSON.stringify(jobDir)}, {
        cancelPollMs: 0,
        registerSignals: false,
        runColabFn: async ({ signal, onHeartbeat }) => {
          onHeartbeat({ phase: 'acquiring', round: 1, nextWaitMs: 300 });
          await sleepWithSignal(300, signal);
          return { ok: true, exitCode: 0, tail: 'WOKE_UP_ROUND_2' };
        },
      });
    `;
    const r = require('child_process').spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 0, `runner exited with ${r.status}: ${r.stderr}`);
    const ex = JSON.parse(fs.readFileSync(path.join(jobDir, 'exit.json'), 'utf8'));
    assert.equal(ex.ok, true);
    assert.equal(ex.exitCode, 0);
    assert.equal(ex.tail, 'WOKE_UP_ROUND_2');
  });
});

describe('draining socket & compute-rejected requeue (prevents ghost running jobs on agent restart)', () => {
  it('draining gateway requeues next job instead of dispatching into dying socket or failing it, then dispatches on reconnect', () => {
    const dataDir = tmpDir('ame-hpc-drain-');
    const sentOld = [];
    const sentNew = [];
    const oldSock = { readyState: 1, remoteControlAllowed: true, draining: true, send: (s) => sentOld.push(JSON.parse(s)) };
    const machines = new Map([['ubuntu_hpc', { sockets: new Set([oldSock]) }]]);
    const hpc = createMeshHpc({ dataDir, data: { projects: [] }, machines, onChange: () => {} });
    hpc.onColabStatus('ubuntu_hpc', { available: true, balanceCcu: 100, activeRuntimes: 0 });

    // Enqueue while ubuntu_hpc's socket is draining -> must NOT dispatch to oldSock and must NOT fail!
    const enq = hpc.computeQueue.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', command: 'echo next' });
    assert.equal(enq.ok, true);
    assert.equal(sentOld.length, 0, 'must not send colab-exec to draining socket');
    const afterDrain = hpc.computeQueue.list({}).jobs.find((j) => j.id === enq.job.id);
    assert.equal(afterDrain.status, 'queued', 'job stays queued while gateway restarts');
    assert.match(afterDrain.waitReason, /正在重启/);

    // New agent connects -> reconcile dispatches the queued job cleanly onto newSock
    const newSock = { readyState: 1, remoteControlAllowed: true, draining: false, send: (s) => sentNew.push(JSON.parse(s)) };
    machines.get('ubuntu_hpc').sockets.delete(oldSock);
    machines.get('ubuntu_hpc').sockets.add(newSock);
    hpc.computeQueue.reconcile();
    assert.equal(sentNew.length, 1);
    assert.equal(sentNew[0].t, 'colab-exec');
    assert.equal(sentNew[0].jobId, enq.job.id);
    const afterReconnect = hpc.computeQueue.list({}).jobs.find((j) => j.id === enq.job.id);
    assert.equal(afterReconnect.status, 'running');
  });

  it('requeue puts a compute-rejected running job back to queued without losing queue slot', () => {
    const dataDir = tmpDir('ame-q-requeue-');
    const q = createComputeQueue({ dataDir });
    q.registerProvider({ id: 'colab', status: 'active', meta: { machine: 'ubuntu_hpc', available: true } });
    const j1 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', command: 'echo 1' });
    assert.equal(j1.job.status, 'running');
    const r = q.requeue(j1.job.id, 'ubuntu_hpc 正在重启，重连后自动派发');
    assert.equal(r.ok, true);
    assert.equal(r.job.status, 'queued');
    assert.equal(r.job.startedAt, 0);
    assert.equal(r.job.heartbeatAt, 0);
    assert.match(r.job.waitReason, /正在重启/);
  });
});

describe('colab-runner abort reason diagnostics', () => {
  it('distinguishes agent-shutdown, external SIGTERM, and manual cancel in error text and _INCOMPLETE.json', async () => {
    const runWithAbort = async (reason) => {
      const outDir = tmpDir('ame-colab-abort-');
      const ac = new AbortController();
      const res = await runColabJob({
        jobId: 'qjob_ab1',
        gpu: 'T4',
        fallbackGpus: [],
        command: 'echo work',
        downloadPath: '/content/out',
        outputDir: outDir,
        pollIntervalMs: 0,
        nonce: 'ab01',
        signal: ac.signal,
        execFn: async (bin, args) => {
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'exec') {
            if (reason === undefined) ac.abort();
            else ac.abort(reason);
            return { ok: false, code: 1, stdout: '', stderr: '' };
          }
          if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      const marker = JSON.parse(fs.readFileSync(path.join(outDir, '_INCOMPLETE.json'), 'utf8'));
      return { res, marker };
    };

    const rShutdown = await runWithAbort('agent-shutdown');
    assert.match(rShutdown.res.error, /因网关 Agent 关停\/重启被中止/);
    assert.equal(rShutdown.res.cancelled, false);
    assert.equal(rShutdown.res.abortReason, 'agent-shutdown');
    assert.equal(rShutdown.marker.status, 'aborted');
    assert.equal(rShutdown.marker.abortReason, 'agent-shutdown');

    const rSig = await runWithAbort('terminated:SIGTERM');
    assert.match(rSig.res.error, /收到外部终止信号（SIGTERM）/);
    assert.equal(rSig.res.cancelled, false);
    assert.equal(rSig.marker.abortReason, 'terminated:SIGTERM');

    const rManual = await runWithAbort(undefined);
    assert.equal(rManual.res.error, 'Colab 作业已被手动中止并释放运行时');
    assert.equal(rManual.res.cancelled, true);
    assert.equal(rManual.marker.status, 'cancelled');
  });
});
