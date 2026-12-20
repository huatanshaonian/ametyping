'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  DEFAULT_POLICY,
  normalizePolicy,
  policyHash,
  applyPermissionsPolicy,
  mergeCodexToml,
  mergeKiroYaml,
} = require('../agent/permissions-sync');
const { createFleet: createAgentFleet } = require('../agent/fleet');
const { createFleet: createServerFleet } = require('../server/fleet');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

describe('permissions-sync module', () => {
  let home;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-perm-sync-'));
  });

  afterEach(() => {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  });

  it('normalizes policy safely and excludes autoSync from policyHash', () => {
    const p1 = normalizePolicy({
      autoSync: false,
      codex: { approvalPolicy: 'BAD VALUE!', sandboxWin: 'elevated', sandboxLinux: '' },
      opencode: { permission: { read: 'allow', __proto__: { polluted: true }, bash: { 'git *': 'allow', bad: 123 } } },
    });
    assert.equal(p1.autoSync, false);
    assert.equal(p1.codex.approvalPolicy, '');
    assert.equal(Object.prototype.hasOwnProperty.call(p1.opencode.permission, '__proto__'), false);
    assert.deepEqual(p1.opencode.permission, { read: 'allow', bash: { 'git *': 'allow' } });

    const p2 = normalizePolicy({ ...p1, autoSync: true });
    assert.equal(policyHash(p1), policyHash(p2));
  });

  it('merges Claude Code settings preserving env/hooks/local paths, supports dryRun and idempotency', () => {
    const claudeFile = path.join(home, '.claude', 'settings.json');
    write(claudeFile, JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'keep-me' },
      model: 'opus',
      permissions: {
        allow: ['Read(//d/local/**)', 'Bash(git status *)'],
        deny: ['Bash(rm -rf /)'],
        additionalDirectories: ['D:/local'],
      },
      autoMode: {
        environment: ['Local toolchain note'],
      },
    }, null, 2));

    const prevRaw = fs.readFileSync(claudeFile, 'utf8');
    const dry = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32', dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.results.find((r) => r.id === 'claude').status, 'would-change');
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), prevRaw);
    assert.equal(fs.existsSync(path.join(home, '.ametyping', 'config-backups', 'permissions')), false);

    const run1 = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(run1.ok, true);
    const clRes = run1.results.find((r) => r.id === 'claude');
    assert.equal(clRes.status, 'updated');
    assert.ok(clRes.backup && fs.existsSync(clRes.backup));

    const after = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    assert.equal(after.env.ANTHROPIC_AUTH_TOKEN, 'keep-me');
    assert.equal(after.model, 'opus');
    assert.deepEqual(after.permissions.deny, ['Bash(rm -rf /)']);
    assert.deepEqual(after.permissions.additionalDirectories, ['D:/local']);
    assert.ok(after.permissions.allow.includes('Read(//d/local/**)'));
    assert.ok(after.permissions.allow.includes('Bash(git diff *)'));
    assert.equal(after.permissions.allow.filter((x) => x === 'Bash(git status *)').length, 1);
    assert.equal(after.permissions.blockReadsOutsideWorkingDirectories, false);
    assert.equal(after.autoMode.environment[0], '$defaults');
    assert.ok(after.autoMode.environment.includes('Local toolchain note'));

    // Second run is strictly idempotent
    const run2 = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(run2.results.find((r) => r.id === 'claude').status, 'unchanged');

    // Invalid JSON is refused without clobbering
    write(claudeFile, '{ broken json');
    const bad = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(bad.ok, false);
    assert.equal(bad.results.find((r) => r.id === 'claude').status, 'error');
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), '{ broken json');
  });

  it('merges Codex top-level keys without touching table sections, per OS sandbox, preserves CRLF', () => {
    const initial = [
      '# top comment',
      'model = "gpt-5"',
      'approval_policy = "untrusted" # keep comment',
      '',
      '[projects."D:/repo"]',
      'trust_level = "trusted"',
      'approval_policy = "never"',
      '',
      '[mcp_servers.ame-mesh]',
      'default_tools_approval_mode = "approve"',
      '',
    ].join('\r\n');

    const mWin = mergeCodexToml(initial, [['approval_policy', 'on-request'], ['approvals_reviewer', 'auto_review'], ['sandbox', 'elevated']]);
    assert.ok(mWin.content.includes('\r\n'));
    assert.ok(mWin.content.includes('approval_policy = "on-request" # keep comment'));
    assert.ok(mWin.content.includes('approvals_reviewer = "auto_review"'));
    assert.ok(mWin.content.includes('sandbox = "elevated"'));
    // Table section key must remain untouched
    assert.ok(mWin.content.includes('[projects."D:/repo"]\r\ntrust_level = "trusted"\r\napproval_policy = "never"'));
    assert.ok(mWin.content.includes('default_tools_approval_mode = "approve"'));

    const codexFile = path.join(home, '.codex', 'config.toml');
    write(codexFile, initial);
    const rLinux = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'linux' });
    assert.equal(rLinux.results.find((r) => r.id === 'codex').status, 'updated');
    const linuxText = fs.readFileSync(codexFile, 'utf8');
    assert.ok(linuxText.includes('approval_policy = "on-request"'));
    assert.ok(linuxText.includes('approvals_reviewer = "auto_review"'));
    assert.equal(linuxText.includes('sandbox = "elevated"'), false);

    // Idempotent on second run
    const rLinux2 = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'linux' });
    assert.equal(rLinux2.results.find((r) => r.id === 'codex').status, 'unchanged');
  });

  it('merges Antigravity settings preserving model and trustedWorkspaces', () => {
    const agyFile = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    write(agyFile, JSON.stringify({
      model: 'Gemini Helium (XHigh)',
      agentMode: 'default',
      trustedWorkspaces: ['D:\\local'],
      permissions: { allow: ['command(git status)'] },
    }, null, 2));

    const policy = normalizePolicy({
      agy: { agentMode: 'accept-edits', toolPermission: 'always-proceed', allowNonWorkspaceAccess: true, allow: ['command(git status)', 'command(agy --help)'] },
    });
    const r = applyPermissionsPolicy({ policy, home, env: {}, platform: 'win32' });
    assert.equal(r.results.find((x) => x.id === 'agy').status, 'updated');
    const after = JSON.parse(fs.readFileSync(agyFile, 'utf8'));
    assert.equal(after.model, 'Gemini Helium (XHigh)');
    assert.deepEqual(after.trustedWorkspaces, ['D:\\local']);
    assert.equal(after.agentMode, 'accept-edits');
    assert.equal(after.toolPermission, 'always-proceed');
    assert.equal(after.allowNonWorkspaceAccess, true);
    assert.deepEqual(after.permissions.allow, ['command(git status)', 'command(agy --help)']);
  });

  it('merges Kiro YAML preserving fs_read, respecting deny rules, allowing quoted globs, refusing flow arrays', () => {
    const existing = [
      '# keep header',
      'rules:',
      '  - capability: fs_read',
      '    match:',
      '      - "*.pdf"',
      '    effect: allow',
      '  - capability: shell',
      '    match:',
      '      - "git status *"',
      '    effect: allow',
      '  - capability: shell',
      '    match:',
      '      - "pdftotext *"',
      '    effect: deny',
      '',
    ].join('\n');

    const m = mergeKiroYaml(existing, ['git status *', 'git diff *', 'pdftotext *']);
    assert.equal(m.ok, true);
    assert.ok(m.content.includes('- "*.pdf"'));
    assert.ok(m.content.includes('- "git diff *"'));
    assert.equal(m.content.match(/"git status \*"/g).length, 1);
    // Denied command must NOT be added to allow block
    assert.equal(m.content.match(/"pdftotext \*"/g).length, 1);

    const flow = 'rules:\n  - capability: shell\n    match: ["git status *"]\n    effect: allow\n';
    const mf = mergeKiroYaml(flow, ['git diff *']);
    assert.equal(mf.ok, false);

    // Creates file when .kiro exists without permissions.yaml
    fs.mkdirSync(path.join(home, '.kiro'), { recursive: true });
    const r = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(r.results.find((x) => x.id === 'kiro').status, 'updated');
    const created = fs.readFileSync(path.join(home, '.kiro', 'settings', 'permissions.yaml'), 'utf8');
    assert.ok(created.includes('capability: shell'));
    assert.ok(created.includes('"git fetch *"'));
  });

  it('merges OpenCode permission safely and skips opencode.jsonc and empty policy', () => {
    const ocDir = path.join(home, '.config', 'opencode');
    const ocFile = path.join(ocDir, 'opencode.json');
    write(ocFile, JSON.stringify({ model: 'magpie/opus', providers: { magpie: { settings: {} } }, permission: { bash: { 'ls *': 'allow' } } }, null, 2));

    // Empty default policy leaves file untouched
    const rEmpty = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'linux' });
    assert.equal(rEmpty.results.find((x) => x.id === 'opencode').status, 'unchanged');

    const policy = normalizePolicy({ opencode: { permission: { read: 'allow', bash: { 'git status *': 'allow' } } } });
    const r = applyPermissionsPolicy({ policy, home, env: {}, platform: 'linux' });
    assert.equal(r.results.find((x) => x.id === 'opencode').status, 'updated');
    const after = JSON.parse(fs.readFileSync(ocFile, 'utf8'));
    assert.equal(after.model, 'magpie/opus');
    assert.equal(after.permission.read, 'allow');
    assert.deepEqual(after.permission.bash, { 'ls *': 'allow', 'git status *': 'allow' });

    // jsonc-only computer is skipped without error
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-perm-oc-'));
    try {
      write(path.join(home2, '.config', 'opencode', 'opencode.jsonc'), '// comment\n{}\n');
      const rJsonc = applyPermissionsPolicy({ policy, home: home2, env: {}, platform: 'linux' });
      assert.equal(rJsonc.results.find((x) => x.id === 'opencode').status, 'skipped');
    } finally {
      fs.rmSync(home2, { recursive: true, force: true });
    }
  });
});

describe('fleet permissions sync end-to-end (server + agent)', () => {
  let srvDir, agentHome;

  beforeEach(() => {
    srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-fleet-perm-srv-'));
    agentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-fleet-perm-ag-'));
    write(path.join(agentHome, '.claude', 'settings.json'), JSON.stringify({ env: { K: 'v' } }, null, 2));
    write(path.join(agentHome, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  });

  afterEach(() => {
    try { fs.rmSync(srvDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(agentHome, { recursive: true, force: true }); } catch {}
  });

  function wire(serverFleet, agentFleet, machine, ws) {
    const sent = [];
    ws.send = (raw) => {
      const msg = JSON.parse(raw);
      sent.push(msg);
      if (msg.t === 'fleet-sync-permissions') {
        setImmediate(() => {
          const r = agentFleet.syncPermissions(msg.policy, { dryRun: msg.dryRun === true, targets: msg.targets });
          serverFleet.fromAgent(machine, { t: 'fleet-sync-permissions-result', rid: msg.rid, ...r }, ws);
        });
      } else if (msg.t === 'fleet-sync-hooks') {
        setImmediate(() => serverFleet.fromAgent(machine, { t: 'fleet-sync-hooks-result', rid: msg.rid, ok: true, hooks: [] }, ws));
      }
    };
    return sent;
  }

  it('keeps autoSync off by default, supports dryRun/custom policy without polluting baseline, and auto-syncs when opted in', async () => {
    const ws = { readyState: 1, send: () => {} };
    const machine = { name: 'pc-lab', online: true, sockets: new Set([ws]) };
    const machines = new Map([['pc-lab', machine]]);
    const srv = createServerFleet({ dataDir: srvDir, machines, control: true, tickMs: 600e3 });
    const ag = createAgentFleet({ root: agentHome, home: agentHome, cfg: { control: true }, env: {}, platform: 'win32' });
    const sent = wire(srv, ag, machine, ws);

    try {
      srv.fromAgent(machine, {
        t: 'fleet-version', mode: 'files', commit: 'b'.repeat(40), auto: true, control: true, hooks: [],
      }, ws);

      // Default autoSync is false -> autoSyncMachine must NOT push permissions
      const a0 = await srv.autoSyncMachine('pc-lab', { by: 'pull' });
      assert.equal(a0.ok, true);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-permissions').length, 0);

      // dryRun previews without modifying files or state.permissions
      const dry = await srv.syncPermissions('pc-lab', { dryRun: true });
      assert.equal(dry.ok, true);
      assert.equal(dry.dryRun, true);
      assert.equal(dry.results.find((r) => r.id === 'claude').status, 'would-change');
      assert.equal(srv.view().machines.find((m) => m.name === 'pc-lab').permissions, null);
      assert.equal(JSON.parse(fs.readFileSync(path.join(agentHome, '.claude', 'settings.json'), 'utf8')).permissions, undefined);

      // Temporary custom policy sync does not overwrite permissionsHash baseline
      const custom = normalizePolicy({ codex: { approvalPolicy: 'never', approvalsReviewer: 'auto_review', sandboxWin: 'elevated' } });
      const rc = await srv.syncPermissions('pc-lab', { policy: custom });
      assert.equal(rc.ok, true);
      assert.ok(fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8').includes('approval_policy = "never"'));

      // Enable autoSync via HTTP settings route (with settings.auto = false to verify independence)
      const handlePost = async (urlPath, body, { controlFresh = true } = {}) => {
        let resBody = null;
        await srv.handle(
          { method: 'POST' },
          { end() {} },
          new URL('http://127.0.0.1' + urlPath),
          '127.0.0.1',
          (_res, _st, payload) => { resBody = payload; },
          async () => JSON.stringify(body),
          () => controlFresh
        );
        return resBody;
      };

      const denied = await handlePost('/api/fleet/sync-permissions', { machine: '*' }, { controlFresh: false });
      assert.equal(denied.ok, false);
      assert.equal(denied.need, 'totp');

      const saved = await handlePost('/api/fleet/settings', {
        auto: false,
        permissions: { ...DEFAULT_POLICY, autoSync: true },
      });
      assert.equal(saved.ok, true);
      assert.equal(saved.permissionsPolicy.autoSync, true);

      // Saving autoSync: true triggers maybeAuto('pc-lab'), bringing pc-lab back to baseline (on-request)
      for (let i = 0; i < 40; i++) {
        const codexText = fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8');
        if (codexText.includes('approval_policy = "on-request"') && srv.view().machines.find((m) => m.name === 'pc-lab').permissions?.ok) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8').includes('approval_policy = "on-request"'));
      assert.ok(srv.view().machines.find((m) => m.name === 'pc-lab').permissions.ok);

      // Wait briefly for in-flight syncing lock to release, then verify idempotency
      let a2;
      for (let i = 0; i < 20; i++) {
        a2 = await srv.autoSyncMachine('pc-lab', { by: 'pull' });
        if (!a2.skipped) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const countBefore = sent.filter((m) => m.t === 'fleet-sync-permissions').length;
      assert.equal(a2.ok, true);
      assert.equal(a2.changed, false);
      assert.equal(sent.filter((m) => m.t === 'fleet-sync-permissions').length, countBefore);
    } finally {
      srv.close();
    }
  });
});
