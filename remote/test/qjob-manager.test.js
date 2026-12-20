'use strict';
// Queue jobs that outlive the agent (agent/qjob-manager.js + agent/qjob-runner.js): real runner processes, detached mode.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createQjobManager, readTail } = require('../agent/qjob-manager');
const { runJob, readOomKills } = require('../agent/qjob-runner');

const NODE = `"${process.execPath}"`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 15000, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(step);
  }
  return false;
}

const roots = [];
function tmpRoot() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'qjob-test-'));
  roots.push(r);
  return r;
}
afterEach(() => {
  while (roots.length) { try { fs.rmSync(roots.pop(), { recursive: true, force: true }); } catch {} }
});

function mk(root, extra = {}) {
  const sent = [];
  let online = true;
  let shift = 0;
  const m = createQjobManager({
    root,
    useSystemd: false,
    autoTimers: false,
    sendJSON: (o) => sent.push(o),
    isOnline: () => online,
    now: () => Date.now() + shift,
    ...extra,
  });
  return { m, sent, setOnline: (v) => { online = v; }, advance: (ms) => { shift += ms; } };
}

describe('qjob-manager', () => {
  it('runs a job apart from the agent, keeps its output on disk and reports exit code + tail once', async () => {
    const root = tmpRoot();
    const { m, sent } = mk(root);
    const r = m.start({ jobId: 'qjob_t1', command: `${NODE} -e "console.log('hello-qjob'); console.error('err-line'); process.exit(3)"` });
    assert.equal(r.ok, true);
    assert.equal(r.mode, 'detached');
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_t1', 'exit.json'))), 'exit.json written');
    assert.equal(fs.existsSync(path.join(root, 'qjob_t1', 'spec.json')), false, 'spec.json (agent env) removed by the runner');
    m.tick();
    const done = sent.filter((o) => o.t === 'compute-done');
    assert.equal(done.length, 1);
    assert.equal(done[0].jobId, 'qjob_t1');
    assert.equal(done[0].exitCode, 3);
    assert.match(done[0].tail, /hello-qjob/);
    assert.match(done[0].tail, /err-line/);
    assert.ok(fs.existsSync(path.join(root, 'qjob_t1', 'reported.json')));
    m.tick();
    assert.equal(sent.filter((o) => o.t === 'compute-done').length, 1, 'reported only once');
    assert.equal(m.list().length, 0);
  });

  it('a new agent process picks up a running job, never starts it twice, and reports it when it ends', async () => {
    const root = tmpRoot();
    const a = mk(root);
    a.m.start({ jobId: 'qjob_t2', command: `${NODE} -e "setTimeout(() => { console.log('finished'); }, 1500)"` });
    a.m.stopTimers(); // the old agent goes away

    const b = mk(root);
    assert.equal(b.m.has('qjob_t2'), true, 'adopted on start');
    const again = b.m.start({ jobId: 'qjob_t2', command: 'echo should-not-run' });
    assert.equal(again.duplicate, true);
    b.m.heartbeat();
    assert.deepEqual(b.sent.filter((o) => o.t === 'compute-heartbeat').map((o) => o.jobId), ['qjob_t2']);

    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_t2', 'exit.json'))));
    b.m.tick();
    const done = b.sent.find((o) => o.t === 'compute-done');
    assert.equal(done.exitCode, 0);
    assert.match(done.tail, /finished/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'qjob_t2', 'out.log'), 'utf8'), /should-not-run/);
    assert.equal(a.sent.filter((o) => o.t === 'compute-done').length, 0);

    // a third agent does not pick up an already reported job
    const c = mk(root);
    assert.equal(c.m.has('qjob_t2'), false);
  });

  it('holds the result back while offline and sends it after reconnecting', async () => {
    const root = tmpRoot();
    const { m, sent, setOnline } = mk(root);
    m.start({ jobId: 'qjob_t3', command: `${NODE} -e "process.exit(0)"` });
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_t3', 'exit.json'))));
    setOnline(false);
    m.tick();
    assert.equal(sent.length, 0);
    assert.equal(m.has('qjob_t3'), true);
    setOnline(true);
    m.tick();
    assert.equal(sent.filter((o) => o.t === 'compute-done').length, 1);
  });

  it('cancel stops the whole job and reports it as cancelled', async () => {
    const root = tmpRoot();
    const { m, sent, advance } = mk(root);
    m.start({ jobId: 'qjob_t4', command: `${NODE} -e "setInterval(() => {}, 1000)"` });
    assert.ok(await waitFor(() => fs.existsSync(path.join(root, 'qjob_t4', 'runner.json'))));
    const { childPid } = JSON.parse(fs.readFileSync(path.join(root, 'qjob_t4', 'runner.json'), 'utf8'));
    assert.equal(m.kill('qjob_t4'), true);
    advance(120000); // past the start grace period
    assert.ok(await waitFor(() => { m.tick(); return sent.some((o) => o.t === 'compute-done'); }), 'reported after kill');
    const done = sent.find((o) => o.t === 'compute-done');
    assert.notEqual(done.exitCode, 0);
    assert.equal(done.error, '已取消');
    if (childPid) {
      assert.ok(await waitFor(() => { try { process.kill(childPid, 0); return false; } catch { return true; } }, 10000), 'command process gone too');
    }
  });

  it('reports a job whose runner died without an exit code', async () => {
    const root = tmpRoot();
    const { m, sent, advance } = mk(root);
    const dir = path.join(root, 'qjob_t5');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ jobId: 'qjob_t5', mode: 'detached', startedAt: Date.now(), runnerPid: 2147483 }));
    fs.writeFileSync(path.join(dir, 'out.log'), 'line a\nline b\n');
    m.adopt();
    m.tick();
    assert.equal(sent.length, 0, 'still within the start grace period');
    advance(120000);
    m.tick();
    const done = sent.find((o) => o.t === 'compute-done');
    assert.equal(done.exitCode, 1);
    assert.match(done.error, /意外退出/);
    assert.match(done.tail, /line b/);
  });

  it('on Linux with systemd starts each job in its own user unit with a memory cap', () => {
    const root = tmpRoot();
    const calls = [];
    const { m } = mk(root, {
      useSystemd: true,
      platform: 'linux',
      totalMemBytes: 128 * 1024 ** 3,
      execFileSync: (cmd, args) => { calls.push([cmd, args]); return ''; },
      spawn: () => { throw new Error('must not spawn directly'); },
    });
    const r = m.start({ jobId: 'qjob_t6', command: 'echo hi', memGiB: 40 });
    assert.equal(r.mode, 'systemd');
    const [cmd, args] = calls[0];
    assert.equal(cmd, 'systemd-run');
    assert.ok(args.includes('--user'));
    assert.equal(args[args.indexOf('--unit') + 1], 'ame-qjob-qjob_t6');
    assert.ok(args.includes('--property=OOMPolicy=continue'), 'no SIGTERM after an OOM kill');
    assert.ok(args.includes(`--property=MemoryMax=${Math.floor(128 * 1024 * 0.85)}M`), 'cap 85% of RAM, memGiB does not lower it');
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'qjob_t6', 'meta.json'), 'utf8'));
    assert.equal(meta.mode, 'systemd');
    assert.equal(meta.unit, 'ame-qjob-qjob_t6');

    // stop goes through systemctl and takes the whole unit down
    const stops = [];
    const { m: m2 } = mk(root, { useSystemd: true, platform: 'linux', execFile: (c, a, o, cb) => { stops.push([c, a]); cb && cb(); } });
    m2.kill('qjob_t6');
    assert.deepEqual(stops[0], ['systemctl', ['--user', 'stop', 'ame-qjob-qjob_t6']]);
  });

  it('falls back to a detached process when systemd-run fails', () => {
    const root = tmpRoot();
    const spawned = [];
    const { m } = mk(root, {
      useSystemd: true,
      platform: 'linux',
      execFileSync: () => { const e = new Error('Failed to connect to bus'); e.stderr = 'Failed to connect to bus'; throw e; },
      spawn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { pid: 4242, on() {}, unref() {} }; },
    });
    const r = m.start({ jobId: 'qjob_t8', command: 'echo hi' });
    assert.equal(r.mode, 'detached');
    assert.match(r.note, /systemd-run 失败/);
    assert.equal(spawned[0].opts.detached, true);
    assert.equal(m.list()[0].runnerPid, 4242);
  });

  it('rejects unsafe job ids', () => {
    const { m } = mk(tmpRoot());
    assert.equal(m.start({ jobId: '../evil', command: 'echo hi' }).ok, false);
    assert.equal(m.start({ jobId: 'ok_id', command: '' }).ok, false);
  });

  it('an OOM kill is reported as such, with the memory peak, not as a cancel', () => {
    const root = tmpRoot();
    const dir = path.join(root, 'qjob_o1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ jobId: 'qjob_o1', mode: 'systemd', unit: 'ame-qjob-qjob_o1', startedAt: Date.now() }));
    // exactly what dell97 wrote on 12-19 before this fix, plus the cgroup's verdict
    fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ exitCode: 143, signal: 'SIGTERM', oomKilled: true }));
    const { m, sent } = mk(root, {
      useSystemd: true, platform: 'linux',
      execFileSync: () => 'MemoryPeak=98892800000\nMemoryCurrent=97387053056\n', // order as systemd likes it
    });
    m.heartbeat();
    const hb = sent.find((o) => o.t === 'compute-heartbeat');
    assert.equal(hb.memUsedGiB, 90.7);
    assert.equal(hb.memPeakGiB, 92.1);
    m.tick();
    const done = sent.find((o) => o.t === 'compute-done');
    assert.equal(done.oomKilled, true);
    assert.equal(done.memPeakGiB, 92.1);
    assert.match(done.error, /OOM killer.*92\.1 GiB/);
  });

  it('a SIGTERM the queue did not ask for is not called a cancel; a cancel survives an agent restart', () => {
    const root = tmpRoot();
    for (const id of ['qjob_s1', 'qjob_s2']) {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ jobId: id, mode: 'detached', startedAt: Date.now(), runnerPid: 2147483 }));
    }
    const a = mk(root);
    a.m.kill('qjob_s2'); // asked, then the agent restarts before the job ends
    assert.ok(fs.existsSync(path.join(root, 'qjob_s2', 'cancel.json')));
    for (const id of ['qjob_s1', 'qjob_s2']) fs.writeFileSync(path.join(root, id, 'exit.json'), JSON.stringify({ exitCode: 143, signal: 'SIGTERM' }));
    const b = mk(root);
    b.m.tick();
    const by = Object.fromEntries(b.sent.filter((o) => o.t === 'compute-done').map((o) => [o.jobId, o.error]));
    assert.match(by.qjob_s1, /SIGTERM 终止（不是队列取消/);
    assert.equal(by.qjob_s2, '已取消');
  });

  it('the runner marks oomKilled from the cgroup counter', async () => {
    const dir = path.join(tmpRoot(), 'qjob_r1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ command: `${NODE} -e "process.exit(137)"` }));
    const counts = [0, 1];
    await new Promise((resolve) => runJob(dir, { oomKills: () => counts.shift(), onExit: resolve }));
    const ex = JSON.parse(fs.readFileSync(path.join(dir, 'exit.json'), 'utf8'));
    assert.equal(ex.exitCode, 137);
    assert.equal(ex.oomKilled, true);
    assert.equal(ex.cancelled, undefined);
    const fsImpl = { readFileSync: (p) => (String(p).includes('cgroup') && !String(p).includes('memory.events') ? '0::/user.slice/x/ame-qjob-a.service\n' : 'low 0\nhigh 0\nmax 3\noom 1\noom_kill 2\n') };
    assert.equal(readOomKills({ fsImpl }), 2);
    assert.equal(readOomKills({ fsImpl: { readFileSync: () => { throw new Error('no'); } } }), null);
  });

  it('readTail keeps the last non-empty lines', () => {
    const f = path.join(tmpRoot(), 'out.log');
    fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `l${i}`).join('\n') + '\n\n');
    const t = readTail(f).split('\n');
    assert.equal(t.length, 40);
    assert.equal(t[39], 'l99');
  });
});
