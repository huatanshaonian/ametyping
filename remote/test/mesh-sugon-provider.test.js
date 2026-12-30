'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  stripClusterBanner,
  parseSugonKeyFilename,
  parseEfileShareLink,
  resolveEfileShareRayfile,
  buildRayfileDownloadPlan,
  parseSinfoPartitions,
  parseSqueueJobs,
  parseSacctFailures,
  parseSbatchJobId,
  buildSbatchScript,
  probeSugonStatus,
  scanSugonFailures,
  updateSugonProfileKey,
  addSugonProfile,
  updateSugonRayfile,
  updateSugonConcurrency,
  runSugonJob,
} = require('../agent/sugon-runner');
const { createSshMux } = require('../agent/sugon-ssh');
const { parseSqueueSnapshot } = require('../agent/sugon-poll');
const { createComputeQueue } = require('../server/mesh-compute-queue');
const { buildHeartbeatMsg } = require('../agent/cloud-job-manager');
const { diagnoseSugonFailure, ruleBasedDiagnose } = require('../server/mesh-sugon-advisor');
const { createHpcTools, TOOLS: HPC_MCP_TOOLS } = require('../server/hpc/mcp');

describe('sugon-runner (Sugon / SCNet HPC provider)', () => {
  it('parses sinfo partitions, squeue jobs, sbatch job id, and generates valid #SBATCH scripts', () => {
    const parts = parseSinfoPartitions('normal*|up|64\ngpu_a100|up|8\n');
    assert.deepEqual(parts.map((p) => p.name), ['normal', 'gpu_a100']);

    const jobs = parseSqueueJobs('12345|RUNNING|normal|cem_mom\n12346|PENDING|gpu_a100|train\n');
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].state, 'RUNNING');
    assert.equal(jobs[1].state, 'PENDING');

    assert.equal(parseSbatchJobId('Submitted batch job 987654\n'), '987654');

    const script = buildSbatchScript({
      jobName: 'cem_sweep',
      partition: 'gpu_a100',
      nodes: 2,
      ntasks: 16,
      gpus: 2,
      walltime: '02:00:00',
      remoteWorkDir: '~/work/j1',
      command: 'python3 solve.py',
    });
    assert.match(script, /#SBATCH -p gpu_a100/);
    assert.match(script, /#SBATCH -N 2/);
    assert.doesNotMatch(script, /^#SBATCH\s+(?:-t|--time)/m);
    assert.match(script, /#SBATCH --gres=gpu:2/);
    assert.match(script, /^#SBATCH -D ~\/work\/j1$/m);
    assert.match(script, /python3 solve\.py/);
  });

  it('uses running heartbeats for soft patrols, excluding pending time and respecting overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-patrol-'));
    try {
      let t = 100000;
      const events = [];
      const q = createComputeQueue({ dataDir: dir, now: () => t, onDispatchRemote() {},
        onJobOvertime: job => events.push(job) });
      const submit = opts => q.enqueue({ machine: 'gw', providerType: 'sugon', mode: 'remote', command: 'solve', ...opts });
      const { job } = submit({});
      const beat = slurmState => q.heartbeat(job.id, buildHeartbeatMsg({ provider: 'sugon', jobId: job.id },
        { slurmState, slurmJobId: '42', maxWalltime: '12:00:00' }));
      beat('PENDING');
      t += 86400000;
      assert.equal(beat('RUNNING').job.maxDurationMin, 720);
      assert.equal(events.length, 0);
      t += 720 * 60000;
      beat('UNKNOWN');
      assert.equal(events.length, 0);
      assert.equal(beat('RUNNING').overtimeNotified, true);
      assert.equal(beat('RUNNING').job.status, 'running');
      assert.equal(events.length, 1);
      assert.equal(events[0].elapsedMs, 720 * 60000);
      t += 720 * 60000;
      beat('RUNNING');
      assert.equal(events.length, 2);
      assert.equal(submit({ walltime: '12:00:00' }).job.maxDurationMin, 720);
      assert.equal(submit({ walltime: '1-02:00:01' }).job.maxDurationMin, 1561);
      assert.equal(submit({ walltime: '12:00:00', maxDurationMin: 42 }).job.maxDurationMin, 42);
      assert.equal(submit({ walltime: '12:60:00' }).ok, false);
      const local = submit({ providerType: 'local-agent', maxDurationMin: 5 }).job;
      t += 300000;
      assert.equal(q.heartbeat(local.id).overtimeNotified, true);
      assert.equal(submit({ providerType: 'local-agent' }).job.maxDurationMin, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wakes the submitting Mesh session without sending a scheduler deadline or cancelling', async () => {
    const { createMesh } = require('../server/mesh');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-wake-'));
    const messages = [], requests = [];
    const ws = { readyState: 1, remoteControlAllowed: true, send: raw => requests.push(JSON.parse(raw)) };
    const sessions = new Map([['sid1', { id: 'sid1', state: 'idle', perms: [] }]]);
    const gateway = { name: 'gw', online: true, control: true, sessions, sockets: new Set([ws]) };
    const mesh = createMesh({ dataDir, machines: new Map([['gw', gateway]]),
      dispatchControl: async (_, msg) => { messages.push(msg); return { ok: true }; } });
    try {
      mesh.onSugonStatus('gw', { available: true, mode: 'ssh' });
      const projectId = mesh.saveProject({ name: 'Patrol' }).project.id;
      const nodeId = mesh.upsertNode(projectId, { role: 'worker', alias: 'w1', machine: 'gw', sessionId: 'sid1', tool: 'claude' }).node.id;
      const hpc = createHpcTools({ mesh });
      const { job } = await hpc.call('hpc_submit', { providerType: 'sugon', projectId, nodeId, command: 'solve', walltime: '12:00:00' });
      assert.equal(requests.find(r => r.t === 'sugon-exec').walltime, undefined);
      const hb = { slurmState: 'RUNNING', slurmJobId: '123', maxWalltime: '24:00:00' };
      const result = mesh.computeQueue.heartbeat(job.id, hb);
      assert.equal(result.job.maxDurationMin, 720);
      result.job.slurmStartedAt -= 720 * 60000;
      assert.equal(mesh.computeQueue.heartbeat(job.id, hb).overtimeNotified, true);
      await new Promise(resolve => setImmediate(resolve));
      const wakes = messages.filter(m => m.t === 'send' && m.id === 'sid1');
      assert.equal(wakes.length, 1);
      assert.match(wakes[0].text, /仍在运行，未中断/);
      assert.match(wakes[0].text, /slurm-123\.out/);
      assert.equal(result.job.status, 'running');
      assert.ok(!requests.some(r => r.t === 'sugon-kill'));
    } finally {
      mesh.watchdog.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('probes SSH+Slurm status and runs upload -> sbatch -> poll -> download lifecycle with scancel on abort', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-ssh-'));
    const cfgFile = path.join(tmp, 'sugon.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      mode: 'ssh',
      sshHost: 'sugon-kunshan',
      defaultPartition: 'kshdnormal',
      remoteWorkDir: '~/ame-hpc',
    }));

    try {
      const probe = await probeSugonStatus({
        configPath: cfgFile,
        execFn: async () => ({
          ok: true,
          stdout: 'kshdnormal*|up|120\nkshdgpu|up|16\n---JOBS---\n5001|RUNNING|kshdnormal|sim1\n5002|PENDING|kshdgpu|sim2\n',
        }),
      });
      assert.equal(probe.available, true);
      assert.equal(probe.mode, 'ssh');
      assert.deepEqual(probe.partitions, ['kshdnormal', 'kshdgpu']);
      assert.equal(probe.runningJobs, 1);
      assert.equal(probe.queuedJobs, 1);

      // Full SSH job lifecycle
      const calls = [];
      let polls = 0;
      const outDir = path.join(tmp, 'nas-out');
      const beats = [];
      const res = await runSugonJob({
        onHeartbeat: hb => beats.push(hb),
        jobId: 'qjob_1',
        label: 'cem-1',
        partition: 'kshdgpu',
        gpus: 1,
        command: 'python3 run.py',
        uploadPaths: ['/tmp/run.py'],
        downloadPath: 'result.npz',
        outputDir: outDir,
        pollIntervalMs: 10,
        pollDir: path.join(tmp, 'poll1'),
        configPath: cfgFile,
        execFn: async (cmd, args) => {
          calls.push([cmd, ...args]);
          const joined = args.join(' ');
          if (joined.includes('mkdir -p')) return { ok: true, stdout: '__AME_WD=/home/u/ame-hpc/qjob_1\n' };
          if (joined.includes('sbatch ')) return { ok: true, stdout: 'Submitted batch job 778899\n' };
          if (joined.includes('squeue -u $USER')) {
            polls += 1;
            return { ok: true, stdout: (polls < 2 ? '778899|RUNNING\n' : '') + '__AME_SQ_RC=0\n' };
          }
          if (joined.includes('sacct -j 778899')) return { ok: true, stdout: 'COMPLETED|0:0\n' };
          if (joined.includes('tail -n')) return { ok: true, stdout: 'RCS converged\n' };
          return { ok: true, stdout: '' };
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.slurmJobId, '778899');
      assert.ok(beats.some(hb => hb.slurmState === 'RUNNING' && hb.maxWalltime === '24:00:00'));
      assert.match(res.tail, /RCS converged/);
      assert.ok(calls.some((c) => (c[0] === 'rsync' || c[0] === 'scp') && c.join(' ').includes('result.npz')));

      // Abort triggers scancel
      const ac = new AbortController();
      const cancelCalls = [];
      const cancelledRes = await runSugonJob({
        jobId: 'qjob_2',
        command: 'sleep 999',
        pollIntervalMs: 10,
        pollDir: path.join(tmp, 'poll2'),
        signal: ac.signal,
        configPath: cfgFile,
        execFn: async (cmd, args) => {
          cancelCalls.push([cmd, ...args]);
          const joined = args.join(' ');
          if (joined.includes('sbatch ')) {
            ac.abort();
            return { ok: true, stdout: 'Submitted batch job 779900\n' };
          }
          return { ok: true, stdout: '' };
        },
      });
      assert.equal(cancelledRes.ok, false);
      assert.equal(cancelledRes.exitCode, 130);
      assert.ok(cancelCalls.some((c) => c.join(' ').includes('scancel 779900')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports Sugon/SCNet OpenAPI v2 token auth, job submission, polling, and queue integration', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-api-'));
    const cfgFile = path.join(tmp, 'sugon.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      mode: 'openapi',
      baseUrl: 'https://api.scnet.cn',
      user: 'tester',
      password: 'secret',
      orgid: 'org1',
      clusterId: 'c1',
      defaultPartition: 'normal',
    }));

    try {
      let pollCount = 0;
      const mockFetch = async (url, opts) => {
        if (url.endsWith('/ac/openapi/v2/tokens')) {
          return { ok: true, status: 200, json: async () => ({ code: '0', data: [{ token: 'tok_xyz', clusterId: 'c1', clusterName: 'Kunshan' }] }) };
        }
        if (opts.method === 'POST' && url.includes('/hpc/openapi/v2/jobs')) {
          assert.equal(JSON.parse(opts.body).walltime, undefined);
          return { ok: true, status: 200, json: async () => ({ code: '0', data: { jobId: 'api_9001' } }) };
        }
        if (opts.method === 'GET' && url.includes('api_9001')) {
          pollCount += 1;
          return { ok: true, status: 200, json: async () => ({ code: '0', data: { jobStatus: pollCount < 2 ? 'RUNNING' : 'COMPLETED' } }) };
        }
        return { ok: true, status: 200, json: async () => ({ code: '0' }) };
      };

      const probe = await probeSugonStatus({ configPath: cfgFile, fetchFn: mockFetch });
      assert.equal(probe.available, true);
      assert.equal(probe.clusterId, 'c1');

      const runRes = await runSugonJob({
        jobId: 'qjob_api',
        command: 'python3 bench.py',
        pollIntervalMs: 10,
        configPath: cfgFile,
        fetchFn: mockFetch,
      });
      assert.equal(runRes.ok, true);
      assert.equal(runRes.slurmJobId, 'api_9001');

      // Queue integration for providerType='sugon'
      const dispatched = [];
      const q = createComputeQueue({
        dataDir: tmp,
        onDispatchRemote: (job) => dispatched.push(job),
      });
      q.registerProvider({ id: 'sugon', name: '曙光超算 (Sugon/SCNet)', status: 'active', meta: { machine: 'ubuntu_hpc', mode: 'openapi' } });
      const enq = q.enqueue({
        machine: 'ubuntu_hpc',
        providerType: 'sugon',
        mode: 'remote',
        resource: 'gpu',
        label: '曙光 MoM 算例',
        command: 'python3 solve.py',
      });
      assert.equal(enq.ok, true);
      assert.equal(enq.granted, true);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].providerType, 'sugon');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never reads a failed poll or a missing sacct as success; cancelled/timeout with ExitCode 0:x fail', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-nofalse-'));
    try {
      const cfgFile = path.join(tmp, 'sugon.json');
      fs.writeFileSync(cfgFile, JSON.stringify({ mode: 'ssh', sshHost: 'sugon-x', remoteWorkDir: '~/jobs' }));
      const run = (name, { squeue, sacct }) => {
        const calls = [];
        let sq = 0, sa = 0;
        return runSugonJob({
          jobId: name, command: 'true', pollIntervalMs: 10, sacctRetries: 3, pollDir: path.join(tmp, 'p-' + name), configPath: cfgFile,
          execFn: async (cmd, args) => {
            const j = args.join(' ');
            calls.push(j);
            if (j.includes('mkdir -p')) return { ok: true, stdout: `__AME_WD=/home/u/jobs/${name}\n` };
            if (j.includes('sbatch ')) return { ok: true, stdout: 'Submitted batch job 4242\n' };
            if (j.includes('squeue -u $USER')) return squeue(sq++);
            if (j.includes('sacct -j 4242')) return sacct(sa++);
            return { ok: true, stdout: '' };
          },
        }).then((res) => ({ res, calls, sq, sa }));
      };
      const gone = { ok: true, stdout: '__AME_SQ_RC=0\n' };
      // ssh down twice, slurmctld error once, then running, then gone: the job keeps waiting through every failure
      const a = await run('a', {
        squeue: (i) => [{ ok: false, stdout: '', stderr: 'Connection timed out' }, { ok: false, stdout: '' },
          { ok: true, stdout: 'slurm_load_jobs error\n__AME_SQ_RC=1\n' }, { ok: true, stdout: '4242|RUNNING\n__AME_SQ_RC=0\n' }][i] || gone,
        sacct: (i) => (i === 0 ? { ok: false, stdout: '' } : { ok: true, stdout: 'COMPLETED|0:0|1G|00:01:00\n' }),
      });
      assert.equal(a.res.ok, true);
      assert.equal(a.sq, 5);
      assert.ok(a.calls.some((c) => c.includes('base64 -d > /home/u/jobs/a/run.sbatch')));
      // sacct never answers: failure with a clear message, not exit 0
      const b = await run('b', { squeue: () => gone, sacct: () => ({ ok: false, stdout: '' }) });
      assert.equal(b.res.ok, false);
      assert.equal(b.res.exitCode, 1);
      assert.match(b.res.error, /没取到最终状态/);
      // still running in sacct right after leaving squeue: wait for the terminal state
      const c = await run('c', { squeue: () => gone, sacct: (i) => ({ ok: true, stdout: i === 0 ? 'COMPLETING|0:0||\n' : 'TIMEOUT|0:15||\n' }) });
      assert.equal(c.res.ok, false);
      assert.notEqual(c.res.exitCode, 0);
      const d = await run('d', { squeue: () => gone, sacct: () => ({ ok: true, stdout: 'CANCELLED by 1001|0:15||\n' }) });
      assert.equal(d.res.ok, false);
      assert.notEqual(d.res.exitCode, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('merges polling per center: concurrent jobs of one center share one squeue per interval', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-merge-'));
    try {
      const cfgFile = path.join(tmp, 'sugon.json');
      fs.writeFileSync(cfgFile, JSON.stringify({ mode: 'ssh', sshHost: 'sugon-x', remoteWorkDir: '/w' }));
      const pollDir = path.join(tmp, 'poll');
      const t0 = Date.now();
      let squeues = 0, nextId = 100;
      const execFn = async (cmd, args) => {
        const j = args.join(' ');
        if (j.includes('mkdir -p')) return { ok: true, stdout: '__AME_WD=/w\n' };
        if (j.includes('sbatch ')) return { ok: true, stdout: `Submitted batch job ${nextId++}\n` };
        if (j.includes('squeue -u $USER')) {
          squeues++;
          await new Promise((r) => setTimeout(r, 20));
          const alive = Date.now() - t0 < 1500 ? '100|RUNNING\n101|RUNNING\n102|PENDING\n' : '';
          return { ok: true, stdout: alive + '__AME_SQ_RC=0\n' };
        }
        if (j.includes('sacct -j')) return { ok: true, stdout: 'COMPLETED|0:0||\n' };
        return { ok: true, stdout: '' };
      };
      const res = await Promise.all([0, 1, 2].map((i) => runSugonJob({ jobId: 'm' + i, command: 'true', pollIntervalMs: 250, pollDir, configPath: cfgFile, execFn })));
      assert.ok(res.every((r) => r.ok), JSON.stringify(res));
      const elapsed = Date.now() - t0;
      // per-job polling would be ~3x; merged it is about one query per interval
      assert.ok(squeues <= Math.ceil(elapsed / 250) + 2, `squeue calls ${squeues} in ${elapsed} ms`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('shares one SSH master per center (own systemd unit) and keeps key checks off the shared connection', async () => {
    const calls = [];
    let live = false;
    const execFn = async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'ssh' && args[0] === '-O') return { ok: live };
      if (cmd === 'ssh' && args[0] === '-G') return { ok: true, stdout: 'user huatan\nhostname hf.example\nport 65062\n' };
      if (cmd === 'systemd-run') { live = true; return { ok: true }; }
      return { ok: true, stdout: '' };
    };
    const mux = createSshMux({ execFn, platform: 'linux' });
    const a1 = await mux.ssh('scnet-hf', 'echo 1');
    assert.deepEqual(a1.slice(-6), ['-o', 'ControlMaster=no', '-o', 'ControlPath=~/.ssh/cm-%r@%h:%p', 'scnet-hf', 'echo 1']);
    const unitCall = calls.find((c) => c.startsWith('systemd-run'));
    assert.match(unitCall, /--unit=ame-sshmux-scnet-hf .*ssh -M -N -f .*ControlPersist=10m scnet-hf$/);
    const n = calls.length;
    await mux.ssh('scnet-hf', 'echo 2');
    assert.equal(calls.length, n, 'a master confirmed in the last 30 s is not re-checked');
    assert.match(await mux.rsyncShell('scnet-hf'), /^ssh -o BatchMode=yes -o ControlMaster=no -o ControlPath=/);
    // off Linux nothing changes
    const plain = createSshMux({ execFn, platform: 'win32' });
    assert.deepEqual(await plain.ssh('h', 'x'), ['-n', '-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', 'h', 'x']);
    // squeue snapshot parser: ok only with ssh ok AND rc marker 0
    assert.equal(parseSqueueSnapshot({ ok: true, stdout: '' }).ok, false);
    assert.equal(parseSqueueSnapshot({ ok: true, stdout: '__AME_SQ_RC=1\n' }).ok, false);
    assert.deepEqual(parseSqueueSnapshot({ ok: true, stdout: 'banner\n7|RUNNING\n8_1|PENDING\n__AME_SQ_RC=0\n' }).states, { 7: 'RUNNING', '8_1': 'PENDING' });
  });

  it('counts sugon slots per center (sugonProfile) and reads maxConcurrent from sugon.json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-conc-'));
    try {
      const cfgFile = path.join(tmp, 'sugon.json');
      fs.writeFileSync(cfgFile, JSON.stringify({
        defaultProfile: 'hf',
        maxConcurrent: 3,
        profiles: [
          { id: 'hf', mode: 'ssh', sshHost: 'sugon-hf' },
          { id: 'ks', mode: 'ssh', sshHost: 'sugon-ks', maxConcurrent: 2 },
          { id: 'xa', mode: 'ssh', sshHost: 'sugon-xa', maxConcurrent: 'bad' },
        ],
      }));
      const probe = await probeSugonStatus({ configPath: cfgFile, execFn: async () => ({ ok: true, stdout: 'normal*|up|1\n---JOBS---\n' }) });
      assert.equal(probe.maxConcurrent, 3);
      assert.deepEqual(probe.profiles.map((p) => [p.id, p.maxConcurrent]), [['hf', undefined], ['ks', 2], ['xa', undefined]]);

      const q = createComputeQueue({ dataDir: tmp, onDispatchRemote: () => {} });
      q.registerProvider({ id: 'sugon', status: 'active', meta: { machine: 'ubuntu_hpc', defaultProfile: 'hf', maxConcurrent: probe.maxConcurrent, profiles: probe.profiles } });
      const sub = (sugonProfile) => q.enqueue({ machine: 'ubuntu_hpc', providerType: 'sugon', mode: 'remote', resource: 'cpu', command: 'true', sugonProfile });
      const res = [sub('hf'), sub(''), sub('hf'), sub('hf'), sub('ks'), sub('ks'), sub('ks'), sub('xa')];
      assert.deepEqual(res.map((r) => r.granted), [true, true, true, false, true, true, false, true]);
      assert.match(res[3].job.waitReason, /曙光 hf 并发槽位已满（运行中 3\/3）/);
      assert.match(res[6].job.waitReason, /曙光 ks 并发槽位已满（运行中 2\/2）/);

      // Without any maxConcurrent each center gets 8 slots, independent of other centers
      const tmp2 = fs.mkdtempSync(path.join(tmp, 'q2-'));
      const q2 = createComputeQueue({ dataDir: tmp2, onDispatchRemote: () => {} });
      q2.registerProvider({ id: 'sugon', status: 'active', meta: { machine: 'ubuntu_hpc', profiles: [{ id: 'a' }, { id: 'b' }] } });
      const granted = { a: 0, b: 0 };
      for (let i = 0; i < 10; i++) for (const p of ['a', 'b']) {
        if (q2.enqueue({ machine: 'ubuntu_hpc', providerType: 'sugon', mode: 'remote', resource: 'cpu', command: 'true', sugonProfile: p }).granted) granted[p]++;
      }
      assert.deepEqual(granted, { a: 8, b: 8 });

      // Panel write path: set default 10, ks 12, clear ks again; bad values are refused and the file stays intact
      const before = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      let w = await updateSugonConcurrency({ configPath: cfgFile, defaultMax: 10, perProfile: { ks: 12, xa: null } });
      assert.equal(w.ok, true);
      let after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(after.maxConcurrent, 10);
      assert.deepEqual(after.profiles.map((p) => p.maxConcurrent), [undefined, 12, undefined]);
      assert.equal(after.profiles[0].sshHost, before.profiles[0].sshHost);
      w = await updateSugonConcurrency({ configPath: cfgFile, defaultMax: null, perProfile: { ks: '' } });
      after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(w.ok, true);
      assert.equal('maxConcurrent' in after, false);
      assert.equal('maxConcurrent' in after.profiles[1], false);
      for (const bad of [{ defaultMax: 1.5 }, { defaultMax: 999 }, { perProfile: { ks: 'x' } }, { perProfile: { nope: 3 } }]) {
        assert.equal((await updateSugonConcurrency({ configPath: cfgFile, ...bad })).ok, false);
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')), after);

      // Single-profile file: the top-level key is the profile's own cap and is not wiped by an empty default
      const single = path.join(tmp, 'single.json');
      fs.writeFileSync(single, JSON.stringify({ mode: 'ssh', sshHost: 'h', maxConcurrent: 5 }));
      assert.equal((await updateSugonConcurrency({ configPath: single, defaultMax: null, perProfile: { default: 6 } })).ok, true);
      assert.equal(JSON.parse(fs.readFileSync(single, 'utf8')).maxConcurrent, 6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports multi-profile probing, banner stripping, rayfile-c 720Mbps download + fallback, and sacct failure scan', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-multi-'));
    const cfgFile = path.join(tmp, 'sugon.json');
    const nowMs = Date.parse('2026-11-26T14:00:00Z');
    fs.writeFileSync(cfgFile, JSON.stringify({
      defaultProfile: 'hf-huatan',
      rayfileBin: '/fake/bin/rayfile-c',
      profiles: [
        {
          id: 'hf-huatan',
          label: '合肥 (huatan)',
          region: '合肥',
          account: 'huatan',
          mode: 'ssh',
          sshHost: 'scnet-huatan-hf',
          defaultPartition: 'hfacnormal04',
          remoteWorkDir: '/public/home/huatan/workspace/ame-jobs',
          keyExpireAt: '2027-02-24 20:35:21',
          rayfile: {
            host: 'hefei03.nscc-hf.cn',
            port: 65012,
            user: 'huatan',
            token: 'tok_ws',
            shareRoot: '/workspace',
            remoteRoot: '/public/home/huatan/workspace',
          },
        },
        {
          id: 'hf-acc',
          label: '合肥 (acc143g266)',
          region: '合肥',
          account: 'acc143g266',
          mode: 'ssh',
          sshHost: 'scnet-acc-hf',
          defaultPartition: 'hfacnormal04',
          remoteWorkDir: '/public/home/acc143g266/TangYC/ame-jobs',
          keyExpireAt: '2026-12-01 16:23:12',
        },
      ],
    }));

    try {
      const cleaned = stripClusterBanner('Currently Loaded Modulefiles:\n  1) compiler/intel/2017.5.239\nhfacnormal04|up|149\n');
      assert.equal(cleaned.trim(), 'hfacnormal04|up|149');

      const probe = await probeSugonStatus({
        configPath: cfgFile,
        nowMs,
        execFn: async () => ({
          ok: true,
          stdout: 'Currently Loaded Modulefiles:\n  1) compiler/intel/2017.5.239\nhfacnormal04|up|149\n---JOBS---\n',
        }),
      });
      assert.equal(probe.available, true);
      assert.equal(probe.onlineCount, 2);
      assert.equal(probe.totalCount, 2);
      assert.equal(probe.expiringKeys.length, 1);
      assert.equal(probe.expiringKeys[0].id, 'hf-acc');

      // Rayfile-c download path construction & execution
      const outDir = path.join(tmp, 'nas-out');
      const rfCalls = [];
      const rfRes = await runSugonJob({
        jobId: 'j_rf',
        profile: 'hf-huatan',
        command: 'python3 sim.py',
        downloadPath: 'result.npz',
        outputDir: outDir,
        pollIntervalMs: 10,
        pollDir: path.join(tmp, 'poll-rf'),
        configPath: cfgFile,
        fsExists: (p) => p === '/fake/bin/rayfile-c',
        execFn: async (cmd, args) => {
          rfCalls.push([cmd, ...args]);
          const joined = args.join(' ');
          if (cmd === '/fake/bin/rayfile-c') return { ok: true, stdout: 'Download file completed', stderr: '' };
          if (joined.includes('mkdir -p')) return { ok: true, stdout: '__AME_WD=/public/home/huatan/workspace/ame-jobs/j_rf\n' };
          if (joined.includes('sbatch ')) return { ok: true, stdout: 'Submitted batch job 555001\n' };
          if (joined.includes('squeue -u $USER')) return { ok: true, stdout: '__AME_SQ_RC=0\n' };
          if (joined.includes('sacct -j 555001')) return { ok: true, stdout: 'COMPLETED|0:0|12G|00:10:00\n' };
          return { ok: true, stdout: '' };
        },
      });
      assert.equal(rfRes.ok, true);
      assert.equal(rfRes.transferMethod, 'rayfile-c');
      const rfCall = rfCalls.find((c) => c[0] === '/fake/bin/rayfile-c');
      assert.ok(rfCall);
      assert.ok(rfCall.includes('/workspace/ame-jobs/j_rf/result.npz'));

      // sacct failure parser & watcher
      const parsedFails = parseSacctFailures('901|cem_mom|hfacnormal04|OUT_OF_MEMORY|0:125|512G|01:02:03|/public/home/huatan/workspace/j1\n901.batch|batch||OUT_OF_MEMORY|0:125|512G|01:02:03|\n');
      assert.equal(parsedFails.length, 1);
      assert.equal(parsedFails[0].state, 'OUT_OF_MEMORY');

      const seen = new Set();
      const alerts = await scanSugonFailures({
        configPath: cfgFile,
        seenFailedIds: seen,
        execFn: async (cmd, args) => {
          const joined = args.join(' ');
          if (joined.includes('sacct -u')) {
            return { ok: true, stdout: '901|cem_mom|hfacnormal04|OUT_OF_MEMORY|0:125|512G|01:02:03|/public/home/huatan/workspace/j1\n' };
          }
          if (joined.includes('tail -n 100')) {
            return { ok: true, stdout: 'slurmstepd: error: Detected 1 oom-kill event(s)\n' };
          }
          return { ok: true, stdout: '' };
        },
      });
      assert.equal(alerts.length, 2);
      assert.match(alerts[0].logTail, /oom-kill/);
      // Second scan deduplicates
      const alerts2 = await scanSugonFailures({ configPath: cfgFile, seenFailedIds: seen, execFn: async () => ({ ok: true, stdout: '901|cem_mom|hfacnormal04|OUT_OF_MEMORY|0:125|512G|01:02:03|/public/home/huatan/workspace/j1\n' }) });
      assert.equal(alerts2.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('diagnoses Sugon failures via keyless pure-API Magpie call with deterministic fallback', async () => {
    const oomRule = ruleBasedDiagnose({ state: 'OUT_OF_MEMORY', maxRss: '512G', logTail: 'oom-kill' });
    assert.match(oomRule.category, /OOM/);

    const fallbackDiag = await diagnoseSugonFailure({
      alert: { profileLabel: '合肥 (huatan)', slurmJobId: '901', state: 'TIMEOUT', elapsed: '04:00:00', logTail: 'DUE TO TIME LIMIT' },
      magpie: null,
    });
    assert.equal(fallbackDiag.viaLlm, false);
    assert.match(fallbackDiag.category, /TIMEOUT/);
    assert.match(fallbackDiag.summaryText, /超算报错诊断/);

    const llmDiag = await diagnoseSugonFailure({
      alert: { profileLabel: '昆山 (acc143g266)', slurmJobId: '902', state: 'FAILED', exitCode: '1:0', logTail: 'CUDA out of memory' },
      magpie: {
        status: () => ({ enabled: true, models: [{ id: 'google/gemini-2.5-flash' }] }),
        run: async ({ model }) => ({
          category: 'GPU 显存不足',
          rootCause: `RTX 4090 24GB 显存耗尽 (${model})`,
          suggestion: '减小 batch 或改用单精度 float32',
        }),
      },
    });
    assert.equal(llmDiag.viaLlm, true);
    assert.equal(llmDiag.provider, 'Magpie API');
    assert.equal(llmDiag.model, 'google/gemini-2.5-flash');
    assert.match(llmDiag.summaryText, /Magpie API/);

    // Google AI Studio takes priority over Magpie when configured in Win98 dataDir
    let magpieCalled = false;
    const gDiag = await diagnoseSugonFailure({
      alert: { profileLabel: '合肥 (huatan)', slurmJobId: '903', state: 'FAILED', exitCode: '139:0', logTail: 'Segmentation fault' },
      googleAiKey: {
        get: () => 'AIzaSyFakeTestKey1234567890',
        models: () => [{ model: 'gemini-2.5-pro' }, { model: 'gemini-2.5-flash' }],
      },
      runGoogleAiFn: async ({ key, model }) => {
        assert.equal(key, 'AIzaSyFakeTestKey1234567890');
        assert.equal(model, 'gemini-2.5-flash');
        return { category: '段错误 (SIGSEGV)', rootCause: '内存越界访问', suggestion: '检查网格数组下标与 ulimit -s' };
      },
      magpie: {
        status: () => ({ enabled: true, models: [{ id: 'claude-sonnet' }] }),
        run: async () => { magpieCalled = true; return {}; },
      },
    });
    assert.equal(gDiag.viaLlm, true);
    assert.equal(gDiag.provider, 'Google AI Studio');
    assert.equal(gDiag.model, 'gemini-2.5-flash');
    assert.equal(magpieCalled, false);
    assert.match(gDiag.summaryText, /Google AI Studio/);
  });

  it('exposes windose-hpc MCP tools for status, submit, jobs, cancel, history, and logs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-hpc-mcp-'));
    try {
      const q = createComputeQueue({ dataDir: tmp, onDispatchRemote: () => {} });
      q.registerProvider({ id: 'sugon', name: '曙光超算', status: 'active', meta: { machine: 'ubuntu_hpc', mode: 'ssh' } });
      const fakeMesh = {
        computeQueue: q,
        machinesSummary: () => [{ machine: 'ubuntu_hpc', online: true, control: true }],
        querySugon: async (op, args) => ({ ok: true, op, args, clusters: [{ profileId: 'hf-huatan', count: 1, jobs: [{ jobId: '29317793' }] }] }),
      };
      const api = createHpcTools({ mesh: fakeMesh });
      assert.equal(HPC_MCP_TOOLS.length, 7);

      const st = await api.call('hpc_status', {});
      assert.equal(st.ok, true);
      assert.equal(st.machines.length, 1);

      const sub = await api.call('hpc_submit', { providerType: 'sugon', sugonProfile: 'hf-huatan', partition: 'hfacnormal04', command: 'python3 solve.py' });
      assert.equal(sub.ok, true);
      const jobs = await api.call('hpc_jobs', { providerType: 'sugon' });
      assert.equal(jobs.total, 1);

      const hist = await api.call('hpc_history', { profile: 'hf-huatan', days: 60 });
      assert.equal(hist.ok, true);
      assert.equal(hist.op, 'history');

      const logRes = await api.call('hpc_logs', { jobId: sub.job.id });
      assert.equal(logRes.ok, true);

      const can = await api.call('hpc_cancel', { jobId: sub.job.id });
      assert.equal(can.ok, true);

      await assert.rejects(() => api.call('hpc_status', { badParam: 1 }), /未知参数/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('updates SSH private key & rayfile token atomically and verifies connectivity', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-key-'));
    const cfgFile = path.join(tmp, 'sugon.json');
    const sshDir = path.join(tmp, 'keys');
    const sshConf = path.join(tmp, 'scnet.conf');
    fs.writeFileSync(cfgFile, JSON.stringify({
      defaultProfile: 'hf-acc',
      profiles: [{
        id: 'hf-acc',
        label: '合肥 · acc143g266',
        mode: 'ssh',
        sshHost: 'scnet-acc-hf',
        defaultPartition: 'hfacnormal04',
        keyExpireAt: '2026-12-01 16:23:12',
        rayfile: { host: 'hefei03.nscc-hf.cn', port: 65012, user: 'acc143g266', token: 'old_tok', shareRoot: '/TangYC', remoteRoot: '/public/home/acc143g266/TangYC' },
      }],
    }));
    fs.writeFileSync(sshConf, 'Host scnet-acc-hf\n  HostName hfeshell.nscc-hf.cn\n  Port 65062\n  User acc143g266\n  IdentityFile ~/.ssh/scnet/old.txt\n');

    try {
      const bad = await updateSugonProfileKey({ profileId: 'hf-acc', keyContent: 'not a pem', configPath: cfgFile, sshDir, sshConfPath: sshConf });
      assert.equal(bad.ok, false);
      assert.match(bad.msg, /PEM/);

      const fakePem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEYDATA\n-----END RSA PRIVATE KEY-----\n';
      const keyCheckArgs = [];
      const okRes = await updateSugonProfileKey({
        profileId: 'hf-acc',
        keyContent: fakePem,
        keyFileName: 'acc143g266_hfeshell.nscc-hf.cn_RsaKeyExpireTime_2027-03-01_10-00-00.txt',
        rayfileToken: 'new_rf_tok',
        configPath: cfgFile,
        sshDir,
        sshConfPath: sshConf,
        execFn: async (_c, args) => { keyCheckArgs.push(args.join(' ')); return { ok: true, stdout: 'AME_KEY_OK\n', stderr: '' }; },
      });
      assert.equal(okRes.ok, true);
      assert.ok(keyCheckArgs.length && keyCheckArgs.every((a) => a.includes('ControlPath=none')), 'key check logs in afresh');
      assert.equal(okRes.keyExpireAt, '2027-03-01 10:00:00');
      assert.match(fs.readFileSync(sshConf, 'utf8'), /RsaKeyExpireTime_2027-03-01_10-00-00\.txt/);
      const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(saved.profiles[0].keyExpireAt, '2027-03-01 10:00:00');
      assert.equal(saved.profiles[0].rayfile.token, 'new_rf_tok');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('distinguishes expired keys and SSH auth failures in probeSugonStatus', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-exp-'));
    const cfgFile = path.join(tmp, 'sugon.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      defaultProfile: 'p-ok',
      profiles: [
        { id: 'p-ok', label: '正常入口', mode: 'ssh', sshHost: 'h-ok', keyExpireAt: '2027-02-24 20:00:00' },
        { id: 'p-soon', label: '快过期入口', mode: 'ssh', sshHost: 'h-soon', keyExpireAt: '2026-12-30 10:00:00' },
        { id: 'p-exp', label: '已过期入口', mode: 'ssh', sshHost: 'h-exp', keyExpireAt: '2026-12-01 16:00:00' },
        { id: 'p-auth', label: '认证失败入口', mode: 'ssh', sshHost: 'h-auth', keyExpireAt: '2027-02-24 20:00:00' },
      ],
    }));

    try {
      const st = await probeSugonStatus({
        configPath: cfgFile,
        nowMs: Date.parse('2026-12-27T12:00:00'),
        execFn: async (_cmd, args) => {
          const host = args[args.length - 2];
          if (host === 'h-auth') {
            return {
              ok: false,
              code: 255,
              stdout: '',
              stderr: '** WARNING: connection is not using a post-quantum key exchange algorithm.\nPermission denied (publickey).\n',
            };
          }
          return { ok: true, code: 0, stdout: 'normal*|up|4\n---JOBS---\n', stderr: '' };
        },
      });
      const byId = new Map(st.profiles.map((p) => [p.id, p]));
      assert.equal(byId.get('p-ok').keyExpired, false);
      assert.equal(byId.get('p-ok').keyExpiringSoon, false);
      assert.equal(byId.get('p-soon').keyExpired, false);
      assert.equal(byId.get('p-soon').keyExpiringSoon, true);
      assert.equal(byId.get('p-exp').keyExpired, true);
      assert.equal(byId.get('p-exp').keyExpiringSoon, true);
      assert.equal(byId.get('p-auth').available, false);
      assert.equal(byId.get('p-auth').keyAuthFailed, true);
      assert.match(byId.get('p-auth').error, /Permission denied/);
      assert.doesNotMatch(byId.get('p-auth').error, /post-quantum/);
      const expItem = st.expiringKeys.find((x) => x.id === 'p-exp');
      assert.equal(expItem.keyExpired, true);
      const soonItem = st.expiringKeys.find((x) => x.id === 'p-soon');
      assert.equal(soonItem.keyExpired, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adds a new Sugon SSH profile, writes key/ssh config/sugon.json, and auto-detects partition', async () => {
    const parsed = parseSugonKeyFilename('huatan_harbin01.hpccube.com_RsaKeyExpireTime_2027-02-24_22-53-32.txt');
    assert.deepEqual(parsed, {
      account: 'huatan',
      hostName: 'harbin01.hpccube.com',
      keyExpireAt: '2027-02-24 22:53:32',
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-add-'));
    const cfgFile = path.join(tmp, 'ame-hpc', 'sugon.json');
    const sshDir = path.join(tmp, 'keys');
    const sshConf = path.join(tmp, 'config.d', 'scnet.conf');
    const sshMain = path.join(tmp, 'config');
    const fakePem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEYDATA\n-----END RSA PRIVATE KEY-----\n';

    try {
      // Reject invalid PEM and unsafe hostname
      const badPem = await addSugonProfile({
        account: 'huatan', hostName: 'harbin01.hpccube.com', port: 65081, keyContent: 'bad',
        configPath: cfgFile, sshDir, sshConfPath: sshConf, sshMainConfigPath: sshMain,
      });
      assert.equal(badPem.ok, false);
      assert.match(badPem.msg, /PEM/);

      const badHost = await addSugonProfile({
        account: 'huatan', hostName: 'bad host\nProxyCommand x', port: 65081, keyContent: fakePem,
        configPath: cfgFile, sshDir, sshConfPath: sshConf, sshMainConfigPath: sshMain,
      });
      assert.equal(badHost.ok, false);

      // Initialize from scratch + parse filename + auto-detect partition
      const addCheckArgs = [];
      const res1 = await addSugonProfile({
        id: 'hrb-huatan',
        label: '哈尔滨 · huatan',
        region: '哈尔滨',
        port: 65081,
        sshHost: 'scnet-huatan-hrb',
        keyContent: fakePem,
        keyFileName: 'huatan_harbin01.hpccube.com_RsaKeyExpireTime_2027-02-24_22-53-32.txt',
        configPath: cfgFile,
        sshDir,
        sshConfPath: sshConf,
        sshMainConfigPath: sshMain,
        execFn: async (_c, args) => { addCheckArgs.push(args.join(' ')); return { ok: true, stdout: 'AME_KEY_OK\nhebhcnormal01*\n', stderr: '' }; },
      });
      assert.equal(res1.ok, true);
      assert.ok(addCheckArgs.length && addCheckArgs.every((a) => a.includes('ControlPath=none')), 'new-profile check logs in afresh');
      assert.equal(res1.added, true);
      assert.equal(res1.profileId, 'hrb-huatan');
      assert.equal(res1.defaultPartition, 'hebhcnormal01');
      assert.equal(res1.keyExpireAt, '2027-02-24 22:53:32');

      const mainConf = fs.readFileSync(sshMain, 'utf8');
      assert.match(mainConf, /Include config\.d\/\*\.conf/);
      const scnetConf = fs.readFileSync(sshConf, 'utf8');
      assert.match(scnetConf, /Host scnet-huatan-hrb/);
      assert.match(scnetConf, /HostName harbin01\.hpccube\.com/);
      assert.match(scnetConf, /Port 65081/);
      assert.match(scnetConf, /User huatan/);

      const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(saved.defaultProfile, 'hrb-huatan');
      assert.equal(saved.profiles.length, 1);
      assert.equal(saved.profiles[0].defaultPartition, 'hebhcnormal01');

      // Duplicate ID must be rejected
      const dup = await addSugonProfile({
        id: 'hrb-huatan',
        account: 'huatan',
        hostName: 'harbin01.hpccube.com',
        port: 65081,
        sshHost: 'scnet-huatan-hrb-2',
        keyContent: fakePem,
        configPath: cfgFile,
        sshDir,
        sshConfPath: sshConf,
        sshMainConfigPath: sshMain,
      });
      assert.equal(dup.ok, false);
      assert.match(dup.msg, /已存在/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses E-File share links, updates/clears rayfile config, and redacts secrets in probe summary', async () => {
    const parsed1 = parseEfileShareLink(
      'https://xh4.hpccube.com:65014/efile/s/w/YWNjMTQzZzI2Ng==_c75e2ec58004d73f&（密码：RsvU）请在浏览器打开链接，输入提取码下载文件?pwd=RsvU'
    );
    assert.deepEqual(parsed1, {
      origin: 'https://xh4.hpccube.com:65014',
      host: 'xh4.hpccube.com',
      lockFileName: 'YWNjMTQzZzI2Ng==_c75e2ec58004d73f',
      shareUrl: 'https://xh4.hpccube.com:65014/efile/s/w/YWNjMTQzZzI2Ng==_c75e2ec58004d73f',
      shareCode: 'RsvU',
    });

    const parsed2 = parseEfileShareLink(
      'https://harbin02.hpccube.com:65014/efile/s/w/YWNjMTQzZzI2Ng==_0403952e77f2a8e0&（密码：qXyT）'
    );
    assert.equal(parsed2.shareCode, 'qXyT');

    const fakeReq = async (url) => {
      if (url.includes('/share/fileinfo.action')) {
        return { status: 200, setCookie: ['JSESSIONID=abc'], json: { code: '0', data: { isValid: true, shareUser: 'acc143g266' } } };
      }
      if (url.includes('/share/code.action')) {
        return { status: 200, setCookie: [], json: { code: '0', data: true } };
      }
      if (url.includes('/list.action')) {
        return {
          status: 200, setCookie: [],
          json: {
            code: '0',
            data: {
              fileList: [{
                path: '/work/home/acc143g266/TYC',
                downloadPath: '/TYC',
                expireTime: '2028-05-10 21:43:41',
              }],
            },
          },
        };
      }
      if (url.includes('/getUserToken.action')) {
        return {
          status: 200, setCookie: [],
          json: {
            code: '0',
            data: {
              raySyncServerUrl: 'https://xh4.hpccube.com:65013/',
              raySyncUdpPort: '65012',
              clusterUserName: 'acc143g266',
              token: '67e12aaa-5565-4b0e-9d2c-304d230813ac',
            },
          },
        };
      }
      throw new Error('unexpected url ' + url);
    };

    const resolved = await resolveEfileShareRayfile({
      shareUrl: 'https://xh4.hpccube.com:65014/efile/s/w/YWNjMTQzZzI2Ng==_c75e2ec58004d73f&（密码：RsvU）',
      requestFn: fakeReq,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.rayfile.host, 'xh4.hpccube.com');
    assert.equal(resolved.rayfile.port, 65012);
    assert.equal(resolved.rayfile.shareRoot, '/TYC');
    assert.equal(resolved.rayfile.remoteRoot, '/work/home/acc143g266/TYC');
    assert.equal(resolved.rayfile.expireAt, '2028-05-10 21:43:41');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sugon-rf-'));
    const cfgFile = path.join(tmp, 'sugon.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      defaultProfile: 'xh5-acc',
      profiles: [{ id: 'xh5-acc', label: '雄衡 · acc143g266', mode: 'ssh', sshHost: 'scnet-acc-xh5', account: 'acc143g266' }],
    }));

    try {
      const upd = await updateSugonRayfile({
        profileId: 'xh5-acc',
        shareUrl: 'https://xh4.hpccube.com:65014/efile/s/w/YWNjMTQzZzI2Ng==_c75e2ec58004d73f&（密码：RsvU）',
        configPath: cfgFile,
        requestFn: fakeReq,
        fsExists: () => true,
        execFn: async () => ({ ok: true, stdout: 'List directory completed(No error)\n', stderr: '' }),
      });
      assert.equal(upd.ok, true);
      assert.equal(upd.rayfileSummary.shareRoot, '/TYC');
      assert.equal(upd.rayfileSummary.token, undefined);
      assert.equal(upd.rayfileSummary.shareCode, undefined);

      const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(saved.profiles[0].rayfile.token, '67e12aaa-5565-4b0e-9d2c-304d230813ac');
      assert.equal(saved.profiles[0].rayfile.shareCode, 'RsvU');

      // Manual update preserving existing token when omitted
      const man = await updateSugonRayfile({
        profileId: 'xh5-acc',
        host: 'xh4.hpccube.com',
        port: 65012,
        user: 'acc143g266',
        shareRoot: '/TYC',
        remoteRoot: '/work/home/acc143g266/TYC',
        configPath: cfgFile,
        fsExists: () => false,
      });
      assert.equal(man.ok, true);

      // Clear rayfile
      const clr = await updateSugonRayfile({ profileId: 'xh5-acc', action: 'clear', configPath: cfgFile });
      assert.equal(clr.ok, true);
      assert.equal(clr.cleared, true);
      const afterClear = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(afterClear.profiles[0].rayfile, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
