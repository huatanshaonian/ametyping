'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  findColabBin,
  buildColabEnv,
  stripUpdateBanner,
  parseColabUsage,
  parseSessionId,
  buildSessionName,
  classifyProvisionError,
  computeAcquireBackoffMs,
  normalizeUploadSpec,
  isOomExitCode,
  isSessionGoneError,
  buildExecWrapperScript,
  parseExecMarkers,
  buildDetachedLaunchScript,
  buildDetachedPollScript,
  parseLaunchMarker,
  parsePollMarker,
  probeColabUsage,
  runColabJob,
  DEFAULT_DOWNLOAD_CONCURRENCY,
  DEFAULT_SYNC_INTERVAL_MS,
} = require('../agent/colab-runner');
const { DEFAULT_DOWNLOAD_CHUNK_BYTES } = require('../agent/colab-scripts');
const { resolveGdriveConfig, buildRemoteSpoolPath, buildRemoteGdrivePushScript } = require('../agent/colab-gdrive');
const { createComputeQueue } = require('../server/mesh-compute-queue');
const { createComputeDispatcher } = require('../agent/compute-dispatcher');
const { createColabStats } = require('../server/mesh/colab-stats');
const { createDownloads } = require('../server/literature/downloads');

function pollStdout(nonce, obj) {
  return `__AME_COLAB_POLL_${nonce}=${JSON.stringify(obj)}\n`;
}

function makeSimpleDetachedExec(nonce, { exitCode = 0, logText = 'ok\n', dl = null, doneExtra = {} } = {}) {
  let execStep = 0;
  return (args) => {
    execStep++;
    if (execStep === 1) {
      return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce}=4242\n`, stderr: '' };
    }
    const logBuf = Buffer.from(logText, 'utf8');
    if (execStep === 2) {
      return {
        ok: true,
        code: 0,
        stdout: pollStdout(nonce, {
          state: 'done',
          done: { exitCode, memTotalMiB: 12978, peakHostMemMiB: 4200, peakProcRssMiB: 3100, ...doneExtra },
          stat: null,
          logOffset: 0,
          logNextOffset: logBuf.length,
          logTotalBytes: logBuf.length,
          logB64: logBuf.toString('base64'),
          dl: null,
        }),
        stderr: '',
      };
    }
    return {
      ok: true,
      code: 0,
      stdout: pollStdout(nonce, {
        state: 'done',
        done: { exitCode, memTotalMiB: 12978, peakHostMemMiB: 4200, peakProcRssMiB: 3100, ...doneExtra },
        stat: null,
        logOffset: logBuf.length,
        logNextOffset: logBuf.length,
        logTotalBytes: logBuf.length,
        logB64: '',
        dl,
      }),
      stderr: '',
    };
  };
}

describe('colab-runner (Google Colab CLI driver, real CLI flags & CCU stop-loss)', () => {
  it('findColabBin locates ~/.local/bin/colab or PATH binary and returns null when missing', () => {
    const foundLocal = findColabBin({
      homedir: '/home/huatan',
      env: { PATH: '/usr/bin:/bin' },
      platform: 'linux',
      existsSync: (p) => String(p).replace(/\\/g, '/') === '/home/huatan/.local/bin/colab',
    });
    assert.equal(String(foundLocal).replace(/\\/g, '/'), '/home/huatan/.local/bin/colab');

    const foundPath = findColabBin({
      homedir: '/home/huatan',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      platform: 'linux',
      existsSync: (p) => String(p).replace(/\\/g, '/') === '/usr/local/bin/colab',
    });
    assert.equal(String(foundPath).replace(/\\/g, '/'), '/usr/local/bin/colab');

    const missing = findColabBin({
      homedir: '/home/huatan',
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      existsSync: () => false,
    });
    assert.equal(missing, null);
  });

  it('parseColabUsage & parseSessionId handle real google-colab-cli 0.8.0 output with update banner', async () => {
    const realUsageOut = [
      '[colab] A new version of Colab CLI is available: 0.8.1 (current: 0.8.0)',
      "[colab] Run 'colab update' to update.",
      '[colab] To silence this check, set "enable_update_check": false in ~/.config/colab-cli/settings.json',
      '',
      'Current balance: 1140.73 compute units',
      'Usage rate: 0.00/hr',
      'Active assignments: 2',
    ].join('\n');
    const parsed = parseColabUsage(realUsageOut, () => 1700000000000);
    assert.equal(parsed.available, true);
    assert.equal(parsed.balanceCcu, 1140.73);
    assert.equal(parsed.burnRatePerHour, 0);
    assert.equal(parsed.activeRuntimes, 2);
    assert.equal(parsed.at, 1700000000000);
    assert.equal(stripUpdateBanner(realUsageOut).includes('A new version'), false);

    const jsonOut = JSON.stringify({ currentBalance: 88.5, consumptionRateHourly: 1.96, assignmentsCount: 1 });
    const parsedJson = parseColabUsage(jsonOut, () => 1700000000100);
    assert.equal(parsedJson.available, true);
    assert.equal(parsedJson.balanceCcu, 88.5);
    assert.equal(parsedJson.burnRatePerHour, 1.96);
    assert.equal(parsedJson.activeRuntimes, 1);

    const empty = parseColabUsage('');
    assert.equal(empty.available, false);
    assert.equal(empty.balanceCcu, null);

    const probed = await probeColabUsage(async (bin, args) => {
      assert.equal(bin, 'colab');
      assert.deepEqual(args, ['usage']);
      return { ok: true, code: 0, stdout: realUsageOut, stderr: '' };
    });
    assert.equal(probed.available, true);
    assert.equal(probed.balanceCcu, 1140.73);

    // Transient ConnectionResetError retries and succeeds on 2nd attempt
    let usageTries = 0;
    const probedRetry = await probeColabUsage(async () => {
      usageTries++;
      if (usageTries === 1) {
        return { ok: true, code: 0, stdout: "[colab] Warning: failed to fetch compute-unit info: ('Connection aborted.', ConnectionResetError(104, 'Connection reset by peer'))\n", stderr: '' };
      }
      return { ok: true, code: 0, stdout: realUsageOut, stderr: '' };
    }, { sleepFn: async () => {}, retryDelayMs: 0 });
    assert.equal(usageTries, 2);
    assert.equal(probedRetry.available, true);
    assert.equal(probedRetry.balanceCcu, 1140.73);

    assert.equal(parseSessionId("[colab] Creating session 'ame_job1_ab12cd'...\n[colab] Session READY.\n"), 'ame_job1_ab12cd');
    assert.equal(parseSessionId('Created session: sess-abc-123\n'), 'sess-abc-123');
    assert.equal(parseSessionId('{"sessionId":"rt_999"}'), 'rt_999');
  });

  it('normalizeUploadSpec preserves Windows drive letters and parses local:remote mappings', () => {
    const winPlain = normalizeUploadSpec('C:\\data\\corpus.tar.gz');
    assert.equal(winPlain.localPath, 'C:\\data\\corpus.tar.gz');
    assert.equal(winPlain.remotePath, '/content/corpus.tar.gz');

    const winMapped = normalizeUploadSpec('C:\\data\\corpus.tar.gz:/content/in/data.tar.gz');
    assert.equal(winMapped.localPath, 'C:\\data\\corpus.tar.gz');
    assert.equal(winMapped.remotePath, '/content/in/data.tar.gz');

    const posixRel = normalizeUploadSpec('/tmp/train.py:scripts/train.py');
    assert.equal(posixRel.localPath, '/tmp/train.py');
    assert.equal(posixRel.remotePath, '/content/scripts/train.py');
  });

  it('rejects job launch when CCU balance is below minBalanceCcu red-line without calling colab new', async () => {
    const calls = [];
    const mockExec = async (bin, args) => {
      calls.push(args);
      if (args[0] === 'usage') {
        return {
          ok: true,
          code: 0,
          stdout: 'Current balance: 12.50 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n',
          stderr: '',
        };
      }
      throw new Error('Should never invoke colab new/exec/stop when blocked by quota floor');
    };

    const res = await runColabJob({
      jobId: 'qjob_low_ccu',
      gpu: 'A100',
      command: 'python3 solve.py',
      minBalanceCcu: 15,
      execFn: mockExec,
    });

    assert.equal(res.ok, false);
    assert.equal(res.rejectedByQuota, true);
    assert.equal(res.stopped, false);
    assert.match(res.error, /余额不足/);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['usage']);
  });

  it('uses real CLI signatures: new --session, upload, detached launch + poll exec, download, job.log, and stop', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-out-'));
    try {
      const calls = [];
      let launchScript = '';
      const nonce = 'testnonce01';
      const expectedSession = buildSessionName('qjob_fallback', nonce);
      const detached = makeSimpleDetachedExec(nonce, {
        exitCode: 0,
        logText: 'RCS converged: -18.4 dBsm\n',
        dl: { mode: 'file', remotePath: '/content/results/out.npz', isArchive: false, fileName: 'out.npz', totalBytes: 64, changedCount: 1 },
      });

      const mockExec = async (bin, args) => {
        calls.push(args);
        if (args[0] === 'usage') {
          return { ok: true, code: 0, stdout: 'Current balance: 180.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n', stderr: '' };
        }
        if (args[0] === 'new' && args.includes('A100')) {
          return { ok: false, code: 1, stdout: '', stderr: '[colab] Allocation refused (precondition failed).' };
        }
        if (args[0] === 'new' && args.includes('L4')) {
          return { ok: true, code: 0, stdout: `[colab] Creating session '${expectedSession}'...\n[colab] Session READY.\n`, stderr: '' };
        }
        if (args[0] === 'upload') {
          return { ok: true, code: 0, stdout: "[colab] Uploaded 'solve.py' to '/content/solve.py'\n", stderr: '' };
        }
        if (args[0] === 'exec') {
          const fIdx = args.indexOf('-f');
          assert.ok(fIdx > 0 && args[fIdx + 1], 'exec must pass -f <script.py>');
          assert.ok(args.includes('--timeout'), 'exec must pass explicit --timeout');
          if (!launchScript) launchScript = fs.readFileSync(args[fIdx + 1], 'utf8');
          return detached(args);
        }
        if (args[0] === 'download') {
          fs.writeFileSync(args[4], 'NPZDATA');
          return { ok: true, code: 0, stdout: '[colab] Downloaded\n', stderr: '' };
        }
        if (args[0] === 'stop') {
          return { ok: true, code: 0, stdout: '[colab] Stopped\n', stderr: '' };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
      };

      const res = await runColabJob({
        jobId: 'qjob_fallback',
        gpu: 'A100',
        fallbackGpus: ['L4', 'T4'],
        highMem: true,
        command: 'python3 solve.py --freq 10e9',
        uploadPaths: ['solve.py'],
        downloadPath: 'results/out.npz',
        outputDir: outDir,
        minBalanceCcu: 15,
        pollIntervalMs: 5,
        nonce,
        execFn: mockExec,
      });

      assert.equal(res.ok, true);
      assert.equal(res.exitCode, 0);
      assert.equal(res.gpu, 'L4');
      assert.deepEqual(res.triedGpus, ['A100', 'L4']);
      assert.equal(res.sessionId, expectedSession);
      assert.equal(res.stopped, true);
      assert.match(res.tail, /RCS converged/);
      assert.equal(res.tail.includes('__AME_COLAB_POLL_'), false);
      assert.ok(launchScript.includes('python3 solve.py --freq 10e9'));
      assert.ok(launchScript.includes('start_new_session=True'));
      assert.equal(fs.readFileSync(path.join(outDir, 'job.log'), 'utf8'), 'RCS converged: -18.4 dBsm\n');
      assert.equal(fs.readFileSync(path.join(outDir, 'out.npz'), 'utf8'), 'NPZDATA');
      assert.equal(fs.existsSync(path.join(outDir, '_INCOMPLETE.json')), false);
      assert.equal(res.acquireEvents.length, 2);
      assert.equal(res.acquireEvents[0].outcome, 'capacity');
      assert.equal(res.acquireEvents[1].outcome, 'ok');

      assert.deepEqual(calls[1], ['new', '--session', expectedSession, '--gpu', 'A100', '--high-mem']);
      assert.deepEqual(calls[2], ['new', '--session', expectedSession, '--gpu', 'L4', '--high-mem']);
      assert.deepEqual(calls[3], ['upload', '--session', expectedSession, 'solve.py', '/content/solve.py']);
      const dlCall = calls.find((c) => c[0] === 'download');
      assert.ok(dlCall);
      assert.equal(dlCall[3], '/content/results/out.npz');
      assert.equal(dlCall[4], path.join(outDir, 'out.npz'));
      assert.deepEqual(calls[calls.length - 1], ['stop', '--session', expectedSession]);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('catches non-zero remote exit codes, OOM (-9/137/247), and dead remote processes', async () => {
    const nonce1 = 'failrc01';
    const d1 = makeSimpleDetachedExec(nonce1, { exitCode: 2, logText: 'Traceback...\n' });
    const rNonZero = await runColabJob({
      jobId: 'qjob_rc2',
      gpu: 'T4',
      command: 'python3 bad.py',
      nonce: nonce1,
      pollIntervalMs: 5,
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') return d1(args);
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rNonZero.ok, false);
    assert.equal(rNonZero.exitCode, 2);
    assert.equal(rNonZero.oomSuspected, false);
    assert.equal(rNonZero.stopped, true);
    assert.match(rNonZero.error, /退出码 2/);

    const nonce2 = 'oomkill2';
    let step2 = 0;
    const rDead = await runColabJob({
      jobId: 'qjob_oom',
      gpu: 'T4',
      command: 'python3 oom.py',
      nonce: nonce2,
      pollIntervalMs: 5,
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') {
          step2++;
          if (step2 === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce2}=500\n`, stderr: '' };
          return { ok: true, code: 0, stdout: pollStdout(nonce2, { state: 'dead', done: null, stat: { memTotalMiB: 12978, peakHostMemMiB: 12700 }, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '', dl: null }), stderr: '' };
        }
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rDead.ok, false);
    assert.equal(rDead.exitCode, 1);
    assert.equal(rDead.oomSuspected, true);
    assert.equal(rDead.stopped, true);
    assert.match(rDead.error, /异常消失|OOM/);
  });

  it('implements classified GPU acquire retries: retries 412, drops 400 entitlement errors, and aborts on 429 / outcome:5 cooldown', async () => {
    assert.equal(classifyProvisionError("Backend rejected accelerator 'H100'. You may not have quota or entitlement"), 'entitlement');
    assert.equal(classifyProvisionError('HTTP 429 Too Many Requests: usage limits reached'), 'cooldown');
    assert.equal(classifyProvisionError('503 Service Unavailable: {"outcome": 5, "reason": "denylisted"}'), 'cooldown');
    assert.equal(classifyProvisionError('Suspected abusive activity detected'), 'cooldown');
    assert.equal(classifyProvisionError('Allocation refused (precondition failed)'), 'capacity');

    // 1) H100 rejected by 400 (dropped), A100 gets 412 on round 0 then succeeds on round 1; also verifies COLAB_CLI_ASSIGN_RETRIES=0
    const sleepWaits = [];
    const newCalls = [];
    const newEnvs = [];
    const nonce = 'retry01';
    const detachedRetry = makeSimpleDetachedExec(nonce, { exitCode: 0, logText: 'hi\n' });
    let a100Tries = 0;
    const rRetry = await runColabJob({
      jobId: 'qjob_grab',
      gpu: 'H100',
      fallbackGpus: ['A100'],
      acquireRetries: 3,
      acquireWaitSec: 20,
      command: 'echo hi',
      nonce,
      pollIntervalMs: 5,
      rng: () => 0.5,
      sleepFn: async (ms) => { sleepWaits.push(ms); },
      execFn: async (bin, args, opts = {}) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') {
          const g = args[args.indexOf('--gpu') + 1];
          newCalls.push(g);
          newEnvs.push(opts.env || {});
          if (g === 'H100') {
            return { ok: false, code: 1, stdout: '', stderr: "[colab] Backend rejected accelerator 'H100'. You may not have quota or entitlement" };
          }
          a100Tries++;
          if (a100Tries === 1) {
            return { ok: false, code: 1, stdout: '', stderr: '[colab] Allocation refused (precondition failed).' };
          }
          return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        }
        if (args[0] === 'exec') return detachedRetry(args);
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rRetry.ok, true);
    assert.equal(rRetry.gpu, 'A100');
    assert.deepEqual(newCalls, ['H100', 'A100', 'A100']); // H100 was NOT retried on round 1
    assert.ok(newEnvs.every((e) => e.COLAB_CLI_ASSIGN_RETRIES === '0'), 'colab new must set COLAB_CLI_ASSIGN_RETRIES=0');
    assert.deepEqual(rRetry.droppedGpus, ['H100']);
    assert.equal(sleepWaits.length, 1);
    assert.equal(sleepWaits[0], 20000);

    // 2) Cooldown / 429 aborts retries immediately without sleeping
    const cooldownSleeps = [];
    const rCool = await runColabJob({
      jobId: 'qjob_cool',
      gpu: 'A100',
      fallbackGpus: ['L4'],
      acquireRetries: 5,
      acquireWaitSec: 30,
      command: 'echo hi',
      sleepFn: async (ms) => { cooldownSleeps.push(ms); },
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: false, code: 1, stdout: '', stderr: 'You cannot currently connect to a GPU due to usage limits' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rCool.ok, false);
    assert.equal(rCool.cooldownHit, true);
    assert.equal(cooldownSleeps.length, 0);
    assert.match(rCool.error, /冷却/);
  });

  it('guarantees colab stop in finally when colab exec fails or throws an exception', async () => {
    const calls = [];
    const nonce = 'crash01';
    const expectedSession = buildSessionName('qjob_crash', nonce);
    const mockExec = async (bin, args) => {
      calls.push(args);
      if (args[0] === 'usage') {
        return { ok: true, code: 0, stdout: 'Current balance: 150.00 compute units\n', stderr: '' };
      }
      if (args[0] === 'new') {
        return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
      }
      if (args[0] === 'exec') {
        throw new Error('CUDA out of memory crash');
      }
      if (args[0] === 'stop') {
        return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };

    const res = await runColabJob({
      jobId: 'qjob_crash',
      gpu: 'A100',
      command: 'python3 oom.py',
      nonce,
      execFn: mockExec,
    });

    assert.equal(res.ok, false);
    assert.equal(res.stopped, true);
    assert.match(res.error, /CUDA out of memory/);
    assert.ok(calls.some((c) => c[0] === 'stop' && c[1] === '--session' && c[2] === expectedSession));
  });

  it('emits overtime patrol heartbeat without killing job on maxDurationMin, and still force-stops on external AbortSignal cancellation', async () => {
    const nonce1 = 'to01';
    const sess1 = buildSessionName('qjob_overtime', nonce1);
    const overtimeCalls = [];
    const hbs = [];
    let execStep = 0;
    const stepLog = Buffer.from('step 50000/60000 E_max=1.2e-4\n', 'utf8').toString('base64');
    const doneLog = Buffer.from('step 60000/60000 converged\nSELFCHECK OK\n', 'utf8').toString('base64');
    const slowExec = async (bin, args) => {
      overtimeCalls.push(args);
      if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' };
      if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
      if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
      if (args[0] === 'exec') {
        execStep++;
        if (execStep === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce1}=321\n`, stderr: '' };
        if (execStep === 2) {
          await new Promise((r) => setTimeout(r, 80)); // cross maxDurationMin (~30ms) while still actively stepping
          const p1 = JSON.stringify({ state: 'running', logB64: stepLog, logNextOffset: 30, logTotalBytes: 30 });
          return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce1}=${p1}\n`, stderr: '' };
        }
        const p2 = JSON.stringify({ state: 'done', done: { exitCode: 0 }, logB64: doneLog, logNextOffset: 70, logTotalBytes: 70 });
        return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce1}=${p2}\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };

    const rOvertime = await runColabJob({
      jobId: 'qjob_overtime',
      gpu: 'T4',
      command: 'python3 fdtd_long.py',
      maxDurationMin: 0.0005, // ~30ms soft patrol reminder
      pollIntervalMs: 10,
      nonce: nonce1,
      execFn: slowExec,
      onHeartbeat: (hb) => hbs.push(hb),
    });
    assert.equal(rOvertime.ok, true, 'job must NOT be killed when maxDurationMin expires');
    assert.equal(rOvertime.exitCode, 0);
    assert.equal(rOvertime.timedOut, false);
    assert.equal(rOvertime.overtime, true);
    assert.equal(rOvertime.stopped, true);
    assert.match(rOvertime.tail, /SELFCHECK OK/);
    assert.ok(hbs.some((h) => h.overtime === true), 'must emit overtime heartbeat reminder');
    assert.ok(overtimeCalls.some((c) => c[0] === 'stop' && c[2] === sess1));

    // Also verify server-side MCP + queue + Mesh node wake-up: no 720-min ceiling, live hpc_logs tail, and overtime wake-up without false failure escalation
    const tmpMeshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-overtime-mesh-'));
    try {
      const { createMesh } = require('../server/mesh');
      const { createHpcTools } = require('../server/hpc/mcp');
      const sentToWorker = [];
      const ws = { readyState: 1, remoteControlAllowed: true, send() {} };
      const sessions = new Map([['sid_w1', { id: 'sid_w1', state: 'idle', perms: [] }]]);
      const machines = new Map([['ubuntu_hpc', { name: 'ubuntu_hpc', online: true, control: true, sessions, sockets: new Set([ws]) }]]);
      const mesh = createMesh({
        dataDir: tmpMeshDir,
        machines,
        dispatchControl: async (_m, p) => { sentToWorker.push(p); return { ok: true }; },
      });
      mesh.onColabStatus('ubuntu_hpc', { available: true, balanceCcu: 180, activeRuntimes: 0 });
      const proj = mesh.saveProject({ name: 'CEM-Colab' }).project;
      const worker = mesh.upsertNode(proj.id, { role: 'worker', alias: 'colab-w1', machine: 'ubuntu_hpc', sessionId: 'sid_w1', tool: 'claude' }).node;
      const hpc = createHpcTools({ mesh });

      // 1) Omitting maxDurationMin defaults to 120; values > 720 (e.g. 1440) are accepted without clamping
      const subDefault = await hpc.call('hpc_submit', { providerType: 'colab', colabGpu: 'T4', command: 'echo 1' });
      assert.equal(subDefault.ok, true);
      assert.equal(subDefault.job.maxDurationMin, 120);
      mesh.computeQueue.cancel(subDefault.job.id);

      const subLong = await hpc.call('hpc_submit', {
        providerType: 'colab', colabGpu: 'T4', maxDurationMin: 1440,
        projectId: proj.id, nodeId: worker.id, label: 'FDTD-24h', command: 'python3 solve.py',
      });
      assert.equal(subLong.ok, true);
      assert.equal(subLong.job.maxDurationMin, 1440);

      // 2) Heartbeat updates live tail for hpc_logs while running, and overtime triggers patrol wake-up once without killing or escalating as failure
      mesh.computeQueue.heartbeat(subLong.job.id, {
        providerType: 'colab', machine: 'ubuntu_hpc', phase: 'running', colabGpuActive: 'T4',
        memUsedGiB: 18.4, memPeakGiB: 21.0, tail: 'step 42000/80000 energy=-28.3dB', lastOutputAt: Date.now() - 5000, overtime: true,
      });
      await new Promise((r) => setImmediate(r));
      const liveLogs = await hpc.call('hpc_logs', { jobId: subLong.job.id });
      assert.equal(liveLogs.status, 'running');
      assert.match(liveLogs.tail, /step 42000\/80000/);

      const wakeMsgs = sentToWorker.filter((p) => p.t === 'send' && p.id === 'sid_w1');
      assert.equal(wakeMsgs.length, 1);
      assert.match(wakeMsgs[0].text, /计算作业超时巡检提醒/);
      assert.match(wakeMsgs[0].text, /未被中断/);
      assert.match(wakeMsgs[0].text, /step 42000\/80000/);
      assert.match(wakeMsgs[0].text, new RegExp(`hpc_cancel\\(jobId="${subLong.job.id}"\\)`));

      // Duplicate heartbeat within repeat window does NOT spam worker again
      mesh.computeQueue.heartbeat(subLong.job.id, {
        providerType: 'colab', machine: 'ubuntu_hpc', tail: 'step 43000/80000', overtime: true,
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(sentToWorker.filter((p) => p.t === 'send' && p.id === 'sid_w1').length, 1);

      // No false HPC failure escalation tracked while job is still running, and subsequent exit 0 still delivers completion cleanly
      const persistedBeforeDone = JSON.parse(fs.readFileSync(path.join(tmpMeshDir, 'mesh-projects.json'), 'utf8'));
      assert.deepEqual(persistedBeforeDone.hpcAlerts || {}, {});
      await mesh.onComputeDone('ubuntu_hpc', { jobId: subLong.job.id, exitCode: 0, durationMs: 90000, tail: 'SELFCHECK OK' });
      assert.equal(sentToWorker.filter((p) => p.t === 'send' && p.id === 'sid_w1').length, 2);
      mesh.watchdog.stop();
    } finally {
      fs.rmSync(tmpMeshDir, { recursive: true, force: true });
    }

    const nonce2 = 'kill02';
    const sess2 = buildSessionName('qjob_cancel', nonce2);
    const cancelCalls = [];
    const ac = new AbortController();
    const cancelExec = (bin, args, opts = {}) => new Promise((resolve) => {
      cancelCalls.push(args);
      if (args[0] === 'usage') {
        return resolve({ ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' });
      }
      if (args[0] === 'new') {
        return resolve({ ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' });
      }
      if (args[0] === 'stop') {
        return resolve({ ok: true, code: 0, stdout: 'stopped\n', stderr: '' });
      }
      if (args[0] === 'exec') {
        setTimeout(() => ac.abort(), 30);
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            resolve({ ok: false, code: 130, stdout: '', stderr: 'killed' });
          }, { once: true });
        }
        return;
      }
      resolve({ ok: true, code: 0, stdout: '', stderr: '' });
    });

    const rCancel = await runColabJob({
      jobId: 'qjob_cancel',
      gpu: 'L4',
      command: 'python3 long_job.py',
      maxDurationMin: 60,
      signal: ac.signal,
      nonce: nonce2,
      execFn: cancelExec,
    });
    assert.equal(rCancel.ok, false);
    assert.equal(rCancel.cancelled, true);
    assert.equal(rCancel.exitCode, 130);
    assert.equal(rCancel.stopped, true);
    assert.ok(cancelCalls.some((c) => c[0] === 'stop' && c[2] === sess2));
  });

  it('implements adaptive poll backoff (45s -> 120s), 5m zero-token idle detection, thinking-aware 10m extension, [HPC保留]/keepAlive signals, and auto-shutdown', async () => {
    // 1) VM supervisor uses proc.wait(timeout=15.0) + 60s nvidia-smi + single-pass /proc stat CPU/RSS
    const launchSrc = buildDetachedLaunchScript({ command: 'python3 solve.py', nonce: 'sup01' });
    assert.ok(launchSrc.includes('proc.wait(timeout=15.0)'), 'VM supervisor must wait(timeout=15.0) instead of 2s sleep');
    assert.ok(launchSrc.includes('nvidia-smi') && launchSrc.includes('>= 60.0'), 'nvidia-smi must be sampled every 60s');
    assert.ok(launchSrc.includes('read_pgid_stats') && launchSrc.includes('gpuUtilPct') && launchSrc.includes('cpuSec'));

    // 2) Runner adaptive poll interval (45s initial -> 120s after 2 min) & 5m all-zero idle detection -> clears on activity resume
    const sleeps = [];
    const hbs = [];
    let curNow = 1_000_000;
    let pollStep = 0;
    const nonce = 'idl01';
    const mockExec = async (_bin, args) => {
      if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 150.00 compute units\n', stderr: '' };
      if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
      if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
      if (args[0] === 'exec') {
        pollStep++;
        if (pollStep === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce}=501\n`, stderr: '' };
        // Poll #1 at +45s: GPU=85%, CPU=12s (active)
        if (pollStep === 2) {
          const p = JSON.stringify({ state: 'running', stat: { gpuUtilPct: 85, gpuMemMiB: 4096, cpuSec: 12.0, hostUsedMiB: 3000 }, logNextOffset: 0, logTotalBytes: 0 });
          return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce}=${p}\n`, stderr: '' };
        }
        // Poll #2 at +165s (>2m -> switches to 120s sleep): GPU=0%, CPU unchanged (12.1s), 0 logs, idle 2m (<5m -> no idleSuspected yet)
        if (pollStep === 3) {
          const p = JSON.stringify({ state: 'running', stat: { gpuUtilPct: 0, gpuMemMiB: 4096, cpuSec: 12.1, hostUsedMiB: 3000 }, logNextOffset: 0, logTotalBytes: 0 });
          return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce}=${p}\n`, stderr: '' };
        }
        // Poll #3 (idle >= 300s 5m threshold!): triggers idleSuspected=true
        if (pollStep === 4) {
          curNow += 240_000; // jump 4m so total idleMs = 330s >= 5m (300s)
          const p = JSON.stringify({ state: 'running', stat: { gpuUtilPct: 0, gpuMemMiB: 4096, cpuSec: 12.2, hostUsedMiB: 3000 }, logNextOffset: 0, logTotalBytes: 0 });
          return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce}=${p}\n`, stderr: '' };
        }
        // Poll #4: GPU resumes (gpuUtilPct=92%) -> clears idleSuspected=false, then Poll #5 completes
        if (pollStep === 5) {
          const p = JSON.stringify({ state: 'running', stat: { gpuUtilPct: 92, gpuMemMiB: 5120, cpuSec: 40.0, hostUsedMiB: 3200 }, logNextOffset: 0, logTotalBytes: 0 });
          return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce}=${p}\n`, stderr: '' };
        }
        const done = JSON.stringify({ state: 'done', done: { exitCode: 0 }, logNextOffset: 0, logTotalBytes: 0 });
        return { ok: true, code: 0, stdout: `__AME_COLAB_POLL_${nonce}=${done}\n`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };

    const rIdle = await runColabJob({
      jobId: 'qjob_idle_probe',
      gpu: 'T4',
      command: 'python3 solver.py',
      nonce,
      now: () => curNow,
      sleepFn: async (ms) => { sleeps.push(ms); curNow += ms; },
      execFn: mockExec,
      onHeartbeat: (hb) => hbs.push(hb),
    });
    assert.equal(rIdle.ok, true);
    assert.equal(sleeps[0], 45000, 'first 2 min uses 45s poll');
    assert.ok(sleeps.includes(120000), 'after 2 min backs off to 120s poll');
    assert.ok(hbs.some((h) => h.idleSuspected === true && h.idleSec >= 300), 'emits Stage 1 idleSuspected after 5m all-zero');
    assert.ok(hbs.some((h) => h.idleSuspected === false && h.idleSec === 0), 'clears idleSuspected when GPU/CPU/log resumes');

    // 3) Server Stage 2: 5m warning -> extends while node is thinking -> cancels on [HPC保留] or keepAlive=true -> auto-stops if unacknowledged for 10m
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-hpc-idle-stage2-'));
    try {
      const { createMesh } = require('../server/mesh');
      const { createHpcTools } = require('../server/hpc/mcp');
      const { IDLE_GRACE_MS } = require('../server/mesh/hpc-idle');
      const wsSent = [];
      const termSent = [];
      const ws = { readyState: 1, remoteControlAllowed: true, send: (raw) => wsSent.push(JSON.parse(raw)) };
      const sessions = new Map([['sid_worker', { id: 'sid_worker', state: 'idle', perms: [] }]]);
      const machines = new Map([['ubuntu_hpc', { name: 'ubuntu_hpc', online: true, control: true, sessions, sockets: new Set([ws]) }]]);
      const mesh = createMesh({
        dataDir: tmpDir,
        machines,
        dispatchControl: async (_m, p) => { termSent.push(p); return { ok: true }; },
      });
      mesh.onColabStatus('ubuntu_hpc', { available: true, balanceCcu: 200, activeRuntimes: 0 });
      const proj = mesh.saveProject({ name: 'Colab-Idle-Watch' }).project;
      const worker = mesh.upsertNode(proj.id, { role: 'worker', alias: 'w-fdtd', machine: 'ubuntu_hpc', sessionId: 'sid_worker', tool: 'claude' }).node;
      const hpc = createHpcTools({ mesh });

      // Case A: Keep-alive signal via [HPC保留 qjob_...] on blackboard cancels auto-shutdown
      const subA = await hpc.call('hpc_submit', { providerType: 'colab', colabGpu: 'T4', projectId: proj.id, nodeId: worker.id, label: 'CaseA-Keep', command: 'python3 a.py' });
      const jobA = subA.job;
      const t0 = Date.now();
      mesh.computeQueue.heartbeat(jobA.id, { providerType: 'colab', machine: 'ubuntu_hpc', gpuUtilPct: 0, cpuSec: 1.2, idleSuspected: true, idleSec: 310 });
      await new Promise((r) => setImmediate(r));
      assert.equal(termSent.length, 1);
      assert.match(termSent[0].text, /计算作业空跑预警/);
      assert.match(termSent[0].text, new RegExp(`\\[HPC保留 ${jobA.id}\\]`));

      await mesh.postBoard({ projectId: proj.id, fromNodeId: worker.id, text: `[HPC保留 ${jobA.id}] 正在等待前序大型网格合并` });
      await mesh.hpcIdle.tick(t0 + IDLE_GRACE_MS + 60_000);
      assert.equal(mesh.computeQueue.list({}).jobs.find((j) => j.id === jobA.id).status, 'running', '[HPC保留] must prevent auto-shutdown');
      assert.equal(wsSent.some((m) => m.t === 'colab-kill' && m.jobId === jobA.id), false);

      // Also test hpc_logs(..., keepAlive=true)
      const logsRes = await hpc.call('hpc_logs', { jobId: jobA.id, keepAlive: true });
      assert.equal(logsRes.keepAlive, true);
      assert.equal(logsRes.gpuUtilPct, 0);
      mesh.computeQueue.cancel(jobA.id);

      // Case B: Thinking extension (session.state === 'thinking') delays shutdown, then once idle and unacknowledged -> auto-stops with colab-kill(idle-timeout)
      const subB = await hpc.call('hpc_submit', { providerType: 'colab', colabGpu: 'T4', projectId: proj.id, nodeId: worker.id, label: 'CaseB-AutoStop', command: 'python3 b.py' });
      const jobB = subB.job;
      wsSent.length = 0;
      const t1 = Date.now() + 2_000_000;
      mesh.hpcIdle.onHeartbeat(mesh.computeQueue.list({}).jobs.find((j) => j.id === jobB.id), { idleSuspected: true, idleSec: 320 }, t1);
      await new Promise((r) => setImmediate(r));

      // At +10m, worker is actively thinking -> deadline is extended, NOT killed mid-thought!
      sessions.get('sid_worker').state = 'thinking';
      await mesh.hpcIdle.tick(t1 + IDLE_GRACE_MS + 1000);
      assert.equal(mesh.computeQueue.list({}).jobs.find((j) => j.id === jobB.id).status, 'running', 'must NOT kill job while owner node is thinking');
      assert.equal(wsSent.some((m) => m.t === 'colab-kill' && m.jobId === jobB.id), false);

      // Worker finishes thinking (state -> 'idle') without sending [HPC保留] -> after extended deadline, auto-stops runtime!
      sessions.get('sid_worker').state = 'idle';
      await mesh.hpcIdle.tick(t1 + IDLE_GRACE_MS + 3 * 60_000);
      const killMsg = wsSent.find((m) => m.t === 'colab-kill' && m.jobId === jobB.id);
      assert.ok(killMsg, 'must send colab-kill after 10m grace expires without response');
      assert.equal(killMsg.reason, 'idle-timeout');
      const finalJobB = mesh.computeQueue.list({}).jobs.find((j) => j.id === jobB.id);
      assert.equal(finalJobB.status, 'failed');
      assert.equal(finalJobB.exitCode, 124);
      assert.match(finalJobB.reason, /连续空跑.*colab stop/);
      mesh.watchdog.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds valid wrapper script and parses download markers cleanly', () => {
    const script = buildExecWrapperScript({
      command: 'echo ok',
      nonce: 'abc123',
      dirUploads: [{ archiveRemote: '/content/_up.tar.gz', extractDir: '/content/data' }],
      downloadPath: 'out/',
    });
    assert.ok(script.includes('tarfile.open'));
    assert.ok(script.includes('__AME_COLAB_EXIT_abc123='));
    assert.ok(script.includes('__AME_COLAB_DL_ARCHIVE_abc123='));

    const markers = parseExecMarkers(
      'log line\n__AME_COLAB_DL_ARCHIVE_abc123=/content/_ame_dl_abc123.tar.gz\n__AME_COLAB_EXIT_abc123=0\n',
      'abc123'
    );
    assert.equal(markers.exitCode, 0);
    assert.equal(markers.downloadArchive, '/content/_ame_dl_abc123.tar.gz');
  });

  it('splits large uploads into chunks with 408 retry and reassembles chunked downloads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-chunk-'));
    try {
      const srcFile = path.join(tmpDir, 'big.bin');
      const outDir = path.join(tmpDir, 'out');
      const payload = Buffer.from('A'.repeat(1000) + 'B'.repeat(1000) + 'C'.repeat(500));
      fs.writeFileSync(srcFile, payload);

      const uploadedChunks = [];
      let failOnce408 = true;
      let launchCode = '';
      const nonce = 'chk001';
      const detachedChunk = makeSimpleDetachedExec(nonce, {
        exitCode: 0,
        logText: 'ok\n',
        dl: {
          mode: 'parts',
          parts: ['/content/_ame_dl_chk001.part000', '/content/_ame_dl_chk001.part001'],
          isArchive: false,
          fileName: 'result.bin',
          totalBytes: 12,
          changedCount: 1,
        },
      });

      const mockExec = async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'upload') {
          if (failOnce408) {
            failOnce408 = false;
            return { ok: false, code: 1, stdout: '', stderr: '[colab] Upload failed: 408 Client Error: Request Timeout' };
          }
          uploadedChunks.push({ local: args[3], remote: args[4], size: fs.statSync(args[3]).size });
          return { ok: true, code: 0, stdout: 'uploaded\n', stderr: '' };
        }
        if (args[0] === 'exec') {
          if (!launchCode) launchCode = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8');
          return detachedChunk(args);
        }
        if (args[0] === 'download') {
          const remote = args[3];
          const local = args[4];
          fs.writeFileSync(local, remote.endsWith('000') ? 'HELLO_' : 'WORLD!');
          return { ok: true, code: 0, stdout: 'downloaded\n', stderr: '' };
        }
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      };

      const res = await runColabJob({
        jobId: 'qjob_chunk',
        gpu: 'L4',
        command: 'echo ok',
        uploadPaths: [srcFile],
        downloadPath: '/content/result.bin',
        outputDir: outDir,
        uploadChunkBytes: 1000,
        downloadChunkBytes: 6,
        pollIntervalMs: 5,
        nonce,
        sleepFn: async () => {},
        execFn: mockExec,
      });

      assert.equal(res.ok, true);
      assert.equal(uploadedChunks.length, 3);
      assert.deepEqual(uploadedChunks.map((c) => c.size), [1000, 1000, 500]);
      assert.ok(launchCode.includes('_ame_chunked_uploads'));
      assert.equal(fs.readFileSync(path.join(outDir, 'result.bin'), 'utf8'), 'HELLO_WORLD!');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stages download chunks under outputDir/.ame_parts_tmp, extracts uncompressed .tar, and immediately deletes local/remote chunk temps', async () => {
    const child_process = require('child_process');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-tarclean-'));
    try {
      // 1) Remote poll script uses uncompressed tar ("w") and cleans _ame_sync_*.part* / .tar*
      const pollSrc = buildDetachedPollScript({ nonce: 'nc01', downloadPath: '/content/out', prepareSync: true, cleanupSync: true });
      assert.ok(pollSrc.includes('SYNC_ARC = "/content/_ame_sync_nc01.tar"'));
      assert.ok(pollSrc.includes('tarfile.open(SYNC_ARC, "w")'));
      assert.equal(pollSrc.includes('w:gz'), false, 'incremental sync archive must NOT re-gzip');
      assert.ok(pollSrc.includes('clean_remote_sync()') && pollSrc.includes('CLEANUP_SYNC = True'));
      const launchSrc = buildDetachedLaunchScript({ command: 'echo ok', nonce: 'nc01' });
      assert.ok(launchSrc.includes('_ame_sync_') && launchSrc.includes('.part'));

      // 2) Create a real uncompressed .tar archive and split it into 2 chunks
      const srcOut = path.join(tmpDir, 'src_out');
      const upDir = path.join(tmpDir, 'up_dir');
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(srcOut, { recursive: true });
      fs.mkdirSync(upDir, { recursive: true });
      fs.writeFileSync(path.join(srcOut, 'case_a.npz'), 'NPZ_RAW_PAYLOAD_1234567890');
      fs.writeFileSync(path.join(upDir, 'driver.py'), 'print("x" * 1500)\n' + '#'.repeat(2500));
      const realTar = path.join(tmpDir, 'sample.tar');
      const tarRes = child_process.spawnSync('tar', ['-cf', realTar, '-C', srcOut, 'case_a.npz'], { windowsHide: true });
      assert.equal(tarRes.status, 0);
      const tarBuf = fs.readFileSync(realTar);
      const mid = Math.floor(tarBuf.length / 2);
      const part0 = tarBuf.subarray(0, mid);
      const part1 = tarBuf.subarray(mid);

      const uploadedLocalPaths = [];
      const downloadLocalPaths = [];
      let uploadCleanedBeforeExec = false;
      let dlCleanedBeforeNextPoll = false;
      let nextPollHadCleanupFlag = false;
      let curTime = 1_000_000;
      let execStep = 0;
      const nonce = 'tarc01';

      const res = await runColabJob({
        jobId: 'qjob_tarclean',
        gpu: 'L4',
        fallbackGpus: [],
        command: 'python driver.py',
        uploadPaths: [upDir],
        downloadPath: '/content/out',
        outputDir: outDir,
        uploadChunkBytes: 400,
        pollIntervalMs: 0,
        syncIntervalMs: 1000,
        now: () => curTime,
        sleepFn: async () => {},
        nonce,
        execFn: async (_bin, args) => {
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'upload') {
            uploadedLocalPaths.push(args[3]);
            return { ok: true, code: 0, stdout: 'uploaded\n', stderr: '' };
          }
          if (args[0] === 'exec') {
            execStep++;
            if (execStep === 1) {
              uploadCleanedBeforeExec = uploadedLocalPaths.length > 0 && uploadedLocalPaths.every((p) => !fs.existsSync(p));
              curTime += 5000; // trigger incremental sync on poll #1
              return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce}=701\n`, stderr: '' };
            }
            if (execStep === 2) {
              return {
                ok: true,
                code: 0,
                stdout: pollStdout(nonce, {
                  state: 'running',
                  done: null,
                  stat: { gpuUtilPct: 90, cpuSec: 5 },
                  logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '',
                  dl: {
                    mode: 'parts',
                    parts: [`/content/_ame_sync_${nonce}.part000`, `/content/_ame_sync_${nonce}.part001`],
                    isArchive: true,
                    fileName: `_ame_sync_${nonce}.tar`,
                    totalBytes: tarBuf.length,
                    changedCount: 1,
                    snapshot: { 'case_a.npz': '26:100' },
                  },
                }),
                stderr: '',
              };
            }
            // Poll #2: verify download chunks & temp .tar were ALREADY deleted before next poll, and CLEANUP_SYNC=True is sent!
            const pollFile = args[args.indexOf('-f') + 1];
            const pollText = fs.readFileSync(pollFile, 'utf8');
            nextPollHadCleanupFlag = pollText.includes('CLEANUP_SYNC = True');
            dlCleanedBeforeNextPoll = downloadLocalPaths.length === 2
              && downloadLocalPaths.every((p) => !fs.existsSync(p))
              && !fs.existsSync(path.join(outDir, '.ame_parts_tmp'));
            return {
              ok: true,
              code: 0,
              stdout: pollStdout(nonce, {
                state: 'done',
                done: { exitCode: 0 },
                stat: null,
                logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '',
                dl: { mode: 'empty', isArchive: true, changedCount: 0, snapshot: { 'case_a.npz': '26:100' } },
              }),
              stderr: '',
            };
          }
          if (args[0] === 'download') {
            const remote = args[3];
            const local = args[4];
            downloadLocalPaths.push(local);
            fs.writeFileSync(local, remote.endsWith('000') ? part0 : part1);
            return { ok: true, code: 0, stdout: 'downloaded\n', stderr: '' };
          }
          if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });

      assert.equal(res.ok, true, res.error);
      assert.equal(uploadCleanedBeforeExec, true, 'upload chunk temps & tar must be unlinked immediately after upload');
      assert.ok(downloadLocalPaths.every((p) => p.startsWith(path.join(outDir, '.ame_parts_tmp'))), 'download chunks must stage under outputDir/.ame_parts_tmp');
      assert.equal(dlCleanedBeforeNextPoll, true, 'download chunks, temp .tar, and .ame_parts_tmp must be deleted immediately after extraction');
      assert.equal(nextPollHadCleanupFlag, true, 'next poll must pass CLEANUP_SYNC=True to purge remote /content/_ame_sync_* parts');
      assert.equal(fs.readFileSync(path.join(outDir, 'case_a.npz'), 'utf8'), 'NPZ_RAW_PAYLOAD_1234567890');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('downloads chunks concurrently (32MB x 3 default, 2m sync, 5s mtime guard) and reassembles out-of-order completions accurately', async () => {
    assert.equal(DEFAULT_DOWNLOAD_CHUNK_BYTES, 32 * 1024 * 1024);
    assert.equal(DEFAULT_DOWNLOAD_CONCURRENCY, 3);
    assert.equal(DEFAULT_SYNC_INTERVAL_MS, 2 * 60 * 1000);
    const pollSrc = buildDetachedPollScript({ nonce: 'c32', downloadPath: '/content/out', prepareSync: true });
    assert.ok(pollSrc.includes('_min_age = 5.0 if state == "running" else 0.0'));
    assert.ok(pollSrc.includes('_ame_sync_c32.'), 'cleanup must stay scoped to own nonce');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-conc-'));
    try {
      const outDir = path.join(tmpDir, 'out');
      const nonce = 'conc01';
      const chunks = ['AAA_', 'BBB_', 'CCC_', 'DDD_', 'EEE!'];
      let inFlight = 0;
      let maxInFlight = 0;
      let execStep = 0;

      const res = await runColabJob({
        jobId: 'qjob_conc_dl',
        gpu: 'L4',
        fallbackGpus: [],
        command: 'echo ok',
        downloadPath: '/content/result.bin',
        outputDir: outDir,
        downloadConcurrency: 3,
        gdriveEnabled: false,
        pollIntervalMs: 0,
        nonce,
        sleepFn: async () => {},
        execFn: async (_bin, args) => {
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'exec') {
            execStep++;
            if (execStep === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce}=801\n`, stderr: '' };
            return {
              ok: true,
              code: 0,
              stdout: pollStdout(nonce, {
                state: 'done',
                done: { exitCode: 0 },
                stat: null,
                logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '',
                dl: {
                  mode: 'parts',
                  parts: chunks.map((_, i) => `/content/_ame_sync_${nonce}.part00${i}`),
                  isArchive: false,
                  fileName: 'result.bin',
                  totalBytes: 20,
                  changedCount: 1,
                },
              }),
              stderr: '',
            };
          }
          if (args[0] === 'download') {
            const idx = Number(args[3].slice(-1));
            inFlight++;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            // Deliberately finish later parts faster to verify exact index-ordered reassembly
            await new Promise((r) => setTimeout(r, (chunks.length - idx) * 8));
            fs.writeFileSync(args[4], chunks[idx]);
            inFlight--;
            return { ok: true, code: 0, stdout: 'downloaded\n', stderr: '' };
          }
          if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(res.ok, true, res.error);
      assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `expected 2..3 concurrent downloads, got ${maxInFlight}`);
      assert.equal(fs.readFileSync(path.join(outDir, 'result.bin'), 'utf8'), 'AAA_BBB_CCC_DDD_EEE!');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('spools outputs via Google Drive rclone: hands off reusable H100 immediately before Drive pull, stops non-reusable VM before pull, and falls back on push error', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-gd-'));
    try {
      const confPath = path.join(tmpDir, 'colab-gdrive.conf');
      fs.writeFileSync(confPath, '[colab_gdrive]\ntype = drive\nscope = drive.file\n', 'utf8');
      const fakeRclone = path.join(tmpDir, 'rclone');
      fs.writeFileSync(fakeRclone, 'fake', 'utf8');
      assert.equal(resolveGdriveConfig({ configPath: confPath, rcloneBin: fakeRclone }).enabled, true);

      assert.equal(buildRemoteSpoolPath({ jobId: 'qjob_1', outputDir: '/mnt/nas/colab-out/colab_xl80_p1' }), 'colab_gdrive:colab_spool/colab_xl80_p1__qjob_1');
      const pushSrc = buildRemoteGdrivePushScript({
        nonce: 'gd01', downloadPath: '/content/out', remoteTarget: 'colab_gdrive:colab_spool/colab_xl80_p1__qjob_1',
        rcloneConfText: '[colab_gdrive]\ntype = drive\n', minAgeSec: 5,
      });
      assert.ok(pushSrc.includes('--drive-chunk-size') && pushSrc.includes('0o600') && pushSrc.includes('os.remove(_tf)'));

      // Case A: Reusable H100 hands off GPU BEFORE rclone move completes, allowing queued Job B to start immediately!
      const outA = path.join(tmpDir, 'outA');
      const qDir = path.join(tmpDir, 'q');
      fs.mkdirSync(qDir, { recursive: true });
      const dispatched = [];
      const q = createComputeQueue({ dataDir: qDir, onDispatchRemote: (j) => dispatched.push({ ...j }) });
      q.registerProvider({ id: 'colab', status: 'active', meta: { machine: 'ubuntu_hpc', available: true } });
      const jA = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'H100', fallbackGpus: [], reuseSession: true, label: 'H100-A', command: 'python a.py' }).job;
      const jB = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'H100', fallbackGpus: [], reuseSession: true, label: 'H100-B', command: 'python b.py' }).job;
      assert.equal(jA.status, 'running');
      assert.equal(jB.status, 'queued');

      let bStartedDuringDrivePull = false;
      let stopCalledA = false;
      let execStepA = 0;
      const nonceA = 'gda01';
      const resA = await runColabJob({
        jobId: jA.id,
        gpu: 'H100',
        fallbackGpus: [],
        reuseSession: true,
        command: 'python a.py',
        downloadPath: '/content/out',
        outputDir: outA,
        gdriveEnabled: true,
        gdriveConfigPath: confPath,
        gdriveRcloneBin: fakeRclone,
        pollIntervalMs: 0,
        nonce: nonceA,
        sleepFn: async () => {},
        onHeartbeat: (hb) => {
          q.heartbeat(jA.id, {
            providerType: 'colab', machine: 'ubuntu_hpc', phase: hb.phase,
            colabGpuActive: hb.gpu, colabSessionId: hb.sessionId,
            gpuReleased: hb.gpuReleased, reusableSessionId: hb.reusableSessionId,
          });
        },
        execFn: async (bin, args) => {
          if (bin === fakeRclone) {
            // Verify Job B was ALREADY dispatched on the SAME H100 session while Job A is still pulling from Drive!
            bStartedDuringDrivePull = dispatched.some((d) => d.id === jB.id && d.reuseSessionId === `ame_${jA.id}_${nonceA.slice(0, 6)}`);
            assert.equal(args[0], 'copy', 'must use rclone copy (not move) to keep cloud backup on 30TB Drive');
            fs.mkdirSync(args[2], { recursive: true });
            fs.writeFileSync(path.join(args[2], 'big.npz'), 'GDRIVE_STREAMED_DATA');
            return { ok: true, code: 0, stdout: '', stderr: '' };
          }
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'upload') throw new Error('must not call colab upload for /tmp rclone conf');
          if (args[0] === 'stop') { stopCalledA = true; return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' }; }
          if (args[0] === 'exec') {
            execStepA++;
            if (execStepA === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonceA}=910\n`, stderr: '' };
            if (execStepA === 2) {
              return { ok: true, code: 0, stdout: pollStdout(nonceA, { state: 'done', done: { exitCode: 0 }, stat: null, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '', dl: null }), stderr: '' };
            }
            return { ok: true, code: 0, stdout: `__AME_COLAB_GDRIVE_${nonceA}=${JSON.stringify({ ok: true, empty: false, changedCount: 1, totalBytes: 750000000, isFile: false, snapshot: { 'big.npz': '750000000:1' } })}\n`, stderr: '' };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(resA.ok, true, resA.error);
      assert.equal(resA.sessionHandedOff, true);
      assert.equal(stopCalledA, false, 'must NOT stop handed-off H100');
      assert.equal(bStartedDuringDrivePull, true, 'Job B must start on the handed-off H100 BEFORE Job A finishes Drive pull');
      assert.equal(fs.readFileSync(path.join(outA, 'big.npz'), 'utf8'), 'GDRIVE_STREAMED_DATA');

      // Case B: Non-reusable T4 calls `colab stop` BEFORE `rclone move` starts (0 CCU burned during download)
      const outB = path.join(tmpDir, 'outB');
      const orderB = [];
      let execStepB = 0;
      const nonceB = 'gdb02';
      const resB = await runColabJob({
        jobId: 'qjob_gd_stop',
        gpu: 'T4',
        fallbackGpus: [],
        reuseSession: false,
        command: 'python b.py',
        downloadPath: '/content/out',
        outputDir: outB,
        gdriveEnabled: true,
        gdriveConfigPath: confPath,
        gdriveRcloneBin: fakeRclone,
        pollIntervalMs: 0,
        nonce: nonceB,
        sleepFn: async () => {},
        execFn: async (bin, args) => {
          if (bin === fakeRclone) {
            orderB.push(`rclone:${args[0]}`);
            if (args[0] === 'copy') {
              fs.mkdirSync(args[2], { recursive: true });
              fs.writeFileSync(path.join(args[2], 't4.npz'), 'T4_OK');
            }
            return { ok: true, code: 0, stdout: '', stderr: '' };
          }
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'upload') return { ok: true, code: 0, stdout: 'uploaded\n', stderr: '' };
          if (args[0] === 'stop') { orderB.push('colab:stop'); return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' }; }
          if (args[0] === 'exec') {
            execStepB++;
            if (execStepB === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonceB}=911\n`, stderr: '' };
            if (execStepB === 2) return { ok: true, code: 0, stdout: pollStdout(nonceB, { state: 'done', done: { exitCode: 0 }, stat: null, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '', dl: null }), stderr: '' };
            orderB.push('colab:gdrive_push');
            return { ok: true, code: 0, stdout: `__AME_COLAB_GDRIVE_${nonceB}=${JSON.stringify({ ok: true, empty: false, changedCount: 1, totalBytes: 100, isFile: false, snapshot: { 't4.npz': '100:1' } })}\n`, stderr: '' };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(resB.ok, true, resB.error);
      assert.equal(resB.stopped, true);
      assert.deepEqual(orderB.slice(0, 3), ['colab:gdrive_push', 'colab:stop', 'rclone:copy'], 'must stop VM before pulling from Drive with rclone copy');
      assert.equal(fs.readFileSync(path.join(outB, 't4.npz'), 'utf8'), 'T4_OK');

      // Case C: Drive push error falls back cleanly to direct colab download
      const outC = path.join(tmpDir, 'outC');
      let execStepC = 0;
      const nonceC = 'gdc03';
      const resC = await runColabJob({
        jobId: 'qjob_gd_fb',
        gpu: 'T4',
        fallbackGpus: [],
        reuseSession: false,
        command: 'python c.py',
        downloadPath: '/content/out/c.npz',
        outputDir: outC,
        gdriveEnabled: true,
        gdriveConfigPath: confPath,
        gdriveRcloneBin: fakeRclone,
        pollIntervalMs: 0,
        nonce: nonceC,
        sleepFn: async () => {},
        execFn: async (_bin, args) => {
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'upload') return { ok: true, code: 0, stdout: 'uploaded\n', stderr: '' };
          if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
          if (args[0] === 'download') { fs.writeFileSync(args[4], 'FALLBACK_DIRECT_OK'); return { ok: true, code: 0, stdout: 'dl\n', stderr: '' }; }
          if (args[0] === 'exec') {
            execStepC++;
            if (execStepC === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonceC}=912\n`, stderr: '' };
            if (execStepC === 2) return { ok: true, code: 0, stdout: pollStdout(nonceC, { state: 'done', done: { exitCode: 0 }, stat: null, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '', dl: null }), stderr: '' };
            if (execStepC === 3) return { ok: true, code: 0, stdout: `__AME_COLAB_GDRIVE_${nonceC}=${JSON.stringify({ ok: false, error: 'quota exceeded' })}\n`, stderr: '' };
            return { ok: true, code: 0, stdout: pollStdout(nonceC, { state: 'done', done: { exitCode: 0 }, stat: null, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '', dl: { mode: 'file', remotePath: '/content/out/c.npz', isArchive: false, fileName: 'c.npz', totalBytes: 18, changedCount: 1 } }), stderr: '' };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(resC.ok, true, resC.error);
      assert.equal(fs.readFileSync(path.join(outC, 'c.npz'), 'utf8'), 'FALLBACK_DIRECT_OK');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sends periodic heartbeats throughout probing and slow multi-GPU colab new acquisition and cleans up timer on exit', async () => {
    const heartbeats = [];
    const nonce = 'hbacq01';
    const detachedHb = makeSimpleDetachedExec(nonce, { exitCode: 0, logText: 'done\n' });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const mockExec = async (bin, args) => {
      if (args[0] === 'usage') {
        await sleep(60);
        return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
      }
      if (args[0] === 'new') {
        const g = args[args.indexOf('--gpu') + 1];
        await sleep(70);
        if (g !== 'T4') {
          return { ok: false, code: 1, stdout: '', stderr: '[colab] Allocation refused (precondition failed).' };
        }
        return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
      }
      if (args[0] === 'exec') {
        await sleep(30);
        return detachedHb(args);
      }
      if (args[0] === 'stop') {
        return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };

    const res = await runColabJob({
      jobId: 'qjob_hb_acq',
      gpu: 'A100',
      fallbackGpus: ['L4', 'T4'],
      acquireRetries: 0,
      command: 'echo hi',
      nonce,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 25,
      onHeartbeat: (hb) => heartbeats.push(hb),
      execFn: mockExec,
    });

    assert.equal(res.ok, true);
    assert.equal(res.gpu, 'T4');
    const probingHbs = heartbeats.filter((h) => h.phase === 'probing');
    const acquiringHbs = heartbeats.filter((h) => h.phase === 'acquiring');
    const runningHbs = heartbeats.filter((h) => h.phase === 'running');
    assert.ok(probingHbs.length >= 1, `expected probing heartbeats, got ${JSON.stringify(heartbeats)}`);
    assert.ok(acquiringHbs.length >= 3, `expected >=3 acquiring heartbeats during round-0 GPU scan, got ${acquiringHbs.length}`);
    assert.ok(runningHbs.length >= 1, 'expected running heartbeats');

    // Confirm hbTimer was cleared and no more heartbeats fire after return
    const countAtEnd = heartbeats.length;
    await sleep(80);
    assert.equal(heartbeats.length, countAtEnd, 'hbTimer must not leak after runColabJob returns');
  });

  it('calls colab stop when aborted mid-flight during colab new and retries transient colab stop errors', async () => {
    // 1) Abort during in-flight `colab new` must stop the desiredSession and not try fallback GPUs
    const ac = new AbortController();
    const calls = [];
    const nonce = 'abnew01';
    const expectedSession = buildSessionName('qjob_abort_new', nonce);
    let stopTries = 0;

    const rAbortNew = await runColabJob({
      jobId: 'qjob_abort_new',
      gpu: 'A100',
      fallbackGpus: ['L4', 'T4'],
      acquireRetries: 3,
      command: 'echo never',
      nonce,
      signal: ac.signal,
      stopRetryDelayMs: 0,
      execFn: (bin, args, opts = {}) => new Promise((resolve) => {
        calls.push(args);
        if (args[0] === 'usage') {
          return resolve({ ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' });
        }
        if (args[0] === 'new') {
          setTimeout(() => ac.abort(), 20);
          if (opts.signal) {
            opts.signal.addEventListener('abort', () => {
              resolve({ ok: false, code: 130, stdout: '', stderr: 'aborted' });
            }, { once: true });
          }
          return;
        }
        if (args[0] === 'stop') {
          stopTries++;
          if (stopTries === 1) {
            return resolve({ ok: false, code: 1, stdout: '', stderr: 'ConnectionResetError(104, Connection reset by peer)' });
          }
          return resolve({ ok: true, code: 0, stdout: 'stopped\n', stderr: '' });
        }
        resolve({ ok: true, code: 0, stdout: '', stderr: '' });
      }),
    });

    assert.equal(rAbortNew.ok, false);
    assert.equal(rAbortNew.cancelled, true);
    assert.equal(rAbortNew.exitCode, 130);
    assert.equal(rAbortNew.stopped, true);
    assert.equal(stopTries, 2, 'stopSessionBestEffort must retry transient network error');
    assert.equal(calls.filter((c) => c[0] === 'new').length, 1, 'must not try fallback GPUs after abort');
    assert.ok(calls.some((c) => c[0] === 'stop' && c[1] === '--session' && c[2] === expectedSession));
    assert.equal(calls.some((c) => c[0] === 'exec'), false);

    // 2) Speculative stop on already-absent session does not retry 3 times
    const ac2 = new AbortController();
    let absentStopTries = 0;
    const rAbsent = await runColabJob({
      jobId: 'qjob_abort_absent',
      gpu: 'T4',
      fallbackGpus: [],
      command: 'echo never',
      nonce: 'abnew02',
      signal: ac2.signal,
      stopRetryDelayMs: 0,
      execFn: (bin, args, opts = {}) => new Promise((resolve) => {
        if (args[0] === 'usage') return resolve({ ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' });
        if (args[0] === 'new') {
          setTimeout(() => ac2.abort(), 15);
          if (opts.signal) opts.signal.addEventListener('abort', () => resolve({ ok: false, code: 130, stdout: '', stderr: 'aborted' }), { once: true });
          return;
        }
        if (args[0] === 'stop') {
          absentStopTries++;
          return resolve({ ok: false, code: 1, stdout: '', stderr: 'Session not found' });
        }
        resolve({ ok: true, code: 0, stdout: '', stderr: '' });
      }),
    });
    assert.equal(rAbsent.cancelled, true);
    assert.equal(absentStopTries, 1, 'must not waste retries when session is already absent');

    // 3) If colab new succeeds on the same tick abort fires, must still stop and never run exec
    const ac3 = new AbortController();
    const raceCalls = [];
    const rRace = await runColabJob({
      jobId: 'qjob_abort_race',
      gpu: 'T4',
      fallbackGpus: [],
      command: 'echo never',
      nonce: 'abnew03',
      signal: ac3.signal,
      stopRetryDelayMs: 0,
      execFn: async (bin, args) => {
        raceCalls.push(args);
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') {
          ac3.abort();
          return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        }
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rRace.cancelled, true);
    assert.equal(rRace.stopped, true);
    assert.equal(raceCalls.some((c) => c[0] === 'exec'), false);
    assert.equal(raceCalls.filter((c) => c[0] === 'stop').length, 1);
  });
});

describe('mesh-compute-queue Colab provider integration', () => {
  it('routes providerType=colab jobs to gateway machine independently of local GPU busy state and forwards acquire/highMem options', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-colab-'));
    try {
      let curTime = 5000000;
      const dispatched = [];
      const cancelled = [];

      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        getMachineProbe: (m) => (m === 'ubuntu_hpc' ? { hasGpu: true, gpuBusy: true, cpuBusy: true, at: curTime } : null),
        onDispatchRemote: (job) => dispatched.push(job),
        onCancelRemote: (job) => cancelled.push(job),
      });

      const failBefore = q.enqueue({
        providerType: 'colab',
        mode: 'remote',
        command: 'python3 solve.py',
      });
      assert.equal(failBefore.ok, false);
      assert.match(failBefore.msg, /网关机/);

      q.registerProvider({
        id: 'colab',
        name: 'Google Colab (WSL CLI)',
        status: 'active',
        note: '网关机 ubuntu_hpc · 剩余 200.00 CCU',
        meta: {
          machine: 'ubuntu_hpc',
          available: true,
          balanceCcu: 200,
          burnRatePerHour: 0,
          activeRuntimes: 0,
          at: curTime,
        },
      });

      const j1 = q.enqueue({
        providerType: 'colab',
        mode: 'remote',
        colabGpu: 'H100',
        fallbackGpus: ['A100', 'L4'],
        colabHighMem: true,
        acquireRetries: 6,
        acquireWaitSec: 25,
        acquireTimeoutMin: 15,
        maxDurationMin: 90,
        minBalanceCcu: 20,
        downloadPath: 'out/',
        outputDir: '/mnt/nas/colab-out',
        projectId: 'proj_demo',
        label: 'Colab H100 MoM',
        command: 'python3 solve.py',
      });
      assert.equal(j1.ok, true);
      assert.equal(j1.granted, true);
      assert.equal(j1.job.machine, 'ubuntu_hpc');
      assert.equal(j1.job.providerType, 'colab');
      assert.equal(j1.job.colabGpu, 'H100');
      assert.deepEqual(j1.job.fallbackGpus, ['A100', 'L4']);
      assert.equal(j1.job.colabHighMem, true);
      assert.equal(j1.job.acquireRetries, 6);
      assert.equal(j1.job.acquireWaitSec, 25);
      assert.equal(j1.job.acquireTimeoutMin, 15);
      assert.equal(j1.job.outputDir, '/mnt/nas/colab-out');
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].id, j1.job.id);

      curTime += 100;
      const j2 = q.enqueue({
        providerType: 'colab',
        mode: 'remote',
        colabGpu: 'L4',
        fallbackGpus: [],
        acquireRetries: 400,
        acquireTimeoutMin: 1440,
        label: 'Colab L4 Strict',
        command: 'python3 sweep.py',
      });
      assert.equal(j2.ok, true);
      assert.equal(j2.granted, false);
      assert.equal(j2.job.status, 'queued');
      assert.equal(j2.job.acquireRetries, 400);
      assert.equal(j2.job.acquireTimeoutMin, 1440);
      assert.deepEqual(j2.job.fallbackGpus, []);
      assert.match(j2.job.waitReason, /Colab/);

      const jClamp = q.enqueue({
        providerType: 'colab',
        mode: 'remote',
        colabGpu: 'A100',
        acquireRetries: 9999,
        acquireTimeoutMin: 3000,
        label: 'Colab Clamp Check',
        command: 'python3 clamp.py',
      });
      assert.equal(jClamp.ok, true);
      assert.equal(jClamp.job.acquireRetries, 3000);
      assert.equal(jClamp.job.acquireTimeoutMin, 1440);
      q.cancel(jClamp.job.id);

      const done1 = q.complete(j1.job.id, { ok: true, exitCode: 0, durationMs: 42000, tail: 'saved /mnt/nas/colab-out/rcs.npz' });
      assert.equal(done1.ok, true);
      assert.equal(done1.job.status, 'done');
      assert.equal(done1.job.exitCode, 0);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1].id, j2.job.id);

      const c2 = q.cancel(j2.job.id);
      assert.equal(c2.ok, true);
      assert.equal(c2.job.status, 'cancelled');
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0].id, j2.job.id);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reclaimStale sends colab-kill before dispatching next Colab job, and late/unknown Colab heartbeats re-trigger colab-kill (local-agent unaffected)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-colab-reclaim-'));
    try {
      let curTime = 6000000;
      const events = [];
      const cancelled = [];

      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        leaseMs: 60000,
        onDispatchRemote: (job) => events.push(`dispatch:${job.id}`),
        onCancelRemote: (job) => {
          events.push(`kill:${job.id}`);
          cancelled.push(job);
        },
      });

      q.registerProvider({
        id: 'colab',
        name: 'Google Colab (WSL CLI)',
        status: 'active',
        meta: { machine: 'ubuntu_hpc', available: true, balanceCcu: 200, at: curTime },
      });

      const j1 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', command: 'python s11.py', label: 'S11-1' });
      const j2 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', command: 'python s11.py', label: 'S11-2' });
      const localJob = q.enqueue({ machine: 'dell97', providerType: 'local-agent', mode: 'remote', resource: 'gpu', command: 'python local.py' });
      assert.equal(j1.granted, true);
      assert.equal(j2.granted, false);
      assert.equal(localJob.granted, true);
      events.length = 0;

      // Advance past leaseMs without heartbeat -> both j1 (colab) and localJob expire,
      // but ONLY j1 (colab) receives onCancelRemote, and kill:j1 fires BEFORE dispatch:j2.
      curTime += 65000;
      q.reconcile();
      const jobs = q.list({}).jobs;
      assert.equal(jobs.find((x) => x.id === j1.job.id).status, 'failed');
      assert.equal(jobs.find((x) => x.id === j1.job.id).heartbeatLost, true);
      assert.equal(jobs.find((x) => x.id === j2.job.id).status, 'running');
      assert.equal(jobs.find((x) => x.id === localJob.job.id).status, 'failed');
      assert.deepEqual(events, [`kill:${j1.job.id}`, `dispatch:${j2.job.id}`]);

      // Late heartbeat from reclaimed Colab job (e.g. after reconnect) immediately re-issues colab-kill
      const hbLate = q.heartbeat(j1.job.id, { providerType: 'colab', machine: 'ubuntu_hpc' });
      assert.equal(hbLate.killSent, true);
      assert.equal(cancelled.filter((x) => x.id === j1.job.id).length, 2);

      // Late heartbeat from local-agent job does NOT trigger onCancelRemote
      const hbLocal = q.heartbeat(localJob.job.id, { machine: 'dell97' });
      assert.equal(hbLocal.killSent, undefined);
      assert.equal(cancelled.some((x) => x.id === localJob.job.id), false);

      // Heartbeat from an evicted/unknown Colab job also triggers colab-kill
      const hbGhost = q.heartbeat('qjob_ghost_colab', { providerType: 'colab', machine: 'ubuntu_hpc' });
      assert.equal(hbGhost.ok, false);
      assert.equal(hbGhost.killSent, true);
      assert.ok(cancelled.some((x) => x.id === 'qjob_ghost_colab' && x.machine === 'ubuntu_hpc' && x.providerType === 'colab'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('compute-dispatcher re-heartbeats active Colab jobs on reconnect, serializes next job behind stopping job, and stops on shutdown', async () => {
    const sent = [];
    const order = [];
    let releaseStop = null;
    const waitStop = new Promise((r) => { releaseStop = r; });

    const dispatcher = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: (msg) => sent.push(msg),
      isOnline: () => true,
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {} }),
      runColab: async ({ jobId, signal, onHeartbeat }) => {
        order.push(`start:${jobId}`);
        onHeartbeat({ phase: 'acquiring', gpu: 'T4' });
        if (jobId === 'qjob_first') {
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          order.push(`stopping:${jobId}`);
          await waitStop;
          order.push(`stopped:${jobId}`);
          return { ok: false, exitCode: 130, cancelled: true, stopped: true, durationMs: 10, tail: '' };
        }
        await new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        order.push(`stopped:${jobId}`);
        return { ok: false, exitCode: 130, cancelled: true, stopped: true, durationMs: 10, tail: '' };
      },
    });

    dispatcher.runRemoteColab({ jobId: 'qjob_first', command: 'echo 1' });
    // Heartbeat emitted with providerType='colab' and phase='acquiring'
    assert.ok(sent.some((m) => m.t === 'compute-heartbeat' && m.jobId === 'qjob_first' && m.providerType === 'colab' && m.phase === 'acquiring'));

    // Reconnect immediately re-heartbeats active Colab job
    sent.length = 0;
    dispatcher.resetConnection();
    assert.ok(sent.some((m) => m.t === 'compute-heartbeat' && m.jobId === 'qjob_first' && m.providerType === 'colab'));

    // Kill first job, immediately dispatch second job -> second waits until first finishes colab stop
    dispatcher.killRemoteColab('qjob_first');
    dispatcher.runRemoteColab({ jobId: 'qjob_second', command: 'echo 2' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['start:qjob_first', 'stopping:qjob_first']);

    releaseStop();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['start:qjob_first', 'stopping:qjob_first', 'stopped:qjob_first', 'start:qjob_second']);

    // Shutdown aborts active second job and waits for it to stop cleanly
    await dispatcher.shutdownColabJobs(2000);
    assert.deepEqual(order, ['start:qjob_first', 'stopping:qjob_first', 'stopped:qjob_first', 'start:qjob_second', 'stopped:qjob_second']);
  });

  it('survives multiple streaming/proxy disconnects during detached polling and persists full job.log + incremental sync', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-resilient-'));
    try {
      const nonce = 'reconn01';
      let curTime = 1000000;
      let execCalls = 0;
      let stopCalls = 0;
      const downloadedRemotes = [];
      const line1 = 'step 10000 energy -10 dB\n';
      const line2 = 'step 120000 energy -40 dB\nSELFCHECK OK\n';
      const b1 = Buffer.from(line1, 'utf8');
      const b2 = Buffer.from(line2, 'utf8');

      const mockExec = async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') {
          execCalls++;
          // 1: launch (then advance clock > syncIntervalMs so poll #1 triggers incremental sync)
          if (execCalls === 1) {
            curTime += 610000;
            return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce}=777\n`, stderr: '' };
          }
          // 2: running + first log chunk + incremental sync payload
          if (execCalls === 2) {
            return {
              ok: true,
              code: 0,
              stdout: pollStdout(nonce, {
                state: 'running',
                done: null,
                stat: { memTotalMiB: 12978, hostUsedMiB: 5200, peakHostMemMiB: 5200, peakProcRssMiB: 4100 },
                logOffset: 0,
                logNextOffset: b1.length,
                logTotalBytes: b1.length,
                logB64: b1.toString('base64'),
                dl: { mode: 'file', remotePath: '/content/out/partial.npz', isArchive: false, fileName: 'partial.npz', totalBytes: 10, changedCount: 1, snapshot: { '__file__': '10:100' } },
              }),
              stderr: '',
            };
          }
          // 3, 4, 5: 3 consecutive proxy disconnects (RuntimeError: Connection was lost.)
          if (execCalls >= 3 && execCalls <= 5) {
            return { ok: false, code: 1, stdout: '', stderr: 'RuntimeError: Connection was lost.' };
          }
          // 6: reconnected to SAME session! Job finished while disconnected.
          if (execCalls === 6) {
            return {
              ok: true,
              code: 0,
              stdout: pollStdout(nonce, {
                state: 'done',
                done: { exitCode: 0, oomSuspected: false, memTotalMiB: 12978, peakHostMemMiB: 8400, peakProcRssMiB: 7200 },
                stat: null,
                logOffset: b1.length,
                logNextOffset: b1.length + b2.length,
                logTotalBytes: b1.length + b2.length,
                logB64: b2.toString('base64'),
                dl: null,
              }),
              stderr: '',
            };
          }
          // 7: final download prep
          return {
            ok: true,
            code: 0,
            stdout: pollStdout(nonce, {
              state: 'done',
              done: { exitCode: 0, memTotalMiB: 12978, peakHostMemMiB: 8400, peakProcRssMiB: 7200 },
              stat: null,
              logOffset: b1.length + b2.length,
              logNextOffset: b1.length + b2.length,
              logTotalBytes: b1.length + b2.length,
              logB64: '',
              dl: { mode: 'file', remotePath: '/content/out/final.npz', isArchive: false, fileName: 'final.npz', totalBytes: 20, changedCount: 1 },
            }),
            stderr: '',
          };
        }
        if (args[0] === 'download') {
          downloadedRemotes.push(args[3]);
          fs.writeFileSync(args[4], `DATA:${args[3]}`);
          return { ok: true, code: 0, stdout: 'downloaded\n', stderr: '' };
        }
        if (args[0] === 'stop') {
          stopCalls++;
          return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
        }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      };

      // Advance curTime before poll #1 so wantSync triggers on poll #1
      curTime += 700000;
      const res = await runColabJob({
        jobId: 'qjob_reconn',
        gpu: 'T4',
        fallbackGpus: [],
        command: 'python run_fdtd.py',
        downloadPath: '/content/out',
        outputDir: outDir,
        pollIntervalMs: 0,
        pollRetryDelayMs: 0,
        syncIntervalMs: 600000,
        now: () => curTime,
        sleepFn: async () => {},
        nonce,
        execFn: mockExec,
      });

      assert.equal(res.ok, true);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stopped, true);
      assert.equal(stopCalls, 1, 'must NOT call colab stop during transient disconnects');
      assert.equal(res.peakHostMemMiB, 8400);
      assert.equal(res.memPeakGiB, 8.2);
      assert.deepEqual(downloadedRemotes, ['/content/out/partial.npz', '/content/out/final.npz']);
      const fullLog = fs.readFileSync(path.join(outDir, 'job.log'), 'utf8');
      assert.ok(fullLog.includes('step 10000 energy -10 dB'));
      assert.ok(fullLog.includes('轮询断连（第 1 次'));
      assert.ok(fullLog.includes('SELFCHECK OK'));
      assert.equal(fs.existsSync(path.join(outDir, '_INCOMPLETE.json')), false);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('tolerates up to 15 minutes of continuous poll disconnects before failing and stopping the runtime', async () => {
    // 1) 14 minutes of consecutive disconnects -> still recovers when network returns at minute 14
    let t1 = 1000000;
    let calls1 = 0;
    const nonce1 = 'disc14m';
    const rOk = await runColabJob({
      jobId: 'qjob_disc_14m',
      gpu: 'T4',
      fallbackGpus: [],
      command: 'python solve.py',
      pollIntervalMs: 0,
      pollRetryDelayMs: 60000,
      now: () => t1,
      sleepFn: async (ms) => { t1 += ms; },
      nonce: nonce1,
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') {
          calls1++;
          if (calls1 === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce1}=900\n`, stderr: '' };
          if (calls1 <= 15) return { ok: false, code: 1, stdout: '', stderr: 'RuntimeError: Connection was lost.' };
          return {
            ok: true,
            code: 0,
            stdout: pollStdout(nonce1, {
              state: 'done',
              done: { exitCode: 0, memTotalMiB: 12978, peakHostMemMiB: 4000, peakProcRssMiB: 3000 },
              stat: null, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '', dl: null,
            }),
            stderr: '',
          };
        }
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rOk.ok, true, `should survive 14m outage, got: ${rOk.error}`);
    assert.equal(rOk.stopped, true);

    // 2) Continuous outage >= 15 minutes -> fails cleanly and stops the runtime
    let t2 = 2000000;
    let calls2 = 0;
    let stopped2 = 0;
    const nonce2 = 'disc16m';
    const rFail = await runColabJob({
      jobId: 'qjob_disc_16m',
      gpu: 'T4',
      fallbackGpus: [],
      command: 'python solve.py',
      pollIntervalMs: 0,
      pollRetryDelayMs: 60000,
      now: () => t2,
      sleepFn: async (ms) => { t2 += ms; },
      nonce: nonce2,
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') {
          calls2++;
          if (calls2 === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce2}=901\n`, stderr: '' };
          return { ok: false, code: 1, stdout: '', stderr: 'RuntimeError: Connection was lost.' };
        }
        if (args[0] === 'stop') { stopped2++; return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' }; }
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rFail.ok, false);
    assert.equal(rFail.stopped, true);
    assert.equal(stopped2, 1);
    assert.match(rFail.error, /连续失联 15 分钟/);
  });

  it('immediately fails over control queries (poll/stop/usage) to controlFallbackProxies without ever using them for upload or download', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-fbproxy-'));
    try {
      const nonce = 'fbprx01';
      const usedProxies = [];
      let execStep = 0;

      const res = await runColabJob({
        jobId: 'qjob_fbproxy',
        gpu: 'T4',
        fallbackGpus: [],
        command: 'echo ok',
        uploadPaths: ['solve.py'],
        downloadPath: '/content/out.npz',
        outputDir: outDir,
        proxy: 'http://192.168.114.1:7890',
        controlFallbackProxies: ['http://192.168.114.1:7891', 'http://192.168.114.1:7896'],
        pollIntervalMs: 0,
        pollRetryDelayMs: 0,
        stopRetryDelayMs: 0,
        sleepFn: async () => {},
        nonce,
        execFn: async (bin, args, opts = {}) => {
          const p = (opts.env && opts.env.HTTPS_PROXY) || '';
          usedProxies.push({ cmd: args[0], proxy: p });
          if (args[0] === 'usage') {
            if (p.endsWith(':7890')) {
              return { ok: true, code: 0, stdout: "[colab] Warning: failed to fetch compute-unit info: HTTPSConnectionPool(host='colab.research.google.com', port=443): Max retries exceeded with url: /tun/m/ccu-info\n", stderr: '' };
            }
            return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          }
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'upload') return { ok: true, code: 0, stdout: 'uploaded\n', stderr: '' };
          if (args[0] === 'exec') {
            execStep++;
            if (execStep === 1) return { ok: true, code: 0, stdout: `__AME_COLAB_LAUNCHED_${nonce}=111\n`, stderr: '' };
            // First poll fails on 7890 and 7891, immediately succeeds on 7896 (GCP) with zero retry sleep!
            if (p.endsWith(':7890') || p.endsWith(':7891')) {
              return { ok: false, code: 1, stdout: '', stderr: 'RuntimeError: Connection was lost.' };
            }
            return {
              ok: true,
              code: 0,
              stdout: pollStdout(nonce, {
                state: 'done',
                done: { exitCode: 0, memTotalMiB: 12978, peakHostMemMiB: 3000, peakProcRssMiB: 2000 },
                stat: null, logOffset: 0, logNextOffset: 0, logTotalBytes: 0, logB64: '',
                dl: { mode: 'file', remotePath: '/content/out.npz', isArchive: false, fileName: 'out.npz', totalBytes: 8, changedCount: 1 },
              }),
              stderr: '',
            };
          }
          if (args[0] === 'download') {
            // Even if download fails once on 7890, retry MUST stay on 7890 and NEVER use 7891/7896!
            if (usedProxies.filter((x) => x.cmd === 'download').length === 1) {
              return { ok: false, code: 1, stdout: '', stderr: '408 Client Error: Request Timeout' };
            }
            fs.writeFileSync(args[4], 'DATA1234');
            return { ok: true, code: 0, stdout: 'downloaded\n', stderr: '' };
          }
          if (args[0] === 'stop') {
            if (p.endsWith(':7890')) return { ok: false, code: 1, stdout: '', stderr: 'ConnectionResetError' };
            return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.stopped, true);
      assert.equal(fs.readFileSync(path.join(outDir, 'out.npz'), 'utf8'), 'DATA1234');
      assert.ok(usedProxies.some((x) => x.cmd === 'exec' && x.proxy.endsWith(':7896')), 'poll must fail over immediately to 7896');
      assert.ok(usedProxies.some((x) => x.cmd === 'stop' && x.proxy.endsWith(':7891')), 'stop must fail over immediately when 7890 fails');
      assert.equal(usedProxies.filter((x) => x.cmd === 'upload' && !x.proxy.endsWith(':7890')).length, 0, 'upload must NEVER use fallback proxies');
      assert.equal(usedProxies.filter((x) => x.cmd === 'download' && !x.proxy.endsWith(':7890')).length, 0, 'download must NEVER use fallback proxies (esp. metered GCP)');
      assert.ok(fs.readFileSync(path.join(outDir, 'job.log'), 'utf8').includes('192.168.114.1:7896'));
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('unconditionally rescues artifacts on OOM (-9/137/247), writes _INCOMPLETE.json, and reports clear OOM/RAM diagnostics', async () => {
    assert.equal(isOomExitCode(-9), true);
    assert.equal(isOomExitCode(137), true);
    assert.equal(isOomExitCode(247), true);
    assert.equal(isOomExitCode(1), false);
    assert.equal(isSessionGoneError("Session 'ame_x' not found"), true);
    assert.equal(isSessionGoneError('RuntimeError: Connection was lost.'), false);
    assert.equal(buildColabEnv({}, 'http://127.0.0.1:10809').HTTPS_PROXY, 'http://127.0.0.1:10809');

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-oom-'));
    try {
      const nonce = 'oom247';
      const detached = makeSimpleDetachedExec(nonce, {
        exitCode: 247,
        logText: 'FDTD run: 126800 steps 3236.0s\nCFD30 rc -9\n',
        doneExtra: { oomSuspected: true, oomKillCount: 1, memTotalMiB: 12978, peakHostMemMiB: 12810, peakProcRssMiB: 11900 },
        dl: { mode: 'file', remotePath: '/content/out/partial_s11.npz', isArchive: false, fileName: 'partial_s11.npz', totalBytes: 128, changedCount: 1 },
      });

      const res = await runColabJob({
        jobId: 'qjob_oom247',
        gpu: 'T4',
        fallbackGpus: [],
        command: 'python run_cfd30.py',
        downloadPath: '/content/out',
        outputDir: outDir,
        pollIntervalMs: 0,
        nonce,
        sleepFn: async () => {},
        execFn: async (bin, args) => {
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
          if (args[0] === 'exec') return detached(args);
          if (args[0] === 'download') {
            fs.writeFileSync(args[4], 'RESCUED_S11_DATA');
            return { ok: true, code: 0, stdout: 'downloaded\n', stderr: '' };
          }
          if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped\n', stderr: '' };
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });

      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 247);
      assert.equal(res.oomSuspected, true);
      assert.equal(res.stopped, true);
      assert.equal(res.downloadedFiles, 1);
      assert.match(res.error, /疑似主机内存溢出/);
      assert.match(res.error, /colabHighMem: true/);
      assert.match(res.error, /_INCOMPLETE\.json/);
      assert.equal(fs.readFileSync(path.join(outDir, 'partial_s11.npz'), 'utf8'), 'RESCUED_S11_DATA');
      assert.ok(fs.readFileSync(path.join(outDir, 'job.log'), 'utf8').includes('FDTD run: 126800 steps'));
      const marker = JSON.parse(fs.readFileSync(path.join(outDir, '_INCOMPLETE.json'), 'utf8'));
      assert.equal(marker.incomplete, true);
      assert.equal(marker.oomSuspected, true);
      assert.equal(marker.exitCode, 247);
      assert.equal(marker.peakHostMemMiB, 12810);
      assert.equal(marker.downloadedFiles, 1);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('tracks GPU allocation success rates in colab-stats and supports safe same-batch session reuse with idle auto-stop watchdog', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-reuse-'));
    try {
      // 1) colab-stats persistence & summary
      const nowMs = Date.UTC(2026, 11, 26, 2, 0, 0); // 10:00 UTC+8 -> 06-12 block
      const stats = createColabStats({ dataDir: tmp, now: () => nowMs });
      stats.record([
        { at: nowMs, gpu: 'A100', outcome: 'capacity', latencyMs: 1200 },
        { at: nowMs, gpu: 'T4', outcome: 'ok', latencyMs: 8000 },
        { at: nowMs, gpu: 'T4', outcome: 'capacity', latencyMs: 2000 },
      ]);
      const reloaded = createColabStats({ dataDir: tmp, now: () => nowMs });
      const sum = reloaded.summary(nowMs);
      assert.equal(sum.totalAttempts, 3);
      assert.equal(sum.byGpu.A100.successRatePct, 0);
      assert.equal(sum.byGpu.T4.successRatePct, 50);
      assert.equal(sum.byGpu.T4.byHourBlock['06-12'], '1/2');

      // 2) Queue hands off reusable session to compatible queued job in same batchId, and stops it when batch ends
      const dispatched = [];
      const stoppedIdle = [];
      let curTime = 7000000;
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        onDispatchRemote: (job) => dispatched.push({ ...job }),
        onStopColabSession: (s) => stoppedIdle.push(s),
      });
      q.registerProvider({ id: 'colab', status: 'active', meta: { machine: 'ubuntu_hpc', available: true, at: curTime } });

      const j1 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', fallbackGpus: [], colabHighMem: true, reuseSession: true, batchId: 'B_SHORT', command: 'echo 1' });
      const j2 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', fallbackGpus: [], colabHighMem: true, reuseSession: true, batchId: 'B_SHORT', command: 'echo 2' });
      assert.equal(j1.granted, true);
      assert.equal(j2.granted, false);

      // Complete j1 with reusable session -> j2 is immediately dispatched WITH reuseSessionId, NO stop sent
      q.complete(j1.job.id, { ok: true, exitCode: 0, reusableSessionId: 'ame_batch_sess1', colabActiveGpu: 'T4' });
      assert.equal(stoppedIdle.length, 0);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1].id, j2.job.id);
      assert.equal(dispatched[1].reuseSessionId, 'ame_batch_sess1');
      assert.equal(dispatched[1].reuseGpu, 'T4');

      // An empty queue preserves the session until expiry or an incompatible dispatch.
      q.complete(j2.job.id, { ok: true, exitCode: 0, reusableSessionId: 'ame_batch_sess1', colabActiveGpu: 'T4' });
      assert.equal(stoppedIdle.length, 0);
      assert.equal(q.colabHold().jobId, j2.job.id);
      q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', reuseSession: true, batchId: 'OTHER', command: 'echo 3' });
      assert.equal(stoppedIdle.length, 1);
      assert.equal(stoppedIdle[0].sessionId, 'ame_batch_sess1');

      // 3) Runner reuses live session without calling `colab new`, and keeps session when keepSessionOnSuccess=true
      const nonce = 'reus01';
      const det = makeSimpleDetachedExec(nonce, { exitCode: 0, logText: 'fast\n' });
      const reuseCalls = [];
      const rReuse = await runColabJob({
        jobId: 'qjob_reused',
        gpu: 'T4',
        fallbackGpus: [],
        reuseSessionId: 'ame_batch_sess1',
        reuseGpu: 'T4',
        keepSessionOnSuccess: true,
        command: 'echo fast',
        pollIntervalMs: 0,
        nonce,
        execFn: async (bin, args) => {
          reuseCalls.push(args);
          if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
          if (args[0] === 'status') return { ok: true, code: 0, stdout: 'Session READY\n', stderr: '' };
          if (args[0] === 'exec') return det(args);
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(rReuse.ok, true);
      assert.equal(rReuse.reusedSession, true);
      assert.equal(rReuse.sessionKept, true);
      assert.equal(rReuse.stopped, false);
      assert.equal(reuseCalls.some((c) => c[0] === 'new'), false, 'must skip colab new when reusing live session');
      assert.equal(reuseCalls.some((c) => c[0] === 'stop'), false, 'must hand session to dispatcher watchdog');

      for (const [gpu, reuseSession, expected] of [
        ['A100', 'auto', true], ['G4', 'auto', true], ['H100', false, false], ['T4', true, true], ['T4', 'auto', false],
      ]) {
        const failedExec = makeSimpleDetachedExec(nonce, { exitCode: 1 });
        const calls = [];
        const result = await runColabJob({
          jobId: 'qjob_script', gpu, fallbackGpus: [], reuseSession, reuseSessionId: 'ame_batch_sess1',
          reuseGpu: gpu, command: 'exit 1', pollIntervalMs: 0, nonce,
          execFn: async (bin, args) => {
            calls.push(args[0]);
            if (args[0] === 'exec') return failedExec(args);
            return { ok: true, code: 0, stdout: args[0] === 'usage' ? 'Current balance: 200.00 compute units' : 'Session READY', stderr: '' };
          },
        });
        assert.equal(result.ok, false);
        assert.equal(result.exitCode, 1);
        assert.equal(result.sessionKept, expected, gpu + ' ' + result.error);
        assert.equal(calls.includes('stop'), !expected);
      }

      // 4) Dispatcher local idle auto-stop watchdog guarantees billing stop even if server never sends colab-stop-session
      const watchdogStopped = [];
      const disp = createComputeDispatcher({
        controlOn: () => true,
        sendJSON: () => {},
        isOnline: () => true,
        createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {} }),
        idleReuseStopMs: 30,
        stopColab: async (sid) => { watchdogStopped.push(sid); return { stopped: true, stopError: '' }; },
        runColab: async () => ({
          ok: true, exitCode: 0, gpu: 'T4', sessionId: 'ame_watchdog_sess', sessionKept: true, stopped: false, durationMs: 10, tail: '',
        }),
      });
      disp.runRemoteColab({ jobId: 'qjob_wd1', command: 'echo ok', reuseSession: true });
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(watchdogStopped, ['ame_watchdog_sess']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('uses constant-step jittered polling (no 1.5^round backoff to 180s) and admits up to 4 disjoint Colab GPUs with dynamic lock contraction', async () => {
    // 1) Constant-step jittered polling: round 0, 5, 20, 100 all stay at 30s (rng=0.5 -> 1.0x), never blowing up to 180s
    assert.equal(computeAcquireBackoffMs(0, 30, () => 0.5), 30000);
    assert.equal(computeAcquireBackoffMs(5, 30, () => 0.5), 30000);
    assert.equal(computeAcquireBackoffMs(20, 30, () => 0.5), 30000);
    assert.equal(computeAcquireBackoffMs(100, 30, () => 0.5), 30000);
    assert.equal(computeAcquireBackoffMs(10, 30, () => 0), 25500);
    assert.equal(computeAcquireBackoffMs(10, 30, () => 1), 34500);
    assert.equal(computeAcquireBackoffMs(10, 300, () => 0.5), 300000);

    // 2) Multi-GPU disjoint concurrent admission (default cap 4) + dynamic lock contraction on heartbeat
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cq-multi-'));
    try {
      let curTime = 8000000;
      const dispatched = [];
      const q = createComputeQueue({
        dataDir: tmp,
        now: () => curTime,
        onDispatchRemote: (job) => dispatched.push(job.id),
      });
      q.registerProvider({ id: 'colab', status: 'active', meta: { machine: 'ubuntu_hpc', available: true, at: curTime } });

      // Lane 1: H100 -> [A100, G4]
      const jBig = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'H100', fallbackGpus: ['A100', 'G4'], label: 'Big-XL', command: 'python xl.py' });
      // Lane 2: L4 strict (disjoint -> admitted immediately in parallel!)
      const jL4 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'L4', fallbackGpus: [], label: 'Mid-L4', command: 'python mid.py' });
      // Lane 3: G4 strict (overlaps jBig's acquiring fallback -> queued to prevent 412)
      const jG4 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'G4', fallbackGpus: [], label: 'Big-G4', command: 'python g4.py' });
      // Lane 4: T4 strict (disjoint -> admitted immediately!)
      const jT4 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'T4', fallbackGpus: [], label: 'Small-T4', command: 'python t4.py' });
      assert.equal(jBig.granted, true);
      assert.equal(jL4.granted, true);
      assert.equal(jG4.granted, false);
      assert.match(jG4.job.waitReason, /G4.*412/);
      assert.equal(jT4.granted, true);

      // jBig locks onto A100 via heartbeat -> releases H100/G4 from its lock -> jG4 is immediately admitted (4th concurrent lane!)
      q.heartbeat(jBig.job.id, { providerType: 'colab', machine: 'ubuntu_hpc', phase: 'running', colabGpuActive: 'A100', colabSessionId: 'sess_a100' });
      const jobsAfterHb = q.list({}).jobs;
      assert.equal(jobsAfterHb.find((j) => j.id === jG4.job.id).status, 'running');
      assert.ok(dispatched.includes(jG4.job.id));

      // 5th disjoint GPU (H100) hits default maxConcurrent=4 cap
      const jH100 = q.enqueue({ providerType: 'colab', mode: 'remote', colabGpu: 'H100', fallbackGpus: [], label: 'Fifth-H100', command: 'python h100.py' });
      assert.equal(jH100.granted, false);
      assert.match(jH100.job.waitReason, /4/);

      // Provider metadata exposes live running count & maxConcurrent=4
      const colabProv = q.list({}).providers.find((p) => p.id === 'colab');
      assert.equal(colabProv.meta.maxConcurrent, 4);
      assert.equal(colabProv.meta.runningCount, 4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // 3) Gateway dispatcher: stopping A100 does NOT block launching disjoint L4, but still serializes another A100
    let releaseA100Stop;
    const waitA100Stop = new Promise((r) => { releaseA100Stop = r; });
    const started = [];
    const disp = createComputeDispatcher({
      controlOn: () => true,
      sendJSON: () => {},
      isOnline: () => true,
      createQjobs: () => ({ start: () => ({ ok: true }), kill: () => {} }),
      runColab: async ({ jobId, signal }) => {
        started.push(jobId);
        if (jobId === 'qjob_a100_1') {
          await new Promise((res) => signal.addEventListener('abort', res, { once: true }));
          await waitA100Stop;
          return { ok: false, exitCode: 130, cancelled: true, stopped: true, durationMs: 5, tail: '' };
        }
        return { ok: true, exitCode: 0, gpu: jobId.includes('l4') ? 'L4' : 'A100', stopped: true, durationMs: 5, tail: '' };
      },
    });
    disp.runRemoteColab({ jobId: 'qjob_a100_1', gpu: 'A100', fallbackGpus: [], command: 'echo a1' });
    disp.killRemoteColab('qjob_a100_1');
    // Immediately dispatch L4 (disjoint) and A100 #2 (same GPU)
    disp.runRemoteColab({ jobId: 'qjob_l4_1', gpu: 'L4', fallbackGpus: [], command: 'echo l4' });
    disp.runRemoteColab({ jobId: 'qjob_a100_2', gpu: 'A100', fallbackGpus: [], command: 'echo a2' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(started, ['qjob_a100_1', 'qjob_l4_1'], 'L4 must start immediately while A100 #1 is stopping, while A100 #2 waits');
    releaseA100Stop();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(started, ['qjob_a100_1', 'qjob_l4_1', 'qjob_a100_2']);
  });

  it('literature downloads recovers Zotero item key when createItems times out after SQLite commit (127.0.0.1 没有回应)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-lit-recover-'));
    try {
      let itemInZotero = null;
      const queuedInLibrary = [];
      const dl = createDownloads({
        dir: tmp,
        api: {
          canWrite: () => true,
          createItems: async () => {
            // Simulate Zotero writing the item to SQLite, then timing out on HTTP/1.0 response
            itemInZotero = { key: 'ZRDT6YRP', title: 'Open-Ended Coaxial Probe: Model Limitations', doi: '10.1109/tim.2008.917683' };
            throw new Error('127.0.0.1 没有回应');
          },
        },
        mirror: {
          findDoi: (doi) => (itemInZotero && itemInZotero.doi === doi ? itemInZotero : null),
          refresh: async () => {},
          collectionByName: () => ({ key: 'COL_DL' }),
        },
        fulltext: { hasPdf: () => false },
        pdfq: {
          status: () => ({ enabled: true, today: 0 }),
          add: (key, info) => { queuedInLibrary.push({ key, ...info }); return true; },
          info: () => ({ state: 'waiting', ahead: 0 }),
        },
        fetchPdf: async () => null,
        lookups: [async (doi) => ({ doi, title: 'Open-Ended Coaxial Probe: Model Limitations', authors: ['Test'], year: 2008 })],
      });

      const sub = dl.submit(['10.1109/tim.2008.917683']);
      assert.equal(sub.ok, true);
      await dl.kick();
      assert.equal(queuedInLibrary.length, 1);
      assert.equal(queuedInLibrary[0].key, 'ZRDT6YRP');
      const listed = dl.list({});
      assert.equal(listed[0].state, 'waiting');
      assert.equal(listed[0].key, 'ZRDT6YRP');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
