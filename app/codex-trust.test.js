'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const codexTrust = require('./codex-trust');
const codexCli = require('./codex-cli');
const { createRemoteControl } = require('./remote-control');
const { buildTail } = require('../headless/launch');

test('normalizeProjectKey follows Windows lowercase and POSIX case-sensitive conventions', () => {
  assert.equal(codexTrust.normalizeProjectKey('\\\\?\\G:\\CEM\\CEM_PO\\', 'win32'), 'g:\\cem\\cem_po');
  assert.equal(codexTrust.normalizeProjectKey('D:/AmeTyping/', 'win32'), 'd:\\ametyping');
  assert.equal(codexTrust.normalizeProjectKey('C:\\', 'win32'), 'c:\\');
  assert.equal(codexTrust.normalizeProjectKey('/home/Dell/Repo/', 'linux'), '/home/Dell/Repo');
});

test('mergeCodexProjectTrust appends missing entries, stays idempotent, and preserves existing decisions', () => {
  const initial = [
    'model = "gpt-6.2-astra"',
    '',
    "[projects.'\\\\?\\G:\\CEM\\CEM_PO']",
    'trust_level = "trusted"',
    '',
    '[projects."D:\\\\Untrusted\\\\Repo"]',
    'trust_level = "untrusted"',
    '',
    '[mcp_servers.ame-mesh]',
    'command = "node"',
    '',
  ].join('\r\n');

  const r1 = codexTrust.mergeCodexProjectTrust(initial, [
    'G:\\cem\\cem_po',        // already trusted with \\?\ prefix and different case
    'd:\\untrusted\\repo',    // explicitly untrusted: must NOT be overwritten
    'D:\\NewProj',            // new: should be appended
  ], { platform: 'win32' });

  assert.equal(r1.changed, true);
  assert.deepEqual(r1.added, ['d:\\newproj']);
  assert.ok(r1.next.includes("[projects.'d:\\newproj']\r\ntrust_level = \"trusted\""));
  assert.ok(r1.next.includes('trust_level = "untrusted"'));
  assert.ok(r1.next.includes('[mcp_servers.ame-mesh]'));

  // Second run is a no-op
  const r2 = codexTrust.mergeCodexProjectTrust(r1.next, ['D:\\NewProj'], { platform: 'win32' });
  assert.equal(r2.changed, false);
  assert.equal(r2.next, r1.next);
});

test('prepareCodexTrust persists regular git repo root + subdir, skips ephemeral worktrees, and builds -c args', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-codex-trust-'));
  try {
    const codexHome = path.join(base, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const cfgFile = path.join(codexHome, 'config.toml');
    fs.writeFileSync(cfgFile, 'model = "gpt-6.2-astra"\n', 'utf8');

    const repo = path.join(base, 'MyRepo');
    const sub = path.join(repo, 'nested', 'dir');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });

    // Override tmpDir to a non-matching path so we can exercise persistent writes inside our temp fixture
    const res = codexTrust.prepareCodexTrust(sub, { codexHome, tmpDir: path.join(base, 'fake-tmp') });
    assert.equal(res.keys.length, 2);
    assert.equal(res.persisted.length, 2);
    // every key goes into ONE inline table: `-c projects={'<a>'={trust_level='trusted'},'<b>'={...}}`
    assert.equal(res.cliArgs.length, 2);
    assert.equal(res.cliArgs[0], '-c');
    assert.match(res.cliArgs[1], /^projects=\{.+\}$/);
    for (const k of res.keys) assert.ok(res.cliArgs[1].includes(`${codexTrust.formatTomlKey(k)}={trust_level='trusted'}`), res.cliArgs[1]);

    const saved = fs.readFileSync(cfgFile, 'utf8');
    for (const k of res.keys) {
      assert.ok(saved.includes(`[projects.${codexTrust.formatTomlKey(k)}]\ntrust_level = "trusted"`));
    }

    // Ephemeral worktree directory: NOT persisted to config.toml, but still covered by CLI -c args
    const wt = path.join(base, '.ame-worktrees', 'worker-1');
    fs.mkdirSync(wt, { recursive: true });
    const wtRes = codexTrust.prepareCodexTrust(wt, { codexHome, tmpDir: path.join(base, 'fake-tmp') });
    assert.deepEqual(wtRes.persisted, []);
    assert.equal(wtRes.skippedEphemeral.length, 1);
    assert.equal(wtRes.cliArgs.length, 2);
    assert.equal(fs.readFileSync(cfgFile, 'utf8'), saved);

    // cmdSafe skips keys with cmd.exe metacharacters from -c args
    const cmdArgs = codexTrust.buildCodexTrustArgs(['d:\\r&d\\proj', 'd:\\clean\\proj'], { cmdSafe: true });
    assert.equal(cmdArgs.length, 2);
    assert.ok(cmdArgs[1].includes('d:\\clean\\proj'));
    assert.ok(!cmdArgs[1].includes('r&d'));
    assert.deepEqual(codexTrust.buildCodexTrustArgs(['d:\\r&d\\proj'], { cmdSafe: true }), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('codexCli.greet handles Codex 0.172+ Trust this folder / Trust and continue dialog and still delivers initial prompt', async () => {
  const newTrustScreen = [
    '  Folder access',
    '  Trust this folder?',
    '  Codex can read, edit, and run files here, subject to your permission settings.',
    '  › Trust and continue',
    '    Open restricted',
    '    Quit',
    '  enter confirm · esc cancel',
  ].join('\n');

  const newTrustCursorDown = [
    '  Folder access',
    '  Trust this folder?',
    '    Trust and continue',
    '  › Open restricted',
    '  enter confirm · esc cancel',
  ].join('\n');

  const readyScreen = '  >_ OpenAI Codex (v0.172.0)\n\n› Ask Codex to do anything\n';

  assert.equal(codexCli.isCodexTrustPrompt(newTrustScreen), true);
  assert.equal(codexCli.codexTrustNeedsUp(newTrustScreen), false);
  assert.equal(codexCli.codexTrustNeedsUp(newTrustCursorDown), true);

  // Unknown confirmation prompt (e.g. hooks review) must NOT be treated as folder trust
  const hooksScreen = 'Review and trust hooks\n  › Allow\n  enter confirm';
  assert.equal(codexCli.isCodexTrustPrompt(hooksScreen), false);

  const actions = [];
  const screens = [newTrustCursorDown, readyScreen];
  let idx = 0;
  const fakeBridge = {
    screen: async () => screens[Math.min(idx++, screens.length - 1)],
    key: async (_pid, k) => { actions.push(['key', k]); return { ok: true }; },
    send: async (_pid, t) => { actions.push(['send', t]); return { ok: true }; },
    type: async (_pid, t) => { actions.push(['type', t]); return { ok: true }; },
  };

  await codexCli.greet(fakeBridge, 123, '开始执行任务');
  assert.deepEqual(actions, [['key', 'up'], ['key', 'enter'], ['send', '开始执行任务']]);
});

test('Windows remote-control launch and Linux buildTail include Codex trust -c args', async () => {
  const tail = buildTail({
    codex: true,
    model: 'gpt-6.2-sol',
    prompt: 'hi',
    trustArgs: ['-c', "projects={'/work/repo'={trust_level='trusted'}}"],
  });
  assert.equal(
    tail,
    " -c check_for_update_on_startup=false '-c' 'projects={'\\''/work/repo'\\''={trust_level='\\''trusted'\\''}}' --model 'gpt-6.2-sol' 'hi'",
  );

  if (process.platform !== 'win32') return;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-codex-rc-'));
  const bin = path.join(home, 'bin');
  const cwd = path.join(home, 'work');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex.exe'), '');

  const oldPath = process.env.PATH;
  process.env.PATH = bin;
  const calls = [];
  const bridge = {
    launch: async (...a) => { calls.push(a); return 999; },
    screen: async () => null,
  };
  const rc = createRemoteControl({
    sessions: new Map(),
    permissions: { list: () => [] },
    bridge,
    procAlive: async () => false,
    pushBubble() {},
    home: () => home,
  });
  try {
    const r = await rc.launch(cwd, 'hello', '', 'codex');
    assert.equal(r.ok, true, r.msg);
    assert.equal(calls.length, 1);
    const [launchedExe, launchedArgs] = calls[0];
    if (/powershell\.exe$/i.test(launchedExe)) {
      const encIdx = launchedArgs.indexOf('-EncodedCommand');
      assert.ok(encIdx >= 0);
      const decoded = Buffer.from(launchedArgs[encIdx + 1], 'base64').toString('utf16le');
      assert.ok(decoded.includes('check_for_update_on_startup=false'), decoded);
      assert.match(decoded, /projects=\{''.+''=\{trust_level=''trusted''\}\}/, decoded);
    } else {
      assert.ok(launchedArgs.includes('check_for_update_on_startup=false'));
      assert.ok(launchedArgs.some((a) => /^projects=\{.+=\{trust_level='trusted'\}\}$/.test(a)));
    }
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// codex-cli 0.177.1 splits `-c projects.'<path>'.trust_level=...` at every "." even inside the quotes, so a folder with
// a dotted part (.ame-worktrees) died at startup: "unknown configuration field `projects.*.ame-worktrees\...'`"
test('trust args never use the dotted projects.<path>.trust_level form (dotted folders crashed codex at startup)', () => {
  for (const dir of ['d:\\ametyping\\.ame-worktrees\\pet-femme-soule', '/home/u/.claude/worktrees/x', 'd:\\my.proj\\v1.2']) {
    const args = codexTrust.buildCodexTrustArgs([dir]);
    assert.equal(args.length, 2);
    assert.equal(args[0], '-c');
    assert.match(args[1], /^projects=\{.+\}$/);
    assert.ok(!/^projects\./.test(args[1]), args[1]);
    assert.ok(!/\s/.test(args[1]), 'no spaces: it must stay one argument through PowerShell / cmd.exe');
  }
  // an apostrophe in the path falls back to a JSON-quoted TOML key
  assert.equal(codexTrust.buildCodexTrustArgs(["/home/it's/.wt"])[1], 'projects={"/home/it\'s/.wt"={trust_level=\'trusted\'}}');
});

// the real CLI, if this computer has one: `codex features list` loads the config like a launch does, offline
function nativeCodex() {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.platform !== 'win32') {
    for (const d of dirs) { const f = path.join(d, 'codex'); if (fs.existsSync(f)) return f; }
    return null;
  }
  for (const d of dirs) {
    if (!fs.existsSync(path.join(d, 'codex.cmd'))) continue;
    const vendor = path.join(d, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor');
    try {
      for (const t of fs.readdirSync(vendor)) { const f = path.join(vendor, t, 'bin', 'codex.exe'); if (fs.existsSync(f)) return f; }
    } catch {}
  }
  return null;
}
test('the real codex CLI accepts the trust args for a folder under .ame-worktrees (and the old form is what failed)', { skip: !nativeCodex() }, () => {
  const { spawnSync } = require('child_process');
  const exe = nativeCodex();
  const dir = process.platform === 'win32' ? 'd:\\ametyping\\.ame-worktrees\\pet-femme-soule' : '/home/u/.ame-worktrees/pet-femme-soule';
  const run = (...a) => spawnSync(exe, ['-c', 'check_for_update_on_startup=false', ...a, 'features', 'list'], { encoding: 'utf8', timeout: 90000 });
  const good = run(...codexTrust.buildCodexTrustArgs([dir, path.dirname(dir)]));
  assert.equal(good.status, 0, (good.stderr || '') + (good.stdout || ''));
  const old = run('-c', `projects.${codexTrust.formatTomlKey(dir)}.trust_level='trusted'`);
  if (old.status === 0) return;   // a codex that accepts the dotted form again: nothing to prove here
  assert.match((old.stderr || '') + (old.stdout || ''), /unknown configuration field/);
});
