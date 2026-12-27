// e2e: 设备更新 & 一键配置 through a real server and a real agent over their websocket. The agent runs from this
// repository -- a development checkout -- so it must report its version and never take an update; 一键配置 makes the
// computer's key at a fake Magpie (management API) and the agent writes Claude Code / Codex / OpenCode files in its
// temp home. Nothing real is touched.
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), cp = require('child_process');
const R = path.resolve(__dirname, '..'), auth = require(R + '/server/auth');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-fleet-e2e-'));
const HOME = path.join(T, 'home'), SERVER_HOME = path.join(T, 'server-home'), CFG = path.join(T, 'srv/config.json');
const PORT = 18852, kids = [];
fs.mkdirSync(path.dirname(CFG), { recursive: true }); fs.mkdirSync(SERVER_HOME); fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.claude/settings.json'), JSON.stringify({ model: 'opus', env: { HTTP_PROXY: 'http://127.0.0.1:9' } }));
const env = { ...process.env, HOME: SERVER_HOME, USERPROFILE: SERVER_HOME, AME_REMOTE_CONFIG: CFG, AME_NO_MCP_INSTALL: '1' };
delete env.AME_CC_HOME;
const node = (args, e = {}) => cp.execFileSync(process.execPath, args, { env: { ...env, ...e }, windowsHide: true }).toString();
node([R + '/server/setup.js', 'init'], { AME_USER: 'u', AME_PASSWORD: 'fleet-e2e-password' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const ok = (name, value, info) => { value ? passed++ : failed++; console.log((value ? 'PASS ' : 'FAIL ') + name + (value || info === undefined ? '' : ' ' + JSON.stringify(info).slice(0, 400))); };

// a Magpie with the management API: the admin key, then the gateway keys it makes
const magpieKeys = [], magpieSeen = [];
const magpie = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
    magpieSeen.push({ url: req.url, origin: req.headers.origin, fetchMode: req.headers['sec-fetch-mode'] });
    const send = (s, j) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (req.headers.authorization !== 'Bearer admin-e2e-key') return send(401, { error: { code: 'admin_key_required' } });
    if (req.url === '/v1/magpie/admin/gateway-keys') return send(200, { keys: magpieKeys });
    if (req.url === '/v1/magpie/admin/gateway-keys/add-key') { const d = JSON.parse(body); magpieKeys.push({ id: 'g' + magpieKeys.length, name: d.name }); return send(200, { keys: magpieKeys, secret: 'sk-e2e-machine-key' }); }
    send(404, { error: { message: 'this action is not in the management API' } });
  });
});

function request(method, target, body, cookie) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ hostname: '127.0.0.1', port: PORT, path: target, method,
      headers: { Origin: 'http://127.0.0.1:' + PORT, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...(cookie ? { Cookie: cookie } : {}) } },
    (res) => { let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => {
      let value = {}; try { value = JSON.parse(raw); } catch {}
      resolve({ value, cookie: String(res.headers['set-cookie'] || '').split(';')[0], status: res.statusCode });
    }); });
    r.setTimeout(30000, () => r.destroy(new Error('request timeout'))); r.on('error', reject); r.end(data);
  });
}
async function until(fn, n = 200) { for (let i = 0; i < n; i++) { if (await fn()) return true; await sleep(50); } return false; }
let childErr = '';
function start(file, extra = {}) {
  const p = cp.spawn(process.execPath, [file], { env: { ...env, ...extra }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  p.stderr.on('data', (d) => { childErr = (childErr + d).slice(-2000); });
  kids.push(p);
}

(async () => {
  try {
    await new Promise((r) => magpie.listen(0, '127.0.0.1', r));
    fs.writeFileSync(path.join(T, 'admin.key'), 'admin-e2e-key\n');
    const cfg = JSON.parse(fs.readFileSync(CFG)); cfg.web.port = PORT;
    cfg.magpie = { baseURL: `http://127.0.0.1:${magpie.address().port}/v1`, adminKeyFile: path.join(T, 'admin.key') };
    fs.writeFileSync(CFG, JSON.stringify(cfg));
    const tok = node([R + '/server/setup.js', 'add-agent', 'box']).split('\n').map((s) => s.trim()).find((s) => /^[A-Za-z0-9_-]{30,}$/.test(s));
    const ACFG = path.join(T, 'agent.json');
    fs.writeFileSync(ACFG, JSON.stringify({ server: 'ws://127.0.0.1:' + PORT + '/agent', token: tok, name: 'box', control: true, petPort: 18853, scanMs: 200 }));
    // a bundle at a commit the checkout is not at
    const dataDir = path.join(path.dirname(CFG), 'data', 'fleet', 'bundle');
    fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'manifest.json'), JSON.stringify({ commit: 'c'.repeat(40), at: new Date().toISOString(), files: {}, headless: [], known: [] }));

    start(R + '/server/server.js');
    await until(async () => { try { return (await request('GET', '/login')).status === 200; } catch { return false; } });
    // Use portable fixtures even on a host without either CLI installed.
    const bin = path.join(HOME, '.local', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const id of ['claude', 'opencode']) {
      const win = process.platform === 'win32';
      fs.writeFileSync(path.join(bin, id + (win ? '.cmd' : '')), win ? '@echo 2.1.0\r\n' : '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
    }
    start(R + '/agent/agent.js', { HOME, USERPROFILE: HOME, CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'), OPENCODE_CONFIG_DIR: path.join(HOME, '.config/opencode'),
      AME_MESH_BRIDGE_PORT: '18854', AGY_CONFIG_DIR: path.join(HOME, '.gemini/config'), CODEX_HOME: path.join(HOME, '.codex'),
      AME_AGENT_CONFIG: ACFG, AME_HARNESS_DELAY_MS: '1500', AME_NO_NET_PROBE: '1' });
    const login = await request('POST', '/api/login', { user: 'u', password: 'fleet-e2e-password', code: auth.totpAt(cfg.totpSecret, Math.floor(Date.now() / 30000)) });
    const cookie = login.cookie;
    const view = async () => (await request('GET', '/api/fleet', null, cookie)).value;
    const box = async () => ((await view()).machines || []).find((m) => m.name === 'box');
    ok('the agent reports its version on connecting', await until(async () => { const m = await box(); return m && m.version && m.version.commit; }), childErr);
    const m = await box();
    ok('this checkout is a git copy at its HEAD', m.version.mode === 'git' && m.version.commit === cp.execFileSync('git', ['-C', path.resolve(R, '..'), 'rev-parse', 'HEAD']).toString().trim(), m.version);
    ok('a development checkout says why it is not updated', m.version.auto === false && /工作树|分支|没提交|本地改了文件|autoUpdate/.test(m.version.why), m.version);
    ok('the bundle and the machine behind it are shown', (await view()).bundle.commit === 'c'.repeat(40) && m.behind === true);
    const up = (await request('POST', '/api/fleet/update', { machine: 'box' }, cookie)).value;
    ok('updating a development checkout is refused, even when asked', up.ok === false && /工作树|分支|没提交|本地改了文件|autoUpdate/.test(up.msg), up);
    await sleep(3500);                                                // (past the automatic check after hello)
    ok('nothing was started for it on its own', !(await box()).run);

    // Local MCP -> loopback bridge -> authenticated agent WS -> user library -> Fleet -> CLI.
    fs.mkdirSync(path.join(HOME, '.config/opencode'), { recursive: true });
    const { scan } = require('../agent/skill-package');
    const source = process.env.AME_TEST_SKILL_DIR || path.join(T, 'fixture-skill');
    if (!process.env.AME_TEST_SKILL_DIR) {
      fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(source, 'SKILL.md'), '# 测试');
      fs.writeFileSync(path.join(source, 'scripts/demo.py'), '# 你好\n'.repeat(20000));
    }
    const skill = path.basename(source), pkg = scan(skill, source);
    const upload = (preview) => {
      const params = { name: 'mesh_skill_upload', arguments: { path: source, preview } };
      const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) + '\n';
      const output = cp.execFileSync(process.execPath, [R + '/../tools/ame-mesh.js', 'mcp'], {
        env: { ...env, HOME, USERPROFILE: HOME, AME_MESH_PORT: '18854' },
        input, encoding: 'utf8', windowsHide: true, timeout: 30000,
      });
      return JSON.parse(JSON.parse(output).result.content[0].text);
    };
    const preview = await upload(true);
    ok('preview lists files without publishing', preview.ok && preview.preview && preview.changed.length === pkg.files.length &&
      !(await request('GET', '/api/mesh/skills', null, cookie)).value.skills.some((s) => s.name === skill), preview);
    const published = await upload(false);
    ok('MCP uploads the directory and the panel sees it', published.ok && published.hash === pkg.hash &&
      (await request('GET', '/api/mesh/skills', null, cookie)).value.skills.some((s) => s.name === skill && !s.builtin), published);
    const sync = async () => (await request('POST', '/api/fleet/sync-skills', { machine: '*', names: [skill] }, cookie)).value;
    const first = await sync();
    ok('directory reaches four CLI targets with identical hashes: ' + skill, first.ok && first.machines[0].targets.length === 4 &&
      first.machines[0].targets.every((dir) => scan(skill, path.join(dir, skill)).hash === pkg.hash), first);
    const repeat = await sync();
    ok('second sync writes nothing', repeat.ok && repeat.machines[0].written === 0, repeat);
    const removed = (await request('POST', '/api/mesh/skills', { op: 'reset', name: skill }, cookie)).value;
    const cleanup = async (machine, action, token) =>
      (await request('POST', '/api/fleet/sync-skills', { machine, cleanup: action, token }, cookie)).value;
    const plan = (await cleanup('*', 'preview')).machines[0];
    ok('removing the test Skill only offers a preview, files still present', removed.ok && plan.ok &&
      plan.files.length === first.machines[0].written && plan.files.every((f) => fs.existsSync(f)), plan);
    const retired = (await cleanup('box', 'retire', plan.token)).machines[0];
    ok('confirmed files move to backup on the selected test machine', retired.ok && retired.moved === plan.files.length &&
      fs.existsSync(retired.backup) && plan.files.every((f) => !fs.existsSync(f)), retired);

    const saved = (await request('POST', '/api/fleet/settings', { auto: true, gateway: 'https://gw.e2e.example/v1', proxy: 'http://127.0.0.1:10808', models: { opus: 'e2e/opus' } }, cookie)).value;
    ok('settings saved, the gateway without /v1, the default proxy', saved.ok && saved.settings.gateway === 'https://gw.e2e.example' && saved.settings.proxy === 'http://127.0.0.1:10808', saved);
    ok('the panel says Magpie keys can be made', (await view()).magpie.ok === true);
    await until(async () => !!(await box()).version.harnesses);       // (looked up a while after the agent starts)
    const hs = (await box()).version.harnesses;
    ok('the agent reports the four harnesses it looked for', Array.isArray(hs) && hs.map((x) => x.id).join() === 'claude,codex,opencode,agy' && hs.every((x) => typeof x.installed === 'boolean'), hs);
    const bad = (await request('POST', '/api/fleet/harness', { machine: 'box', id: '*', action: 'install' }, cookie)).value;
    ok('installing everything at once is refused (only updates go together)', bad.ok === false && /一起更新/.test(bad.msg), bad);
    ok('each harness says how it was installed', hs.filter((x) => x.installed).every((x) => x.method === 'npm' || x.method === 'self'), hs);
    const v0 = await view();
    ok('the daily harness check is on by default at 03:40, before the 04:30 report', v0.settings.daily.on === true && v0.settings.daily.at === '03:40' && !!v0.releases, v0.settings);
    const dset = (await request('POST', '/api/fleet/settings', { daily: { on: true, at: '03:15' }, harnessOff: { machine: 'box', off: true } }, cookie)).value;
    ok('the daily check time and a computer set off are saved', dset.ok && dset.settings.daily.at === '03:15' && dset.settings.harnessOff.box === true, dset);
    const badTime = (await request('POST', '/api/fleet/settings', { daily: { at: '25:99' } }, cookie)).value;
    ok('a wrong time keeps the old one', badTime.ok && badTime.settings.daily.at === '03:15', badTime);
    ok('the computer shows as set off', (await box()).harnessOff === true);
    await request('POST', '/api/fleet/settings', { harnessOff: { machine: 'box', off: false } }, cookie);
    ok('and on again', (await box()).harnessOff === false);
    ok('both clients enroll automatically before manual setup', await until(async () =>
      (await box()).version.magpieKey?.name === 'windose-box' && fs.existsSync(path.join(HOME, '.config/opencode/opencode.json')) &&
      JSON.parse(fs.readFileSync(path.join(HOME, '.claude/settings.json'))).env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'e2e/opus'));
    const c = (await request('POST', '/api/fleet/configure', { machine: 'box', targets: ['claude', 'codex', 'opencode'], proxy: 'http://127.0.0.1:7890' }, cookie)).value;
    ok('一键配置 reuses the automatically issued key', c.ok === true && c.key && !c.key.issued && c.key.name === 'windose-box', c);
    ok('the key was made through the management API with no browser headers', magpieKeys.length === 1 && magpieKeys[0].name === 'windose-box' && magpieSeen.filter((s) => s.url.startsWith('/v1/magpie/admin/')).every((s) => !s.origin && !s.fetchMode), magpieSeen);
    const s = JSON.parse(fs.readFileSync(path.join(HOME, '.claude/settings.json'), 'utf8'));
    ok('Claude Code settings point at the gateway with the key, the rest kept', s.env.ANTHROPIC_AUTH_TOKEN === 'sk-e2e-machine-key' && s.env.ANTHROPIC_BASE_URL === 'https://gw.e2e.example' && s.env.HTTP_PROXY === 'http://127.0.0.1:9' && s.model === 'opus' && s.env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'e2e/opus', s);
    ok('Claude Code reaches the gateway directly though the file has a proxy (NO_PROXY)', /gw\.e2e\.example/.test(s.env.NO_PROXY || ''), s.env);
    const net = JSON.parse(fs.readFileSync(path.join(HOME, '.ametyping/harness-net.json'), 'utf8'));
    ok('Codex keeps its own sign-in: no config.toml written, the computer\'s proxy recorded for it', !fs.existsSync(path.join(HOME, '.codex/config.toml')) && net.proxy === 'http://127.0.0.1:7890' && net.tools.includes('codex'), net);
    ok('the computer\'s own proxy is kept on the server and reported back by the agent', (await box()).proxy === 'http://127.0.0.1:7890' && await until(async () => (await box()).version.proxy === 'http://127.0.0.1:7890'));
    ok('OpenCode has the key file', fs.readFileSync(path.join(HOME, '.config/opencode/.secrets/magpie-nas.key'), 'utf8').trim() === 'sk-e2e-machine-key');
    const page = JSON.stringify(await view()), state = fs.readFileSync(path.join(path.dirname(CFG), 'data', 'fleet', 'state.json'), 'utf8');
    ok('neither the panel nor the server state holds the secret', !/sk-e2e-machine-key/.test(page) && !/sk-e2e-machine-key/.test(state));
    ok('the agent now reports the key id (no secret)', await until(async () => { const b = await box(); return b.version.magpieKey && b.version.magpieKey.id === 'g0'; }));
    const again = (await request('POST', '/api/fleet/configure', { machine: 'box', targets: ['claude'] }, cookie)).value;
    ok('a second 一键配置 keeps the computer\'s key', again.ok && again.key.issued === false && magpieKeys.length === 1, again);
    ok('agent supports event-driven checks', (await box()).version.clientReconcile === true);
    const ccFile = path.join(HOME, '.claude/settings.json'), ocFile = path.join(HOME, '.config/opencode/opencode.json');
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    const oc = read(ocFile), cc = read(ccFile);
    oc.model = 'edited'; oc.plugins = ['keep-me']; cc.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'stale';
    fs.writeFileSync(ocFile, JSON.stringify(oc)); fs.writeFileSync(ccFile, JSON.stringify(cc));
    const template = { model: 'magpie/group/main', providers: { magpie: { models: { 'group/main': {} } } } };
    const change = (await request('POST', '/api/fleet/settings', { opencode: template, models: { opus: 'cc/claude-opus-5-5' }, pinOpus: true }, cookie)).value;
    ok('saving the template pushes both clients without a configure request', change.ok && change.settings.pinOpus &&
      await until(() => read(ccFile).env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'cc/claude-opus-5-5' && read(ocFile).model === template.model));
    ok('old mapping cleared, plugins and local key kept', !read(ccFile).env.ANTHROPIC_DEFAULT_SONNET_MODEL &&
      read(ocFile).plugins[0] === 'keep-me' && read(ccFile).env.ANTHROPIC_AUTH_TOKEN === s.env.ANTHROPIC_AUTH_TOKEN && magpieKeys.length === 1);
    const revision = (await view()).client.rev;
    // Real fs events: an editor's atomic rename, an in-place write and a changed key file.
    const edited = read(ccFile);
    edited.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'changed-locally';
    edited.model = 'opus[1m]';
    fs.writeFileSync(ccFile + '.tmp', JSON.stringify(edited));
    fs.renameSync(ccFile + '.tmp', ccFile);
    fs.writeFileSync(ocFile, JSON.stringify({ ...read(ocFile), model: 'changed-locally' }));
    const keyFile = path.join(HOME, '.config/opencode/.secrets/magpie-nas.key');
    fs.writeFileSync(keyFile, 'edited');
    ok('file events repair both clients without a new revision', await until(() =>
      read(ccFile).env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'cc/claude-opus-5-5' && read(ocFile).model === template.model &&
      fs.readFileSync(keyFile, 'utf8').trim() === 'sk-e2e-machine-key') && (await view()).client.rev === revision);
    ok('local model selector and plugins survive repair', read(ccFile).model === 'opus[1m]' && read(ocFile).plugins[0] === 'keep-me');
    fs.writeFileSync(ccFile, JSON.stringify(edited));
    ok('watch still sees the next edit after atomic repair', await until(() => read(ccFile).env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'cc/claude-opus-5-5'));
    const choose = (clientSource) => request('POST', '/api/fleet/settings', { clientSource }, cookie);
    ok('select the template machine', (await choose('box')).value.ok === true);
    const src = read(ccFile), srcOC = read(ocFile);
    src.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'cc/sonnet-custom';
    src.env.PRIVATE_LOCAL = 'private-env-never-send';
    srcOC.providers.magpie.models['group/new'] = { name: 'New model', modelID: 'group/new' };
    srcOC.model = 'magpie/group/new';
    srcOC.agents = { general: { model: 'magpie/group/new', prompt: 'private-prompt-never-send' } };
    fs.writeFileSync(ccFile, JSON.stringify(src)); fs.writeFileSync(ocFile, JSON.stringify(srcOC));
    ok('source changes become NAS defaults', await until(async () => {
      const v = await view();
      return v.settings.models.sonnet === 'cc/sonnet-custom' && v.settings.opencode.model === 'magpie/group/new' && !v.client.behind.length;
    }));
    const stored = fs.readFileSync(path.join(path.dirname(CFG), 'data', 'fleet', 'state.json'), 'utf8');
    ok('template has no keys, local env or prompts', !/never-send|sk-e2e-machine-key/.test(stored) &&
      read(ocFile).agents.general.prompt === 'private-prompt-never-send' && read(ccFile).env.PRIVATE_LOCAL === 'private-env-never-send');
    ok('restore NAS authority', (await choose('')).value.ok === true);
    fs.writeFileSync(ccFile, JSON.stringify(edited));
    ok('former source becomes a follower', await until(() => read(ccFile).env.ANTHROPIC_DEFAULT_SONNET_MODEL === 'cc/sonnet-custom'));
    const anon = await request('POST', '/api/fleet/configure', { machine: 'box', targets: ['claude'] });
    ok('not without a login', anon.status === 401 || anon.value.ok !== true);
  } catch (e) { ok('script ' + e.stack, false); }
  finally {
    for (const k of kids) { try { k.kill(); } catch {} }
    magpie.close();
    await sleep(300);
    try { fs.rmSync(T, { recursive: true, force: true }); } catch {}
    console.log(`${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
