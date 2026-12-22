'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { createRemoteControl, cleanMeshEnv: winCleanMeshEnv } = require('../../app/remote-control');
const { cleanMeshEnv: linuxCleanMeshEnv, buildTail } = require('../../headless/launch');

test('cleanMeshEnv accepts only valid AME_PROJECT_ID and AME_NODE_ID strings', () => {
  for (const clean of [winCleanMeshEnv, linuxCleanMeshEnv]) {
    assert.equal(clean(null), null);
    assert.equal(clean(undefined), null);
    assert.equal(clean('proj_1'), null);
    assert.equal(clean(['AME_PROJECT_ID']), null);
    assert.equal(clean({}), null);
    assert.equal(clean({ OTHER: 'abc', PATH: '/tmp' }), null);
    assert.equal(clean({ AME_PROJECT_ID: 123, AME_NODE_ID: true }), null);
    assert.equal(clean({ AME_PROJECT_ID: '', AME_NODE_ID: 'bad value' }), null);
    assert.equal(clean({ AME_PROJECT_ID: 'a;rm -rf /', AME_NODE_ID: '$(calc)' }), null);
    assert.equal(clean({ AME_PROJECT_ID: 'a'.repeat(61) }), null);

    const maxId = 'A'.repeat(60);
    assert.deepEqual(
      clean({ AME_PROJECT_ID: maxId, AME_NODE_ID: 'node_01-alpha', EXTRA: 'ignored' }),
      { AME_PROJECT_ID: maxId, AME_NODE_ID: 'node_01-alpha' },
    );
    assert.deepEqual(clean({ AME_PROJECT_ID: 'proj-1' }), { AME_PROJECT_ID: 'proj-1' });
    assert.deepEqual(
      clean({ AME_PROJECT_ID: 'proj-1', AME_NODE_ID: 'node-1', AME_CPUS: '44', AME_MEM_GIB: '64.5' }),
      { AME_PROJECT_ID: 'proj-1', AME_NODE_ID: 'node-1', AME_CPUS: '44', AME_MEM_GIB: '64.5' },
    );
    assert.deepEqual(
      clean({ AME_PROJECT_ID: 'proj-1', AME_CPUS: '0', AME_MEM_GIB: '32;calc' }),
      { AME_PROJECT_ID: 'proj-1' },
    );
  }
});

test('Windows launch keeps direct exe/args without meshEnv and wraps in PowerShell with meshEnv', { skip: process.platform !== 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-win-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const claudeExe = path.join(bin, 'claude.exe');
  const opencodeExe = path.join(bin, 'opencode.exe');
  fs.writeFileSync(claudeExe, '');
  fs.writeFileSync(opencodeExe, '');

  const oldPath = process.env.PATH;
  const oldCcHome = process.env.AME_CC_HOME;
  process.env.PATH = bin;
  process.env.AME_CC_HOME = path.join(home, 'cc-environments');

  const calls = [];
  const bridge = {
    launch: async (...args) => { calls.push(args); return 4321; },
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
    // 1) Claude without meshEnv: exact direct exe/args/cwd
    const r1 = await rc.launch(home, 'hello world', '', 'claude', null);
    assert.equal(r1.ok, true, r1.msg);
    assert.deepEqual(calls[0], [claudeExe, ['hello world'], home]);

    // 2) Claude with invalid-only meshEnv: treated as null, still direct
    const r2 = await rc.launch(home, 'hello', '', 'claude', null, { BAD: 'x', AME_PROJECT_ID: 'bad space' });
    assert.equal(r2.ok, true, r2.msg);
    assert.deepEqual(calls[1], [claudeExe, ['hello'], home]);

    // 3) Claude with valid meshEnv: PowerShell sets $env:AME_PROJECT_ID and $env:AME_NODE_ID
    const r3 = await rc.launch(home, 'hello', '', 'claude', null, {
      AME_PROJECT_ID: 'proj_1',
      AME_NODE_ID: 'node-2',
      INJECT: '$(calc)',
    });
    assert.equal(r3.ok, true, r3.msg);
    assert.equal(calls[2][0], 'powershell.exe');
    const psArgs3 = calls[2][1];
    const cmd3 = Buffer.from(psArgs3[psArgs3.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    assert.match(cmd3, /\$env:AME_PROJECT_ID = 'proj_1';/);
    assert.match(cmd3, /\$env:AME_NODE_ID = 'node-2';/);
    assert.doesNotMatch(cmd3, /INJECT|calc/);
    assert.ok(cmd3.includes(`& '${claudeExe}' 'hello'`));

    // 4) OpenCode without meshEnv: direct exe/args/cwd
    const r4 = await rc.launch(home, 'fix bug', '', 'opencode', null);
    assert.equal(r4.ok, true, r4.msg);
    assert.deepEqual(calls[3], [opencodeExe, ['--prompt', 'fix bug'], home]);

    // 5) OpenCode with meshEnv: PowerShell wrapper sets $env:* before & opencode.exe
    const r5 = await rc.launch(home, 'fix bug', '', 'opencode', null, { AME_PROJECT_ID: 'p9', AME_NODE_ID: 'n9' });
    assert.equal(r5.ok, true, r5.msg);
    assert.equal(calls[4][0], 'powershell.exe');
    const psArgs5 = calls[4][1];
    const cmd5 = Buffer.from(psArgs5[psArgs5.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    assert.match(cmd5, /^Remove-Item Env:NO_COLOR [^\n]*; \$env:AME_PROJECT_ID = 'p9'; \$env:AME_NODE_ID = 'n9'; & /);   // colours kept (mesh-launch.js)
    assert.ok(cmd5.includes(`'${opencodeExe}' '--prompt' 'fix bug'`));

    // 6) Claude with local API profile + meshEnv: $env:* prepended before profile windowCommand
    const ccRoot = process.env.AME_CC_HOME;
    fs.mkdirSync(path.join(ccRoot, 'apinebula'), { recursive: true });
    fs.writeFileSync(path.join(ccRoot, 'Start-CC.ps1'), '# fixture');
    fs.writeFileSync(path.join(ccRoot, 'apinebula', 'settings.json'), JSON.stringify({
      model: 'opus',
      env: { ANTHROPIC_BASE_URL: 'https://n.example', ANTHROPIC_AUTH_TOKEN: 'tok' },
    }));
    const r6 = await rc.launch(home, 'hi', '', 'claude', { id: 'nebula', local: true }, { AME_PROJECT_ID: 'p_api', AME_NODE_ID: 'n_api' });
    assert.equal(r6.ok, true, r6.msg);
    assert.equal(calls[5][0], 'powershell.exe');
    const psArgs6 = calls[5][1];
    assert.ok(psArgs6.includes('Bypass'));
    const cmd6 = Buffer.from(psArgs6[psArgs6.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    assert.match(cmd6, /^Remove-Item Env:NO_COLOR [^\n]*; \$env:AME_PROJECT_ID = 'p_api'; \$env:AME_NODE_ID = 'n_api'; \$windosePreviousApi=/);
    assert.match(cmd6, /Start-CC\.ps1/);

    // 7) Windows resume preserves session model for AGY (display label -> slug), Codex (slug + effort), and Claude
    const agyExe = path.join(bin, 'agy.exe');
    const codexExe = path.join(bin, 'codex.exe');
    fs.writeFileSync(agyExe, '');
    fs.writeFileSync(codexExe, '');
    const u1 = '11111111-2222-3333-4444-555555555555';
    const rAgyRes = await rc.launch(home, '', 'agy:' + u1, 'claude', null, null, 'Gemini Carbon (Medium)');
    assert.equal(rAgyRes.ok, true, rAgyRes.msg);
    assert.deepEqual(calls[6], [agyExe, ['--model', 'gemini-4-carbon-medium', '--conversation', u1], home]);

    const rClaudeRes = await rc.launch(home, '', u1, 'claude', null, null, 'sonnet');
    assert.equal(rClaudeRes.ok, true, rClaudeRes.msg);
    assert.deepEqual(calls[7], [claudeExe, ['--model', 'sonnet', '--resume', u1], home]);
  } finally {
    process.env.PATH = oldPath;
    if (oldCcHome === undefined) delete process.env.AME_CC_HOME;
    else process.env.AME_CC_HOME = oldCcHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('headless/launch.js passes syntax check and formats agy/other tails properly', () => {
  const launchPath = path.resolve(__dirname, '../../headless/launch.js');
  cp.execFileSync(process.execPath, ['-c', launchPath], { stdio: 'pipe' });

  assert.equal(buildTail({ agy: true, prompt: '  hello agy  ' }), " -i 'hello agy'");
  assert.equal(buildTail({ agy: true, model: 'claude-sonnet-5-5-medium', prompt: 'hi' }), " --model 'claude-sonnet-5-5-medium' -i 'hi'");
  assert.equal(buildTail({ agy: true, model: 'bad;rm -rf /', prompt: 'hi' }), " -i 'hi'");
  assert.equal(buildTail({ agy: true, prompt: '   ' }), '');
  assert.equal(buildTail({ agy: true, prompt: '' }), '');
  assert.equal(buildTail({ agy: true, agyThread: '11111111-2222-3333-4444-555555555555', prompt: 'ignored' }),
    " --conversation '11111111-2222-3333-4444-555555555555'");
  assert.equal(buildTail({ agy: true, agyThread: '11111111-2222-3333-4444-555555555555', model: 'Gemini Carbon (Medium)' }),
    " --model 'gemini-4-carbon-medium' --conversation '11111111-2222-3333-4444-555555555555'");
  assert.equal(buildTail({ thread: 't-123' }), " -c check_for_update_on_startup=false resume 't-123'");
  assert.equal(buildTail({ codex: true, thread: 't-123', model: 'gpt-6.3-astra-high' }),
    " -c check_for_update_on_startup=false --model 'gpt-6.3-astra' -c 'model_reasoning_effort=\"high\"' resume 't-123'");
  assert.equal(buildTail({ codex: true, model: 'gpt-6.2-sol', prompt: 'hi' }), " -c check_for_update_on_startup=false --model 'gpt-6.2-sol' 'hi'");
  assert.equal(buildTail({ kiro: true, prompt: 'hi kiro' }), " chat 'hi kiro'");
  assert.equal(buildTail({ kiroThread: 'k-123' }), " chat --resume-id 'k-123'");
  assert.equal(buildTail({ kiroThread: 'k-123', model: 'claude-opus-5.5' }), " chat --resume-id 'k-123' --model 'claude-opus-5.5'");
  assert.equal(buildTail({ kiroThread: 'k-123', model: 'auto' }), " chat --resume-id 'k-123'");
  assert.equal(buildTail({ resume: '22222222-2222-3333-4444-555555555555' }),
    " --resume '22222222-2222-3333-4444-555555555555'");
  assert.equal(buildTail({ resume: '22222222-2222-3333-4444-555555555555', model: 'sonnet' }),
    " --model 'sonnet' --resume '22222222-2222-3333-4444-555555555555'");
  assert.equal(buildTail({ prompt: 'hi claude' }), " 'hi claude'");
});

test('headless/launch.js injects meshEnv into agy envFile and opencode tmux command without live tmux', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-mesh-headless-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const agyPath = path.join(bin, 'agy');
  const ocPath = path.join(bin, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  fs.writeFileSync(agyPath, '');
  fs.writeFileSync(ocPath, '');

  const launchModPath = require.resolve('../../headless/launch');
  const origExecFile = cp.execFile;
  const captured = [];

  cp.execFile = (file, args, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    const tmuxArgs = file === 'systemd-run' ? args.slice(args.indexOf('tmux') + 1) : args;
    const cmd = tmuxArgs[tmuxArgs.length - 1];
    let envContents = '';
    const m = /^\. '([^']+)'/.exec(cmd);
    if (m && fs.existsSync(m[1])) envContents = fs.readFileSync(m[1], 'utf8');
    captured.push({ file, tmuxArgs, cmd, envContents });
    done(new Error('mock-tmux-stop'), '', 'mock-tmux-stop');
  };

  delete require.cache[launchModPath];
  const { launch } = require('../../headless/launch');

  try {
    await launch({
      cwd: tmp,
      prompt: '  run check  ',
      env: { PATH: bin },
      tool: 'agy',
      meshEnv: { AME_PROJECT_ID: 'proj_linux', AME_NODE_ID: 'node_linux', BAD: 'x' },
    });
    assert.equal(captured.length, 1);
    assert.match(captured[0].cmd, / -i 'run check'$/);
    assert.match(captured[0].envContents, /^export AME_PROJECT_ID='proj_linux'$/m);
    assert.match(captured[0].envContents, /^export AME_NODE_ID='node_linux'$/m);
    assert.doesNotMatch(captured[0].envContents, /BAD=/);

    await launch({
      cwd: tmp,
      prompt: 'open check',
      env: { PATH: bin },
      tool: 'opencode',
      meshEnv: { AME_PROJECT_ID: 'proj_oc', AME_NODE_ID: 'node_oc' },
    });
    assert.equal(captured.length, 2);
    assert.match(captured[1].cmd, /^export AME_PROJECT_ID='proj_oc' AME_NODE_ID='node_oc'; exec /);
  } finally {
    cp.execFile = origExecFile;
    delete require.cache[launchModPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// OpenCode v2's TUI has no --model flag: `-m` made it print its usage and exit (the window flashed, the tmux session
// vanished). A chosen model is set by creating the session first through the service and opening it with -s.
const SES = 'ses_t2bmodel123456';
function apiAnswer(args, over = {}) {
  const body = JSON.parse(args[args.indexOf('-d') + 1]);
  return { body, out: JSON.stringify({ data: { id: SES, model: { ...body.model, variant: 'default' }, ...over } }) };
}

test('Windows launch of OpenCode with a model: session is created with it, the TUI opens it with -s, no -m', { skip: process.platform !== 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-oc-model-win-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const opencodeExe = path.join(bin, 'opencode.exe');
  fs.writeFileSync(opencodeExe, '');
  const oldPath = process.env.PATH;
  const origExecFile = cp.execFile;
  process.env.PATH = bin;
  const api = [];
  let mode = 'ok';
  cp.execFile = (file, args, opts, cb) => {
    api.push({ file, args });
    if (mode === 'down') return cb(new Error('connect ECONNREFUSED'), '', 'service is not running');
    cb(null, apiAnswer(args).out, '');
  };
  const calls = [];
  const rc = createRemoteControl({
    sessions: new Map(), permissions: { list: () => [] }, procAlive: async () => false, pushBubble() {}, home: () => home,
    bridge: { launch: async (...a) => { calls.push(a); return 4321; }, screen: async () => null },
  });
  try {
    const r = await rc.launch(home, 'fix bug', '', 'opencode', null, null, 'google-ai-plan/gemini-4-neon');
    assert.equal(r.ok, true, r.msg);
    assert.equal(api.length, 1);
    assert.equal(api[0].file, opencodeExe);
    assert.deepEqual(JSON.parse(api[0].args[api[0].args.indexOf('-d') + 1]).model, { providerID: 'google-ai-plan', id: 'gemini-4-neon' });
    assert.deepEqual(calls[0], [opencodeExe, ['-s', SES, '--prompt', 'fix bug'], home]);
    assert.ok(!calls[0][1].includes('-m'));

    // meshEnv wrapper: same arguments inside the PowerShell command
    const r2 = await rc.launch(home, 'fix bug', '', 'opencode', null, { AME_PROJECT_ID: 'p9', AME_NODE_ID: 'n9' }, 'google-ai-plan/gemini-4-neon');
    assert.equal(r2.ok, true, r2.msg);
    const ps = calls[1][1];
    const cmd = Buffer.from(ps[ps.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    assert.ok(cmd.includes(`'${opencodeExe}' '-s' '${SES}' '--prompt' 'fix bug'`), cmd);
    assert.doesNotMatch(cmd, /'-m'/);

    // no model / a resumed session: the service is not asked, arguments as before
    api.length = 0;
    await rc.launch(home, 'plain', '', 'opencode', null);
    assert.equal(api.length, 0);
    assert.deepEqual(calls[2], [opencodeExe, ['--prompt', 'plain'], home]);
    await rc.launch(home, '', 'opencode:' + SES, 'opencode', null, null, 'google-ai-plan/gemini-4-neon');
    assert.equal(api.length, 0);
    assert.deepEqual(calls[3], [opencodeExe, ['-s', SES], home]);

    // service not reachable: the TUI still opens (default model), never with -m, and the user is told
    mode = 'down';
    const r3 = await rc.launch(home, 'x', '', 'opencode', null, null, 'google-ai-plan/gemini-4-neon');
    assert.equal(r3.ok, true);
    assert.match(r3.msg, /没能预设模型 google-ai-plan\/gemini-4-neon/);
    assert.deepEqual(calls[4], [opencodeExe, ['--prompt', 'x'], home]);
  } finally {
    cp.execFile = origExecFile;
    process.env.PATH = oldPath;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('headless/launch.js OpenCode with a model: session is created with it, tmux runs `opencode -s <id>`, no -m', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-oc-model-linux-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const ocPath = path.join(bin, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  fs.writeFileSync(ocPath, '');
  const launchModPath = require.resolve('../../headless/launch');
  const origExecFile = cp.execFile;
  const api = [];
  const tmux = [];
  let down = false;
  cp.execFile = (file, args, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (args.includes('api')) {
      api.push({ file, args });
      return down ? done(new Error('ECONNREFUSED'), '', 'service is not running') : done(null, apiAnswer(args).out, '');
    }
    const tmuxArgs = file === 'systemd-run' ? args.slice(args.indexOf('tmux') + 1) : args;
    tmux.push(tmuxArgs[tmuxArgs.length - 1]);
    done(null, '', '');
  };
  delete require.cache[launchModPath];
  const { launch } = require('../../headless/launch');
  try {
    const r = await launch({ cwd: tmp, prompt: ' open check ', env: { PATH: bin }, tool: 'opencode', model: 'google-ai-plan/gemini-4-neon' });
    assert.equal(r.ok, true, r.msg);
    assert.equal(api.length, 1);
    assert.deepEqual(JSON.parse(api[0].args[api[0].args.indexOf('-d') + 1]).location, { directory: tmp });
    assert.match(tmux[0], new RegExp(`exec '${ocPath.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}' '-s' '${SES}' '--prompt' 'open check'$`));
    assert.doesNotMatch(tmux[0], /'-m'/);

    // no model, or a resumed session: the service is not asked
    api.length = 0;
    await launch({ cwd: tmp, prompt: 'plain', env: { PATH: bin }, tool: 'opencode' });
    assert.equal(api.length, 0);
    assert.match(tmux[1], /' '--prompt' 'plain'$/);
    assert.doesNotMatch(tmux[1], /'-s'/);
    await launch({ cwd: tmp, resume: 'opencode:' + SES, env: { PATH: bin }, tool: 'opencode', model: 'google-ai-plan/gemini-4-neon' });
    assert.equal(api.length, 0);
    assert.match(tmux[2], new RegExp(`'-s' '${SES}'$`));

    // service not reachable: opens with the default model, never with -m, and says so
    down = true;
    const r3 = await launch({ cwd: tmp, prompt: 'x', env: { PATH: bin }, tool: 'opencode', model: 'google-ai-plan/gemini-4-neon' });
    assert.equal(r3.ok, true);
    assert.match(r3.msg, /没能预设模型/);
    assert.match(tmux[3], /' '--prompt' 'x'$/);
    assert.doesNotMatch(tmux[3], /'-m'|'-s'/);
  } finally {
    cp.execFile = origExecFile;
    delete require.cache[launchModPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
