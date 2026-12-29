'use strict';
// Deterministic artifact hygiene tests (zero LLM):
//   - agent git worktree remote detection + repo cache refresh + multi-session ids check + metadata-only check
//   - server path normalization & dedup, default/custom ignore filtering, local pruning
//   - server online recheck: remote-tracked graduation, deleted file removal vs backup preservation, unknown session safety
//   - server orphan copy GC: preserves shas referenced by index.json or saved daily/weekly reports, respects minAgeMs
//   - server onMachineOnline catch-up trigger for legacy unchecked entries
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');

const { createArtifacts: createServerArtifacts, normKey } = require('../server/artifacts');
const { createArtifacts: createAgentArtifacts } = require('../agent/artifacts');

const git = (cwd, ...args) => cp.execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeTranscript(file, cwd, writtenPaths) {
  const now = Date.now();
  let n = 0;
  const line = (o) => JSON.stringify({ uuid: 'u' + (++n), cwd, timestamp: new Date(now + n * 1000).toISOString(), ...o }) + '\n';
  const lines = [line({ type: 'user', message: { role: 'user', content: 'write files' } })];
  for (const p of writtenPaths) {
    lines.push(line({ type: 'assistant', message: { id: 'a' + n, role: 'assistant', content: [{ type: 'tool_use', id: 't' + n, name: 'Write', input: { file_path: p, content: 'x' } }] } }));
  }
  fs.writeFileSync(file, lines.join(''));
}

function connectAgent(serverArts, machineName, agentArts) {
  const machines = new Map();
  const sock = {
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.t === 'art-check') {
        agentArts.handle(msg).catch(() => {});
      }
    },
  };
  machines.set(machineName, { name: machineName, online: true, sockets: new Set([sock]) });
  return machines;
}

describe('agent/artifacts worktree detection & metadata-only recheck', () => {
  it('resolves git worktree remote via .git file + commondir, refreshes repoCache, and accepts multi-session ids', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-art-hyg-agent-'));
    try {
      const repoDir = path.join(tmp, 'main-repo');
      const wtDir = path.join(tmp, 'wt-branch');
      const localDir = path.join(tmp, 'local-only');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(localDir, { recursive: true });

      const fMain = path.join(repoDir, 'a.js');
      fs.writeFileSync(fMain, 'console.log(1)\n');
      git(repoDir, 'init', '-q');
      git(repoDir, 'remote', 'add', 'origin', 'https://git.example.com/team/app.git');
      git(repoDir, 'add', 'a.js');
      git(repoDir, 'commit', '-q', '-m', 'init');

      git(repoDir, 'worktree', 'add', '-q', '-b', 'feat-wt', wtDir);
      const fWtTracked = path.join(wtDir, 'wt.js');
      const fWtUntracked = path.join(wtDir, 'scratch_note.md');
      fs.writeFileSync(fWtTracked, 'console.log("wt")\n');
      fs.writeFileSync(fWtUntracked, '# note\n');
      git(wtDir, 'add', 'wt.js');
      git(wtDir, 'commit', '-q', '-m', 'wt commit');

      const fLocal = path.join(localDir, 'note.py');
      fs.writeFileSync(fLocal, 'print(1)\n');
      git(localDir, 'init', '-q');
      git(localDir, 'add', 'note.py');
      git(localDir, 'commit', '-q', '-m', 'local');

      const tr = path.join(tmp, 's2.jsonl');
      makeTranscript(tr, tmp, [fWtTracked, fWtUntracked, fLocal]);

      const sent = [];
      const agent = createAgentArtifacts({
        sessionFile: (id) => (id === 's2' ? { file: tr, codex: false, cwd: tmp } : null),
        send: (o) => sent.push(o),
      });

      // Multi-session ids: s1 missing, s2 matches; backup=null skips file chunk transfer
      await agent.handle({
        rid: 'r1',
        items: [
          { id: 's1', ids: ['s1', 's2'], path: fWtTracked },
          { id: 's2', path: fWtUntracked },
          { id: 's2', path: fLocal },
        ],
        backup: null,
      });

      const res1 = sent.find((o) => o.t === 'art-res' && o.rid === 'r1').items;
      assert.equal(sent.some((o) => o.t === 'art-chunk'), false);
      assert.equal(res1[0].ok, true);
      assert.equal(res1[0].repo.tracked, true);
      assert.equal(res1[0].repo.remote, 'https://git.example.com/team/app.git');
      assert.equal(res1[1].ok, true);
      assert.equal(res1[1].repo.tracked, false);
      assert.equal(res1[1].repo.remote, 'https://git.example.com/team/app.git');
      assert.equal(res1[2].repo.remote, '');

      // Now add a remote to local-only repo; repoCache must refresh on next handle()
      git(localDir, 'remote', 'add', 'origin', 'https://git.example.com/team/local.git');
      await agent.handle({ rid: 'r2', items: [{ id: 's2', path: fLocal }], backup: null });
      const res2 = sent.find((o) => o.t === 'art-res' && o.rid === 'r2').items;
      assert.equal(res2[0].repo.remote, 'https://git.example.com/team/local.git');
      assert.equal(res2[0].repo.tracked, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('server/artifacts pruneLocal, recheckMachine, gcFiles & maintain', () => {
  it('deduplicates Windows slash/case variants, drops ignored, assistant config, project-managed & any git-repo entries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-art-hyg-local-'));
    try {
      const artDir = path.join(tmp, 'artifacts');
      fs.mkdirSync(path.join(artDir, 'files'), { recursive: true });
      const keepSha = sha256(Buffer.from('keep-me'));
      fs.writeFileSync(path.join(artDir, 'files', keepSha), Buffer.from('keep-me'));

      const seed = [
        { machine: 'pc', path: 'D:\\work\\plot.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-05', exists: true, size: 100, backed: true, sha: keepSha, note: 'old note' },
        { machine: 'pc', path: 'd:/work/plot.py', sessions: ['s2'], first: '2026-12-06', last: '2026-12-10', exists: true, size: 120, backed: false, note: 'newer note' },
        { machine: 'pc', path: 'C:/Users/TOP/.gemini/antigravity-cli/brain/x/scratch/a.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true },
        { machine: 'pc', path: 'C:/Users/TOP/.config/opencode/opencode.json', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true },
        { machine: 'pc', path: 'C:/Users/TOP/AppData/Roaming/AmeTyping/settings.json', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true },
        { machine: 'pc', path: 'E:/colab_stage/_smoke/run.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true },
        { machine: 'pc', path: 'E:/custom_tmp/sub/x.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true },
        { machine: 'pc', path: 'G:/CEM/专利/validation/case_ogive.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true },
        { machine: 'pc', path: 'D:/repo/a.js', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true, repo: { root: 'D:/repo', remote: 'https://x/y.git', tracked: true } },
        { machine: 'pc', path: 'D:/localrepo/untracked.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true, repo: { root: 'D:/localrepo', remote: '', tracked: false } },
        { machine: 'pc', path: 'D:/gone_no_backup.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: false, backed: false },
        { machine: 'pc', path: 'D:/gone_with_backup.py', sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: false, backed: true, sha: keepSha },
      ];
      fs.writeFileSync(path.join(artDir, 'index.json'), JSON.stringify(seed));

      const arts = createServerArtifacts({
        dir: artDir,
        machines: new Map(),
        ignore: ['colab_stage', 'E:/custom_tmp'],
        managedDirs: () => [{ machine: 'pc', path: 'G:/CEM' }, { machine: 'other-pc', path: 'D:/work' }],
      });
      const r = arts.pruneLocal();
      assert.equal(r.deduped, 1);
      assert.equal(r.ignored, 5);
      assert.equal(r.managed, 1);
      assert.equal(r.graduated, 2);
      assert.equal(r.removedGone, 1);
      assert.equal(r.totalAfter, 2);

      const list = arts.list();
      const plot = list.find((e) => normKey(e.machine, e.path) === normKey('pc', 'D:/work/plot.py'));
      assert.ok(plot);
      assert.deepEqual(plot.sessions.sort(), ['s1', 's2']);
      assert.equal(plot.first, '2026-12-01');
      assert.equal(plot.last, '2026-12-10');
      assert.equal(plot.note, 'newer note');
      assert.equal(plot.backed, true);
      assert.equal(plot.sha, keepSha);

      const goneBackup = list.find((e) => e.path === 'D:/gone_with_backup.py');
      assert.ok(goneBackup, 'deleted file with valid NAS copy is retained');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rechecks online machine: graduates remote-tracked files, drops deleted unbacked files, preserves deleted backed & unknown-session entries, and GCs unreferenced copies', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-art-hyg-e2e-'));
    // Put simulated work files outside os.tmpdir() because `temp` is excluded by DEFAULT_IGNORE
    const workDir = fs.mkdtempSync(path.join(path.parse(__dirname).root, 'ame-art-hyg-work-'));
    try {
      const repoDir = path.join(workDir, 'repo');
      const wtDir = path.join(workDir, 'repo-wt');
      fs.mkdirSync(repoDir, { recursive: true });

      // Main repo with remote + worktree
      const baseFile = path.join(repoDir, 'base.py');
      fs.writeFileSync(baseFile, 'x = 1\n');
      git(repoDir, 'init', '-q');
      git(repoDir, 'remote', 'add', 'origin', 'https://git.example.com/org/proj.git');
      git(repoDir, 'add', 'base.py');
      git(repoDir, 'commit', '-q', '-m', 'init');
      git(repoDir, 'worktree', 'add', '-q', '-b', 'wt1', wtDir);

      const fWt = path.join(wtDir, 'committed.js');
      const fGoneUnbacked = path.join(workDir, 'deleted_unbacked.py');
      const fGoneBacked = path.join(workDir, 'deleted_backed.py');
      const fKeep = path.join(workDir, 'keep_script.py');
      const fOldSess = path.join(workDir, 'legacy_unknown_session.py');
      fs.writeFileSync(fWt, 'module.exports = 1;\n');
      git(wtDir, 'add', 'committed.js');
      git(wtDir, 'commit', '-q', '-m', 'wt');
      fs.writeFileSync(fKeep, 'print("keep")\n');
      fs.writeFileSync(fOldSess, 'print("old")\n');
      // fGoneUnbacked & fGoneBacked intentionally absent on disk, but recorded in transcript

      const tr = path.join(tmp, 'sid-live.jsonl');
      makeTranscript(tr, workDir, [fWt, fGoneUnbacked, fGoneBacked, fKeep]);

      const artDir = path.join(tmp, 'srv', 'artifacts');
      const reportsDir = path.join(tmp, 'srv', 'reports');
      fs.mkdirSync(path.join(artDir, 'files'), { recursive: true });
      fs.mkdirSync(reportsDir, { recursive: true });

      const shaWt = sha256(Buffer.from('wt-copy'));
      const shaGoneBacked = sha256(Buffer.from('gone-backed-copy'));
      const shaReportOnly = sha256(Buffer.from('historical-report-copy'));
      const shaOrphanOld = sha256(Buffer.from('orphan-old'));
      const shaOrphanFresh = sha256(Buffer.from('orphan-fresh'));

      for (const [s, b] of [
        [shaWt, 'wt-copy'],
        [shaGoneBacked, 'gone-backed-copy'],
        [shaReportOnly, 'historical-report-copy'],
        [shaOrphanOld, 'orphan-old'],
        [shaOrphanFresh, 'orphan-fresh'],
      ]) {
        fs.writeFileSync(path.join(artDir, 'files', s), Buffer.from(b));
      }
      // Make old files look 1 hour old so GC deletes orphan-old & graduated shaWt, while keeping fresh orphan
      const oldTime = new Date(Date.now() - 3600e3);
      for (const s of [shaWt, shaGoneBacked, shaReportOnly, shaOrphanOld]) {
        fs.utimesSync(path.join(artDir, 'files', s), oldTime, oldTime);
      }

      // Historical report references shaReportOnly -> GC must NOT delete it
      fs.writeFileSync(path.join(reportsDir, '2026-12-20.json'), JSON.stringify({
        date: '2026-12-20',
        artifacts: [{ machine: 'pc', path: '/old/hist.png', sha: shaReportOnly, backed: true }],
      }));

      // Seed index simulating legacy state: fWt was recorded before git init (repo: null), now lives in git worktree
      fs.writeFileSync(path.join(artDir, 'index.json'), JSON.stringify([
        { machine: 'pc', path: fWt, sessions: ['sid-live'], first: '2026-12-25', last: '2026-12-25', exists: true, backed: true, sha: shaWt, repo: null },
        { machine: 'pc', path: fGoneUnbacked, sessions: ['sid-live'], first: '2026-12-25', last: '2026-12-25', exists: true, backed: false },
        { machine: 'pc', path: fGoneBacked, sessions: ['sid-live'], first: '2026-12-25', last: '2026-12-25', exists: true, backed: true, sha: shaGoneBacked },
        { machine: 'pc', path: fKeep, sessions: ['sid-live'], first: '2026-12-25', last: '2026-12-25', exists: true, backed: false },
        { machine: 'pc', path: fOldSess, sessions: ['sid-missing'], first: '2026-12-01', last: '2026-12-01', exists: true, backed: false },
      ]));

      let serverArts;
      const agentArts = createAgentArtifacts({
        sessionFile: (id) => (id === 'sid-live' ? { file: tr, codex: false, cwd: workDir } : null),
        send: (msg) => serverArts.fromAgent({ name: 'pc' }, msg),
      });
      const machines = connectAgent(null, 'pc', agentArts);
      let changes = 0;
      serverArts = createServerArtifacts({
        dir: artDir,
        reportsDir,
        machines,
        onChange: () => { changes++; },
      });

      const out = await serverArts.maintain({ all: true });
      assert.equal(out.rechecked.length, 1);
      assert.equal(out.rechecked[0].graduated, 1);
      assert.equal(out.rechecked[0].removedGone, 1);
      assert.equal(out.rechecked[0].markedGone, 1);
      assert.equal(out.rechecked[0].skipped, 1);
      assert.equal(out.total, 3);
      assert.ok(changes >= 1);

      // Verify remaining index entries
      const remaining = serverArts.list();
      assert.equal(remaining.some((e) => e.path === fWt), false, 'worktree tracked file graduated');
      assert.equal(remaining.some((e) => e.path === fGoneUnbacked), false, 'deleted unbacked file removed');
      const keptGone = remaining.find((e) => e.path === fGoneBacked);
      assert.ok(keptGone && keptGone.exists === false && keptGone.backed === true, 'deleted backed file kept with exists=false');
      const keptLive = remaining.find((e) => e.path === fKeep);
      assert.ok(keptLive && keptLive.exists === true && keptLive.checkedAt > 0);
      const keptUnknown = remaining.find((e) => e.path === fOldSess);
      assert.ok(keptUnknown && keptUnknown.checkedAt > 0, 'unknown-session entry not deleted and stamped checkedAt');

      // Verify GC: shaWt & shaOrphanOld deleted; shaGoneBacked, shaReportOnly, shaOrphanFresh preserved
      assert.equal(out.gc.deleted, 2);
      assert.equal(fs.existsSync(path.join(artDir, 'files', shaWt)), false);
      assert.equal(fs.existsSync(path.join(artDir, 'files', shaOrphanOld)), false);
      assert.equal(fs.existsSync(path.join(artDir, 'files', shaGoneBacked)), true);
      assert.equal(fs.existsSync(path.join(artDir, 'files', shaReportOnly)), true);
      assert.equal(fs.existsSync(path.join(artDir, 'files', shaOrphanFresh)), true);

      // onMachineOnline should NOT trigger once all entries have checkedAt
      assert.equal(serverArts.onMachineOnline('pc', { delayMs: 0 }), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('onMachineOnline triggers a one-time catch-up recheck for legacy unchecked entries', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-art-hyg-online-'));
    const workDir = fs.mkdtempSync(path.join(path.parse(__dirname).root, 'ame-art-hyg-on-'));
    try {
      const repoDir = path.join(workDir, 'repo');
      const wtDir = path.join(workDir, 'repo-wt');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'a.js'), '1\n');
      git(repoDir, 'init', '-q');
      git(repoDir, 'remote', 'add', 'origin', 'https://git.example.com/org/proj.git');
      git(repoDir, 'add', 'a.js');
      git(repoDir, 'commit', '-q', '-m', 'init');
      git(repoDir, 'worktree', 'add', '-q', '-b', 'wt2', wtDir);
      const fWt = path.join(wtDir, 'b.js');
      fs.writeFileSync(fWt, '2\n');
      git(wtDir, 'add', 'b.js');
      git(wtDir, 'commit', '-q', '-m', 'wt2');

      const tr = path.join(tmp, 's1.jsonl');
      makeTranscript(tr, workDir, [fWt]);
      const artDir = path.join(tmp, 'artifacts');
      fs.mkdirSync(path.join(artDir, 'files'), { recursive: true });
      // Seed index with repo: null (as if recorded before repo existed)
      fs.writeFileSync(path.join(artDir, 'index.json'), JSON.stringify([
        { machine: 'pc', path: fWt, sessions: ['s1'], first: '2026-12-20', last: '2026-12-20', exists: true, repo: null },
      ]));

      let serverArts;
      const agentArts = createAgentArtifacts({
        sessionFile: (id) => (id === 's1' ? { file: tr, codex: false, cwd: workDir } : null),
        send: (msg) => serverArts.fromAgent({ name: 'pc' }, msg),
      });
      const machines = connectAgent(null, 'pc', agentArts);
      let doneResolve;
      const changed = new Promise((r) => { doneResolve = r; });
      serverArts = createServerArtifacts({ dir: artDir, machines, onChange: () => doneResolve() });

      assert.equal(serverArts.onMachineOnline('pc', { delayMs: 0 }), true);
      assert.equal(serverArts.onMachineOnline('pc', { delayMs: 0 }), false, 'only triggers once while running/done with v2');
      await changed;
      assert.equal(serverArts.list().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('drops deleted git-tracked entries even when backed, and retries after an outdated v1 agent updates to v2', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-art-hyg-v1v2-'));
    const workDir = fs.mkdtempSync(path.join(path.parse(__dirname).root, 'ame-art-hyg-v1-'));
    try {
      const goneWtFile = path.join(workDir, 'deleted-wt', 'old.js');
      const liveWtRepo = path.join(workDir, 'repo');
      const liveWtDir = path.join(workDir, 'repo-wt');
      fs.mkdirSync(liveWtRepo, { recursive: true });
      fs.writeFileSync(path.join(liveWtRepo, 'a.js'), '1\n');
      git(liveWtRepo, 'init', '-q');
      git(liveWtRepo, 'remote', 'add', 'origin', 'https://git.example.com/org/p.git');
      git(liveWtRepo, 'add', 'a.js');
      git(liveWtRepo, 'commit', '-q', '-m', 'init');
      git(liveWtRepo, 'worktree', 'add', '-q', '-b', 'wt3', liveWtDir);
      const liveWtFile = path.join(liveWtDir, 'b.js');
      fs.writeFileSync(liveWtFile, '2\n');
      git(liveWtDir, 'add', 'b.js');
      git(liveWtDir, 'commit', '-q', '-m', 'wt3');

      const tr = path.join(tmp, 's1.jsonl');
      makeTranscript(tr, workDir, [goneWtFile, liveWtFile]);
      const artDir = path.join(tmp, 'artifacts');
      fs.mkdirSync(path.join(artDir, 'files'), { recursive: true });
      const shaGone = sha256(Buffer.from('old-wt-copy'));
      fs.writeFileSync(path.join(artDir, 'files', shaGone), Buffer.from('old-wt-copy'));
      fs.writeFileSync(path.join(artDir, 'index.json'), JSON.stringify([
        { machine: 'pc', path: goneWtFile, sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true, backed: true, sha: shaGone, repo: { root: path.dirname(goneWtFile), remote: '', tracked: true } },
        { machine: 'pc', path: liveWtFile, sessions: ['s1'], first: '2026-12-01', last: '2026-12-01', exists: true, backed: false, repo: null },
      ]));

      let serverArts;
      let agentMode = 'v1';
      const realAgent = createAgentArtifacts({
        sessionFile: (id) => (id === 's1' ? { file: tr, codex: false, cwd: workDir } : null),
        send: (msg) => serverArts.fromAgent({ name: 'pc' }, msg),
      });
      const machines = new Map([['pc', {
        name: 'pc',
        online: true,
        sockets: new Set([{
          send(raw) {
            const msg = JSON.parse(raw);
            if (msg.t !== 'art-check') return;
            if (agentMode === 'v1') {
              // Simulate legacy agent without `v` that fails to recognize the new git repo
              serverArts.fromAgent({ name: 'pc' }, {
                t: 'art-res',
                rid: msg.rid,
                items: msg.items.map((it) => ({
                  id: it.id,
                  path: it.path,
                  ok: true,
                  exists: fs.existsSync(it.path),
                  size: 2,
                  mtime: Date.now(),
                  repo: null,
                })),
              });
            } else {
              realAgent.handle(msg).catch(() => {});
            }
          },
        }]),
      }]]);

      serverArts = createServerArtifacts({ dir: artDir, machines });
      // Pass 1: legacy v1 agent drops deleted git-tracked entry, leaves liveWtFile with checkedVer=1
      const r1 = await serverArts.recheckMachine('pc', { onlyUnchecked: true, all: true });
      assert.equal(r1.agentVer, 1);
      assert.equal(r1.removedGone, 1);
      assert.equal(serverArts.list().length, 1);
      assert.equal(serverArts.list()[0].checkedVer, 1);

      // Pass 2: agent upgrades to v2 -> onMachineOnline triggers again and graduates liveWtFile
      agentMode = 'v2';
      assert.equal(serverArts.onMachineOnline('pc', { delayMs: 0 }), true);
      for (let i = 0; i < 40 && serverArts.list().length > 0; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(serverArts.list().length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
