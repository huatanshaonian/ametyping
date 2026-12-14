'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  findColabBin,
  stripUpdateBanner,
  parseColabUsage,
  parseSessionId,
  buildSessionName,
  classifyProvisionError,
  normalizeUploadSpec,
  buildExecWrapperScript,
  parseExecMarkers,
  probeColabUsage,
  runColabJob,
} = require('../agent/colab-runner');
const { createComputeQueue } = require('../server/mesh-compute-queue');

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

  it('uses real CLI signatures: new --session, upload <local> <remote>, exec --timeout 0 -f, download <remote> <localFile>, and stop', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-colab-out-'));
    try {
      const calls = [];
      let wrapperContent = '';
      const nonce = 'testnonce01';
      const expectedSession = buildSessionName('qjob_fallback', nonce);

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
          assert.ok(fIdx > 0 && args[fIdx + 1], 'exec must pass -f <wrapper.py>');
          assert.ok(args.includes('--timeout') && args[args.indexOf('--timeout') + 1] === '0', 'exec must disable 30s default timeout');
          wrapperContent = fs.readFileSync(args[fIdx + 1], 'utf8');
          return {
            ok: true,
            code: 0,
            stdout: [
              'RCS converged: -18.4 dBsm',
              `__AME_COLAB_DL_FILE_${nonce}=/content/results/out.npz`,
              `__AME_COLAB_EXIT_${nonce}=0`,
            ].join('\n'),
            stderr: '',
          };
        }
        if (args[0] === 'download') {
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
      assert.equal(res.tail.includes('__AME_COLAB_EXIT_'), false);
      assert.ok(wrapperContent.includes('python3 solve.py --freq 10e9'));

      assert.deepEqual(calls.map((c) => c[0]), ['usage', 'new', 'new', 'upload', 'exec', 'download', 'stop']);
      assert.deepEqual(calls[1], ['new', '--session', expectedSession, '--gpu', 'A100', '--high-mem']);
      assert.deepEqual(calls[2], ['new', '--session', expectedSession, '--gpu', 'L4', '--high-mem']);
      assert.deepEqual(calls[3], ['upload', '--session', expectedSession, 'solve.py', '/content/solve.py']);
      assert.equal(calls[5][0], 'download');
      assert.equal(calls[5][1], '--session');
      assert.equal(calls[5][2], expectedSession);
      assert.equal(calls[5][3], '/content/results/out.npz');
      assert.equal(calls[5][4], path.join(outDir, 'out.npz'));
      assert.deepEqual(calls[6], ['stop', '--session', expectedSession]);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('catches non-zero remote exit codes and missing sentinel even when colab exec CLI exits 0', async () => {
    const nonce1 = 'failrc01';
    const rNonZero = await runColabJob({
      jobId: 'qjob_rc2',
      gpu: 'T4',
      command: 'python3 bad.py',
      nonce: nonce1,
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') return { ok: true, code: 0, stdout: `Traceback...\n__AME_COLAB_EXIT_${nonce1}=2\n`, stderr: '' };
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rNonZero.ok, false);
    assert.equal(rNonZero.exitCode, 2);
    assert.equal(rNonZero.stopped, true);
    assert.match(rNonZero.error, /退出码 2/);

    const nonce2 = 'oomkill2';
    const rMissingMarker = await runColabJob({
      jobId: 'qjob_oom',
      gpu: 'T4',
      command: 'python3 oom.py',
      nonce: nonce2,
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 100.00 compute units\n', stderr: '' };
        if (args[0] === 'new') return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        if (args[0] === 'exec') return { ok: true, code: 0, stdout: 'Killed\n', stderr: '' };
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rMissingMarker.ok, false);
    assert.equal(rMissingMarker.exitCode, 1);
    assert.equal(rMissingMarker.stopped, true);
    assert.match(rMissingMarker.error, /未收到退出码标记/);
  });

  it('implements classified GPU acquire retries: retries 412, drops 400 entitlement errors, and aborts on 429 cooldown', async () => {
    assert.equal(classifyProvisionError("Backend rejected accelerator 'H100'. You may not have quota or entitlement"), 'entitlement');
    assert.equal(classifyProvisionError('HTTP 429 Too Many Requests: usage limits reached'), 'cooldown');
    assert.equal(classifyProvisionError('Allocation refused (precondition failed)'), 'capacity');

    // 1) H100 rejected by 400 (dropped), A100 gets 412 on round 0 then succeeds on round 1
    const sleepWaits = [];
    const newCalls = [];
    const nonce = 'retry01';
    let a100Tries = 0;
    const rRetry = await runColabJob({
      jobId: 'qjob_grab',
      gpu: 'H100',
      fallbackGpus: ['A100'],
      acquireRetries: 3,
      acquireWaitSec: 20,
      command: 'echo hi',
      nonce,
      rng: () => 0.5,
      sleepFn: async (ms) => { sleepWaits.push(ms); },
      execFn: async (bin, args) => {
        if (args[0] === 'usage') return { ok: true, code: 0, stdout: 'Current balance: 200.00 compute units\n', stderr: '' };
        if (args[0] === 'new') {
          const g = args[args.indexOf('--gpu') + 1];
          newCalls.push(g);
          if (g === 'H100') {
            return { ok: false, code: 1, stdout: '', stderr: "[colab] Backend rejected accelerator 'H100'. You may not have quota or entitlement" };
          }
          a100Tries++;
          if (a100Tries === 1) {
            return { ok: false, code: 1, stdout: '', stderr: '[colab] Allocation refused (precondition failed).' };
          }
          return { ok: true, code: 0, stdout: '[colab] Session READY.\n', stderr: '' };
        }
        if (args[0] === 'exec') return { ok: true, code: 0, stdout: `hi\n__AME_COLAB_EXIT_${nonce}=0\n`, stderr: '' };
        if (args[0] === 'stop') return { ok: true, code: 0, stdout: 'stopped', stderr: '' };
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(rRetry.ok, true);
    assert.equal(rRetry.gpu, 'A100');
    assert.deepEqual(newCalls, ['H100', 'A100', 'A100']); // H100 was NOT retried on round 1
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

  it('force-stops runtime on maxDurationMin timeout and on external AbortSignal cancellation', async () => {
    const nonce1 = 'to01';
    const sess1 = buildSessionName('qjob_timeout', nonce1);
    const timeoutCalls = [];
    const slowExec = (bin, args, opts = {}) => new Promise((resolve) => {
      timeoutCalls.push(args);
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
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            resolve({ ok: false, code: 137, stdout: '', stderr: 'aborted' });
          }, { once: true });
        }
        return;
      }
      resolve({ ok: true, code: 0, stdout: '', stderr: '' });
    });

    const rTimeout = await runColabJob({
      jobId: 'qjob_timeout',
      gpu: 'T4',
      command: 'sleep 999',
      maxDurationMin: 0.001, // ~60ms
      nonce: nonce1,
      execFn: slowExec,
    });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.timedOut, true);
    assert.equal(rTimeout.exitCode, 124);
    assert.equal(rTimeout.stopped, true);
    assert.ok(timeoutCalls.some((c) => c[0] === 'stop' && c[2] === sess1));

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
      let wrapperCode = '';
      const nonce = 'chk001';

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
          wrapperCode = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8');
          const partsMeta = JSON.stringify({
            parts: ['/content/_ame_dl_chk001.part000', '/content/_ame_dl_chk001.part001'],
            isArchive: false,
            fileName: 'result.bin',
            totalBytes: 12,
          });
          return {
            ok: true,
            code: 0,
            stdout: `ok\n__AME_COLAB_DL_PARTS_${nonce}=${partsMeta}\n__AME_COLAB_EXIT_${nonce}=0\n`,
            stderr: '',
          };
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
        nonce,
        sleepFn: async () => {},
        execFn: mockExec,
      });

      assert.equal(res.ok, true);
      assert.equal(uploadedChunks.length, 3);
      assert.deepEqual(uploadedChunks.map((c) => c.size), [1000, 1000, 500]);
      assert.ok(wrapperCode.includes('_ame_chunked_uploads'));
      assert.equal(fs.readFileSync(path.join(outDir, 'result.bin'), 'utf8'), 'HELLO_WORLD!');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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
        label: 'Colab L4 Strict',
        command: 'python3 sweep.py',
      });
      assert.equal(j2.ok, true);
      assert.equal(j2.granted, false);
      assert.equal(j2.job.status, 'queued');
      assert.deepEqual(j2.job.fallbackGpus, []);
      assert.match(j2.job.waitReason, /Colab/);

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
});
