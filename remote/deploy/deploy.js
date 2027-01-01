#!/usr/bin/env node
// One command to put a commit (main by default) on the NAS and the machines' agents:
//   node remote/deploy/deploy.js [--ref main] [--dry-run] [--test] [--force] [--no-agents] [--ssh-agents] [--no-headless]
// 1. the commit: main must be what GitHub has (fetched first); --test runs the e2e tests (remote/test/run.js) first
// 2. the NAS: its code is compared with git -- a file edited on the NAS (a version git never had) stops the deploy
//    (--force: overwrite it anyway); then a backup (code-backup-<time>.tar.gz, the newest 5 kept), the upload
//    (git archive of remote/, never config.json / data / node_modules), npm install when package.json changed,
//    the restart, and the log checked
// 3. the agent bundle on the NAS (remote/server/data/fleet/bundle): what an agent machine runs at that commit, which
//    the dashboard server then pushes to every computer's agent over its own connection (server/fleet: no SSH, a
//    development checkout never) -- 控制面板 › 设备更新 shows how far each one is
//    --ssh-agents: as before, each agent machine of deploy.local.json over SSH: the same check, its files updated
//    (remote/agent, headless, app/*.js), the agent restarted; the Linux headless service only when its code changed (a
//    restart drops permission prompts waiting there), and only once its unit is sure to stop just its own process
//    (KillMode=process -- never tmux and the sessions in it). Needed once for an agent too old to update itself.
//    This PC's agent (it runs from this working tree) is restarted when the tree is at that commit, never updated
// 4. deployed.json on the NAS records what was deployed; a change to the pet (app/) since then is pointed out
// Machines: remote/deploy/deploy.local.json (not in git; see deploy.example.json). --dry-run: checks only.
'use strict';
const fs = require('fs');
const path = require('path');
const { git, ssh, run, upload, treeOf, depsOf, remoteFiles, compare, historyBlobs, createGitBundle } = require('./deploy-lib');

const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const REF = opt('--ref', 'main'), DRY = flag('--dry-run'), FORCE = flag('--force');
const say = (s) => console.log(s);
const step = (s) => console.log('\n== ' + s);
const fail = (s) => { console.error('\n✗ ' + s); process.exit(1); };

const cfgFile = path.join(__dirname, 'deploy.local.json');
if (!fs.existsSync(cfgFile)) fail(`缺少 ${cfgFile}：照 deploy.example.json 写一份（机器的 ssh 名称和目录）`);
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
const NAS = cfg.nas;
const BUNDLE = NAS.bundle || 'remote/server/data/fleet/bundle';     // (relative to NAS.dir: the server's dataDir/fleet/bundle)

const NAS_EXCLUDE = ['remote/node_modules', 'remote/server/data', 'remote/server/config.json*', 'remote/test/out', '*.log', '*.log.old'];
// what an agent machine runs: remote/agent/ and headless/, plus the app/ modules they load (found by following their
// require()s) -- not the pet's own files -- and the hooks Claude Code and Codex run there, and the OpenCode plugin
const HOOKS = ['hook-relay.js', 'permission-hook.js', 'master-guard-hook.js', 'codex-hook.js', 'install-codex-hooks.js',
  'agy-hook.js', 'install-agy-hooks.js', 'kiro-hook.js', 'install-kiro-hooks.js',
  'install-mesh-mcp.js', 'tools/ame-mesh.js', 'remote/mcp/client.js',
  'remote/agent/hook-common.js', 'remote/agent/memory-lexical.js', 'remote/agent/caller-identity.js', 'remote/agent/hook-installer-common.js', 'remote/agent/master-guard.js', 'remote/agent/memory-guard.js', 'remote/agent/wake-guard.js',
  'remote/agent/update-guard.js', 'install-opencode-plugin.js', 'opencode-plugin/package.json', 'opencode-plugin/protocol.js', 'opencode-plugin/index.js',
  'app/console-bridge.ps1'];

// a Linux machine's installed headless unit (filled in from headless/deploy/ame-headless.service when it was set up)
// made to stop only its own node process on a restart: the default, control-group, killed tmux and every Claude
// session in it with each update. Added in place when missing (daemon-reload takes it up for the running service too),
// before anything is restarted; a machine without the unit is left alone.
function killModeProcess(host) {
  const out = String(ssh(host, 'U=~/.config/systemd/user/ame-headless.service; [ -f "$U" ] || { echo none; exit 0; }; ' +
    'grep -q "^KillMode=process" "$U" && { echo ok; exit 0; }; ' +
    'sed -i "/^KillMode=/d; /^\\[Service\\]/a # restarting the service stops only its own node process: tmux and the Claude sessions in it stay\\nKillMode=process" "$U" && ' +
    'systemctl --user daemon-reload && echo "set $(systemctl --user show ame-headless -p KillMode --value)"', { allowFail: true })).trim();
  if (out.startsWith('set')) say(`  无头服务改成重启时只停它自己（KillMode=${out.slice(4)}）：tmux 和里面的会话不会再跟着被杀`);
  else if (out !== 'ok' && out !== 'none') say(`  ⚠ 没能确认无头服务的 KillMode（${out.slice(0, 120) || '没有输出'}）：重启它可能会连带杀掉 tmux 里的会话`);
  return out;
}

function checkMachine(name, local, extraOk) {
  if (local.length) {
    say(`  ${name} 上有 ${local.length} 个文件被直接改过（git 里没有这个版本）：`);
    for (const p of local) say('    ' + p);
    if (!FORCE) fail(`先弄清楚这些改动（需要的话提交进 git），或者用 --force 覆盖`);
    say('  --force：照样覆盖');
  }
  if (extraOk.length) say(`  （${name} 上另有 ${extraOk.length} 个 git 里没有的文件，不动：${extraOk.slice(0, 5).join('、')}${extraOk.length > 5 ? ' …' : ''}）`);
}

// Exclusive NAS deploy lock (POSIX atomic mkdir) so concurrent worktrees/agents never collide on NAS deployment.
const LOCK_DIR = `${NAS.dir}/.ame-deploy.lock`;
const LOCK_STALE_SEC = 600; // 10 min stale lock auto-reclaim
const LOCK_WAIT_MS = 180000; // wait up to 3 min for an in-flight deploy
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
let lockHeld = false;

function releaseDeployLock() {
  if (!lockHeld) return;
  lockHeld = false;
  try { ssh(NAS.ssh, `rm -rf ${LOCK_DIR}`, { allowFail: true }); } catch {}
}

async function acquireDeployLock(commit) {
  if (DRY) return;
  const os = require('os');
  const holder = `${os.hostname()}:pid=${process.pid}:commit=${commit.slice(0, 7)}:${new Date().toISOString()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    const res = String(ssh(NAS.ssh,
      `L=${LOCK_DIR}; ` +
      `if [ -d "$L" ]; then ` +
      `  MT=$(stat -c %Y "$L" 2>/dev/null || echo 0); NOW=$(date +%s); ` +
      `  if [ "$MT" -gt 0 ] && [ $((NOW - MT)) -gt ${LOCK_STALE_SEC} ]; then rm -rf "$L"; fi; ` +
      `fi; ` +
      `if mkdir "$L" 2>/dev/null; then printf '%s\\n' '${holder}' > "$L/owner"; echo ACQUIRED; ` +
      `else echo BUSY:$(cat "$L/owner" 2>/dev/null || echo unknown); fi`,
      { allowFail: true }
    )).trim();
    if (res === 'ACQUIRED') {
      lockHeld = true;
      return;
    }
    if (Date.now() >= deadline) {
      fail(`等待部署排他锁超时（当前持锁者：${res.replace(/^BUSY:/, '')}）；如确认无部署在跑，可在 NAS 删除 ${LOCK_DIR}`);
    }
    say(`  [排他锁] 另一部署进行中（${res.replace(/^BUSY:/, '')}），5 秒后重试…`);
    await sleepMs(5000);
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { releaseDeployLock(); process.exit(130); });
}

(async () => {
  // ---- 1. the commit ----
  step(`提交 ${REF}`);
  git(['fetch', '-q', 'origin']);
  const commit = git(['rev-parse', REF + '^{commit}']);
  if (REF === 'main') {
    const remote = git(['rev-parse', 'origin/main']);
    if (commit !== remote) fail(`本地 main（${commit.slice(0, 7)}）和 GitHub 的 main（${remote.slice(0, 7)}）不一致：先 pull / push`);
  }
  say(`  ${commit.slice(0, 7)} ${git(['log', '-1', '--format=%s', commit])}`);
  step('静态门禁（全量 CJS/ESM 语法与前端 import/export 校验）');
  {
    const r = require('child_process').spawnSync(
      process.execPath,
      [path.join(__dirname, '..', 'test', 'check-static.js'), '--ref', commit],
      { stdio: 'inherit' }
    );
    if (r.status !== 0) fail('静态门禁未通过，已拦截部署');
  }
  if (flag('--test')) {
    step('跑 e2e 测试（remote/test/run.js）');
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'test', 'run.js')], { stdio: 'inherit' });
    if (r.status !== 0) fail('测试没通过，不部署');
  }

  await acquireDeployLock(commit);
  try {

  // ---- 2. the NAS ----
  step(`群晖（${NAS.ssh}:${NAS.dir}）`);
  const tree = treeOf(commit, ['remote']);
  const nasExtra = [...depsOf(commit, ['remote/server', 'remote/agent'])].filter((p) => !p.startsWith('remote/'));
  for (const [p, id] of treeOf(commit, nasExtra)) if (nasExtra.includes(p)) tree.set(p, id);
  for (const p of [...tree.keys()]) if (p.startsWith('remote/test/')) tree.delete(p);   // (tests stay here)
  const onNas = remoteFiles(NAS.ssh, NAS.dir, ['remote', ...nasExtra], [...NAS_EXCLUDE, 'remote/test']);
  const nas = compare(onNas, tree);
  checkMachine('群晖', nas.local, nas.extra);
  const pkgChanged = onNas.get('remote/package.json') !== tree.get('remote/package.json');
  say(`  要更新 ${nas.changed.length} 个文件${pkgChanged ? '，package.json 变了（会 npm install）' : ''}`);
  let prev = null; try { prev = JSON.parse(String(ssh(NAS.ssh, `cat ${NAS.dir}/deployed.json 2>/dev/null || true`))); } catch {}
  if (DRY) say('  （--dry-run：到此为止）');
  else if (nas.changed.length) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const backupPaths = ['remote', ...nasExtra.filter((p) => onNas.has(p))];
    ssh(NAS.ssh, `cd ${NAS.dir} && tar -czf code-backup-${stamp}.tar.gz ${NAS_EXCLUDE.map((e) => `--exclude='${e}'`).join(' ')} ${backupPaths.join(' ')} && ls -1t code-backup-*.tar.gz | tail -n +6 | xargs -r rm -f`);
    say(`  备份：code-backup-${stamp}.tar.gz（保留最近 5 个）`);
    await upload(commit, ['remote', ':(exclude)remote/test', ...nasExtra], NAS.ssh, NAS.dir);
    say('  已上传');
    if (pkgChanged) { say('  npm install …'); say(String(ssh(NAS.ssh, `cd ${NAS.dir}/remote && ${NAS.node} ${NAS.npm} install --omit=dev --no-audit --no-fund 2>&1 | tail -3`)).trim()); }
    const out = String(ssh(NAS.ssh, `cd ${NAS.dir} && sh run.sh restart >/dev/null && sleep 8 && sh run.sh status && tail -n 6 remote/server/server.log`));
    say(out.trim().split('\n').map((l) => '  | ' + l).join('\n'));
    if (!/running/.test(out) || /server exited/.test(out.split('\n').slice(-3).join('\n'))) fail('服务器没有正常跑起来，看上面的日志；备份可以这样还原：tar -xzf code-backup-…tar.gz');
  } else say('  群晖上已经是这个版本，不用更新');

  // ---- 3. the agents ----
  const appChanged = prev && prev.commit && prev.commit !== commit ? git(['diff', '--name-only', prev.commit, commit, '--', 'app']).split('\n').filter(Boolean) : [];
  const want = depsOf(commit, ['remote/agent', 'headless', ...HOOKS]);
  for (const h of HOOKS) want.add(h);
  const agentTree = new Map([...treeOf(commit, ['remote/agent', 'headless', 'app', ...HOOKS])].filter(([p]) => want.has(p)));
  const hdeps = depsOf(commit, ['headless']);                       // (the headless service's own code)
  if (!flag('--no-agents')) {
    step(`agent 更新包（群晖 ${NAS.dir}/${BUNDLE}）`);
    const manifest = { commit, ref: REF, at: new Date().toISOString(), files: Object.fromEntries(agentTree),
      headless: [...agentTree.keys()].filter((p) => hdeps.has(p)), known: [...historyBlobs([...agentTree.keys()])] };
    say(`  ${agentTree.size} 个文件（其中 ${manifest.headless.length} 个是无头服务的代码），历史版本 ${manifest.known.length} 个`);
    let current = null; try { current = JSON.parse(String(ssh(NAS.ssh, `cat ${NAS.dir}/${BUNDLE}/manifest.json 2>/dev/null || true`))); } catch {}
    if (current && current.commit === commit && current.gitBundle) say('  群晖上已经是这个版本的更新包');
    else if (DRY) say('  （--dry-run：会上传更新包及 git bundle，看板随后自动更新各电脑上的 agent）');
    else {
      const os = require('os');
      const tmpBundle = path.join(os.tmpdir(), `ame-fleet-${commit.slice(0, 7)}-${process.pid}.bundle`);
      try {
        const gb = createGitBundle(commit, tmpBundle);
        manifest.gitBundle = { file: 'repo.bundle', sha256: gb.sha256, size: gb.size, base: gb.base || '' };
        say(`  git bundle：${(gb.size / 1024 / 1024).toFixed(2)} MB（sha256 ${gb.sha256.slice(0, 12)}…）`);
        ssh(NAS.ssh, `rm -rf ${NAS.dir}/${BUNDLE}.new && mkdir -p ${NAS.dir}/${BUNDLE}.new/files`);
        await upload(commit, [...agentTree.keys()], NAS.ssh, `${NAS.dir}/${BUNDLE}.new/files`);
        ssh(NAS.ssh, `cat > ${NAS.dir}/${BUNDLE}.new/repo.bundle`, { input: fs.readFileSync(tmpBundle) });
        ssh(NAS.ssh, `cat > ${NAS.dir}/${BUNDLE}.new/manifest.json`, { input: JSON.stringify(manifest) });
        ssh(NAS.ssh, `cd ${NAS.dir}/${path.posix.dirname(BUNDLE)} && rm -rf bundle.old && { [ ! -d bundle ] || mv bundle bundle.old; } && mv bundle.new bundle && rm -rf bundle.old`);
        say('  已上传：看板服务器一分钟内发现新版本，自动推给开了远程控制、不是开发目录的电脑（控制面板 › 设备更新）');
      } finally {
        try { fs.rmSync(tmpBundle, { force: true }); } catch {}
      }
    }
  }
  if (!flag('--no-agents')) {
    for (const a of cfg.agents || []) {
      if (a.local) {
        step(`本机 agent（${a.name}）`);
        const head = git(['rev-parse', 'HEAD']);
        if (head !== commit) { say(`  这个工作目录在 ${head.slice(0, 7)}，不是 ${commit.slice(0, 7)}：本机 agent 用的是工作目录里的代码，先切到 ${REF} 再重启它`); continue; }
        if (DRY) { say('  （--dry-run：会重启本机 agent）'); continue; }
        const rootDir = path.resolve(__dirname, '..', '..');
        const homeDir = require('os').homedir();
        const xdgDir = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : path.join(homeDir, '.config');
        for (const [script, present] of [
          [path.join(rootDir, 'headless', 'install-hooks.js'), fs.existsSync(process.env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'))],
          [path.join(rootDir, 'install-codex-hooks.js'), fs.existsSync(process.env.CODEX_HOME || path.join(homeDir, '.codex'))],
          [path.join(rootDir, 'install-opencode-plugin.js'), fs.existsSync(process.env.OPENCODE_CONFIG_DIR || path.join(xdgDir, 'opencode'))],
          [path.join(rootDir, 'install-agy-hooks.js'), fs.existsSync(process.env.AGY_CONFIG_DIR || path.join(homeDir, '.gemini'))],
          [path.join(rootDir, 'install-kiro-hooks.js'), fs.existsSync(process.env.KIRO_HOME || path.join(homeDir, '.kiro'))],
          [path.join(rootDir, 'install-mesh-mcp.js'), true],
        ]) {
          if (present && fs.existsSync(script)) { try { run(process.execPath, [script]); } catch {} }
        }
        const result = run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
          path.join(__dirname, 'restart-local-agent.ps1'), '-Root', path.resolve(__dirname, '..', '..'), '-TaskName', a.task]);
        say('  已确认新 agent 进程：' + String(result).trim());
        // the pet starts Worker windows (app/remote-control.js): one started before its newest code file runs old code
        if (process.platform === 'win32') {
          let newest = 0;
          for (const f of git(['ls-files', 'app']).split('\n')) {
            if (!f || f.includes('node_modules/') || /\.test\.js$/.test(f)) continue;
            try { newest = Math.max(newest, fs.statSync(path.join(rootDir, f)).mtimeMs); } catch {}
          }
          const { restartPetWinWith } = require('../agent/update-guard');
          const note = await restartPetWinWith(rootDir, { startedBefore: newest })();
          say('  ' + (note || '桌宠已是最新代码（或没在运行），不用重启'));
        }
        continue;
      }
      if (!flag('--ssh-agents')) { say(`\n· ${a.name}：交给看板自动更新（要像以前一样用 SSH 更新它，加 --ssh-agents）`); continue; }
      step(`${a.name}（${a.ssh}:${a.dir}）`);
      const have = remoteFiles(a.ssh, a.dir, [...agentTree.keys()], []);
      const cmp = compare(have, agentTree);
      checkMachine(a.name, cmp.local, []);
      const headless = cmp.changed.filter((p) => hdeps.has(p));
      say(`  要更新 ${cmp.changed.length} 个文件${headless.length ? `（其中 ${headless.length} 个是无头服务的代码）` : ''}`);
      const km = DRY ? 'ok' : killModeProcess(a.ssh);
      if (DRY || !cmp.changed.length) { if (!cmp.changed.length) say('  已经是这个版本'); continue; }
      await upload(commit, cmp.changed, a.ssh, a.dir);
      ssh(a.ssh, `cat > ${a.dir}/.ame-version.json`, { input: JSON.stringify({ commit, at: new Date().toISOString(), by: 'deploy' }) });
      if (cmp.changed.some((p) => p === 'install-agy-hooks.js' || p === 'agy-hook.js')) {
        ssh(a.ssh, `cd ${a.dir} && node install-agy-hooks.js`, { allowFail: true });
      }
      if (cmp.changed.some((p) => p === 'install-mesh-mcp.js' || p === 'tools/ame-mesh.js' || p === 'remote/mcp/client.js')) {
        ssh(a.ssh, `export PATH="$HOME/.nvm/versions/node/$(ls $HOME/.nvm/versions/node 2>/dev/null | tail -n 1)/bin:/usr/local/bin:$PATH"; cd ${a.dir} && node install-mesh-mcp.js`, { allowFail: true });
      }
      ssh(a.ssh, 'systemctl --user restart ame-agent');
      say(`  已更新，agent 已重启：${String(ssh(a.ssh, 'sleep 2; systemctl --user is-active ame-agent', { allowFail: true })).trim()}`);
      if (headless.length) {
        if (flag('--no-headless')) say('  无头服务的代码变了，但按 --no-headless 没重启（下次重启时生效）');
        else if (!/^(ok|set|none)/.test(km)) say('  无头服务的代码变了，但它的 KillMode 没确认，怕连带杀掉 tmux 里的会话，这次没重启（弄好后手动 systemctl --user restart ame-headless）');
        else { ssh(a.ssh, 'systemctl --user restart ame-headless'); say(`  无头服务已重启（那台电脑上正在等待的权限确认会回到终端里问）：${String(ssh(a.ssh, 'sleep 2; systemctl --user is-active ame-headless', { allowFail: true })).trim()}`); }
      }
    }
  }

  // ---- 4. what was deployed ----
  if (!DRY) ssh(NAS.ssh, `cat > ${NAS.dir}/deployed.json`, { input: JSON.stringify({ ref: REF, commit, at: new Date().toISOString() }, null, 2) });
  step(DRY ? '检查完毕（没有改动任何机器）' : `部署完成：${commit.slice(0, 7)}`);
  if (appChanged.length) say(`糖糖本体（app/）自上次部署以来有改动（${appChanged.length} 个文件）：重启糖糖后生效`);
  } finally {
    releaseDeployLock();
  }
})().catch((e) => { releaseDeployLock(); fail(e.message); });
