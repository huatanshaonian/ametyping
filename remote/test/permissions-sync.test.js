'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  DEFAULT_POLICY,
  normalizePolicy,
  compileEffectivePolicy,
  extractPortableCodexExtraPolicy,
  readLocalCodexExtraPolicy,
  inspectLocalPermissions,
  buildTemplateFromLocal,
  cleanGenericTemplate,
  cleanTrustedDirs,
  toClaudePathPattern,
  effectivePolicyHash,
  policyHash,
  applyPermissionsPolicy,
  mergeCodexToml,
  mergeCodexTomlSections,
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

    // Legacy policy without `unified` keeps per-harness mode instead of flipping unified on
    const legacy = normalizePolicy({ codex: { approvalPolicy: 'never', approvalsReviewer: 'user' } });
    assert.equal(legacy.unified.enabled, false);
    assert.equal(compileEffectivePolicy(legacy).codex.approvalPolicy, 'never');
  });

  it('compiles unified intent layer across all 5 harnesses consistently', () => {
    const pAuto = normalizePolicy({
      unified: {
        enabled: true,
        mode: 'auto',
        allowReadOutsideWorkspace: true,
        shellAllow: ['git status *', 'pytest *'],
        webSearch: true,
        syncOpenCode: true,
        reviewGuidelines: ['$defaults', 'Shared guideline'],
      },
      codex: { sandboxWin: 'elevated', sandboxLinux: '', autoReviewExtraPolicy: '' },
    });
    const eff = compileEffectivePolicy(pAuto);
    assert.equal(eff.claude.blockReadsOutsideWorkingDirectories, false);
    assert.ok(eff.claude.allow.includes('Bash(pytest *)'));
    assert.ok(eff.claude.allow.includes('WebSearch'));
    assert.equal(eff.codex.approvalPolicy, 'on-request');
    assert.equal(eff.codex.approvalsReviewer, 'auto_review');
    assert.ok(eff.codex.autoReviewExtraPolicy.includes('Shared guideline'));
    assert.equal(eff.agy.agentMode, 'accept-edits');
    assert.equal(eff.agy.toolPermission, 'always-proceed');
    assert.equal(eff.agy.allowNonWorkspaceAccess, true);
    assert.equal(eff.agy.allow.length, 0); // not duplicated under always-proceed
    assert.ok(eff.kiro.shellAllow.includes('pytest *'));
    assert.equal(eff.opencode.permission.edit, 'allow');
    assert.equal(eff.opencode.permission.external_directory, 'allow');
    assert.equal(eff.opencode.permission.bash['pytest *'], 'allow');

    // Removing a command from unified.shellAllow removes it from compiled Claude and Kiro rules (no stale default copies)
    const effPruned = compileEffectivePolicy({
      ...DEFAULT_POLICY,
      unified: { ...DEFAULT_POLICY.unified, shellAllow: ['git status *'] },
    });
    assert.equal(effPruned.claude.allow.includes('Bash(pdftotext *)'), false);
    assert.equal(effPruned.kiro.shellAllow.includes('pdftotext *'), false);

    // accept-edits mode turns reviewer to user / review-driven and adds agy command rules
    const effEdit = compileEffectivePolicy({ unified: { enabled: true, mode: 'accept-edits', allowReadOutsideWorkspace: false, shellAllow: ['git diff *'], webSearch: false, syncOpenCode: false } });
    assert.equal(effEdit.claude.blockReadsOutsideWorkingDirectories, true);
    assert.equal(effEdit.codex.approvalsReviewer, 'user');
    assert.equal(effEdit.agy.toolPermission, 'request-review');
    assert.equal(effEdit.agy.allowNonWorkspaceAccess, false);
    assert.deepEqual(effEdit.agy.allow, ['command(git diff *)']);
    assert.deepEqual(effEdit.opencode.permission, {});
  });

  it('merges Claude Code settings respecting autoModeEnvMode fill-if-empty vs merge', () => {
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
        environment: ['$defaults', 'Local custom workstation note'],
      },
    }, null, 2));

    const prevRaw = fs.readFileSync(claudeFile, 'utf8');
    const dry = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32', dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.results.find((r) => r.id === 'claude').status, 'would-change');
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), prevRaw);
    assert.equal(fs.existsSync(path.join(home, '.ametyping', 'config-backups', 'permissions')), false);

    // Default fill-if-empty keeps existing custom autoMode.environment untouched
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
    assert.ok(after.permissions.allow.includes('WebSearch'));
    assert.equal(after.permissions.allow.filter((x) => x === 'Bash(git status *)').length, 1);
    assert.equal(after.permissions.blockReadsOutsideWorkingDirectories, false);
    assert.deepEqual(after.autoMode.environment, ['$defaults', 'Local custom workstation note']);

    // Second run is strictly idempotent
    const run2 = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(run2.results.find((r) => r.id === 'claude').status, 'unchanged');

    // merge mode appends shared guidelines while keeping $defaults first
    const mergePol = normalizePolicy({ ...DEFAULT_POLICY, claude: { ...DEFAULT_POLICY.claude, autoModeEnvMode: 'merge' } });
    const runMerge = applyPermissionsPolicy({ policy: mergePol, home, env: {}, platform: 'win32' });
    assert.equal(runMerge.results.find((r) => r.id === 'claude').status, 'updated');
    const afterMerge = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    assert.equal(afterMerge.autoMode.environment[0], '$defaults');
    assert.ok(afterMerge.autoMode.environment.includes('Local custom workstation note'));
    assert.ok(afterMerge.autoMode.environment.some((x) => x.includes('Single-user personal workstation')));

    // Invalid JSON is refused without clobbering
    write(claudeFile, '{ broken json');
    const bad = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(bad.ok, false);
    assert.equal(bad.results.find((r) => r.id === 'claude').status, 'error');
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), '{ broken json');
  });

  it('merges Codex [windows].sandbox and [auto_review].extra_policy properly without touching unrelated tables', () => {
    const initial = [
      '# top comment',
      'model = "gpt-5"',
      'approval_policy = "untrusted" # keep comment',
      '',
      '[windows]',
      'sandbox = "elevated"',
      '',
      '[projects."D:/repo"]',
      'trust_level = "trusted"',
      'approval_policy = "never"',
      '',
      '[mcp_servers.ame-mesh]',
      'default_tools_approval_mode = "approve"',
      '',
    ].join('\r\n');

    const mTop = mergeCodexToml(initial, [['approval_policy', 'on-request'], ['approvals_reviewer', 'auto_review']]);
    assert.ok(mTop.content.includes('\r\n'));
    assert.ok(mTop.content.includes('approval_policy = "on-request" # keep comment'));
    assert.ok(mTop.content.includes('approvals_reviewer = "auto_review"'));
    assert.ok(mTop.content.includes('[projects."D:/repo"]\r\ntrust_level = "trusted"\r\napproval_policy = "never"'));

    // Section-aware update places sandbox inside [windows] and extra_policy inside [auto_review]
    const mSec = mergeCodexTomlSections(initial, {
      top: [['approval_policy', 'on-request'], ['approvals_reviewer', 'auto_review']],
      sections: {
        windows: { entries: [['sandbox', 'elevated']] },
        auto_review: { entries: [['extra_policy', 'line1\n"line2"']], onlyIfMissing: ['extra_policy'] },
      },
    });
    assert.equal(/^sandbox\s*=/m.test(mSec.content.split('[windows]')[0]), false);
    assert.ok(mSec.content.includes('[windows]\r\nsandbox = "elevated"'));
    assert.ok(mSec.content.includes('[auto_review]\r\nextra_policy = "line1\\n\\"line2\\""'));

    // On a Windows config already having sandbox_mode="danger-full-access", [windows].sandbox="elevated" and extra_policy, fill-if-empty is unchanged
    const codexFile = path.join(home, '.codex', 'config.toml');
    write(codexFile, [
      'approval_policy = "on-request"',
      'approvals_reviewer = "auto_review"',
      'sandbox_mode = "danger-full-access"',
      '',
      '[windows]',
      'sandbox = "elevated"',
      '',
      '[auto_review]',
      'extra_policy = "local full policy"',
      '',
    ].join('\n'));
    const rWinSame = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    assert.equal(rWinSame.results.find((r) => r.id === 'codex').status, 'unchanged');

    // replace mode explicitly overwrites extra_policy
    const polReplace = normalizePolicy({
      ...DEFAULT_POLICY,
      codex: { ...DEFAULT_POLICY.codex, autoReviewMode: 'replace', autoReviewExtraPolicy: 'shared replacement' },
    });
    const rReplace = applyPermissionsPolicy({ policy: polReplace, home, env: {}, platform: 'win32' });
    assert.equal(rReplace.results.find((r) => r.id === 'codex').status, 'updated');
    assert.ok(fs.readFileSync(codexFile, 'utf8').includes('extra_policy = "shared replacement"'));

    // Linux writes top-level sandbox_mode="danger-full-access" (default) without creating [windows]
    const linuxFile = path.join(home, '.codex', 'config.toml');
    write(linuxFile, 'model = "gpt-5"\n');
    const rLinux = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'linux' });
    assert.equal(rLinux.results.find((r) => r.id === 'codex').status, 'updated');
    const linuxText = fs.readFileSync(linuxFile, 'utf8');
    assert.equal(linuxText.includes('[windows]'), false);
    assert.ok(linuxText.includes('sandbox_mode = "danger-full-access"'));
    assert.ok(linuxText.includes('[auto_review]'));
    assert.equal(applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'linux' }).results.find((r) => r.id === 'codex').status, 'unchanged');
  });

  it('extracts portable Codex extra_policy stripping local environment sections', () => {
    const sample = [
      '# Exported rules',
      '',
      '## Codex integration and precedence',
      'General precedence rule.',
      '',
      '## Environment and task scope',
      'Trusted: D:/secret-local and C:/Users/Alice/Desktop.',
      '',
      '## Network and credential handling',
      'Proxy at 127.0.0.1:10808.',
      '',
      '## Custom environment entries from effective Claude configuration',
      'Local paths: G:/anaconda/python.exe',
      '',
      '## Source allow exceptions',
      'Routine git diff allowed.',
    ].join('\n');

    const cleaned = extractPortableCodexExtraPolicy(sample);
    assert.equal(cleaned.removedSections.length, 3);
    assert.equal(cleaned.remainingLocalHints, 0);
    assert.ok(cleaned.text.includes('## Codex integration and precedence'));
    assert.ok(cleaned.text.includes('## Source allow exceptions'));
    assert.equal(cleaned.text.includes('D:/secret-local'), false);
    assert.equal(cleaned.text.includes('127.0.0.1:10808'), false);

    write(path.join(home, '.codex', 'config.toml'), `[auto_review]\nextra_policy = ${JSON.stringify(sample)}\n`);
    const exp = readLocalCodexExtraPolicy({ home, env: {} });
    assert.equal(exp.ok, true);
    assert.equal(exp.removedSections.length, 3);
    assert.equal(exp.remainingLocalHints, 0);
    assert.ok(exp.text.includes('Routine git diff allowed.'));

    // URLs like gopher:// or http://2852039166/ must NOT trigger Windows drive false positives
    const withUrls = '## Source allow exceptions\nReject `gopher://example` and `http://2852039166/`.\n';
    assert.equal(extractPortableCodexExtraPolicy(withUrls).remainingLocalHints, 0);
    const withRealPath = '## Source allow exceptions\nAvoid touching D:/private/file.\n';
    assert.equal(extractPortableCodexExtraPolicy(withRealPath).remainingLocalHints, 1);
  });

  it('inspectLocalPermissions returns sanitized plaintext without env/keys/providers', () => {
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'SUPER_SECRET_CLAUDE' },
      permissions: { allow: ['Read(//d/lab/**)'], deny: ['Bash(rm -rf /)'] },
      autoMode: { environment: ['$defaults', 'Local lab note'] },
    }, null, 2));
    write(path.join(home, '.codex', 'config.toml'), [
      'approval_policy = "on-request"',
      'approvals_reviewer = "auto_review"',
      '[windows]',
      'sandbox = "elevated"',
      '[auto_review]',
      `extra_policy = ${JSON.stringify('## General\nKeep safe\n')}`,
      '[mcp_servers.ame-mesh]',
      'default_tools_approval_mode = "approve"',
      '[mcp_servers.ame-mesh.env]',
      'SECRET_KEY = "SUPER_SECRET_CODEX"',
      '',
    ].join('\n'));
    write(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
      providers: { magpie: { settings: { apiKey: 'SUPER_SECRET_OC' } } },
      permission: { read: 'allow' },
    }, null, 2));

    const snap = inspectLocalPermissions({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32' });
    const dump = JSON.stringify(snap);
    assert.equal(dump.includes('SUPER_SECRET_CLAUDE'), false);
    assert.equal(dump.includes('SUPER_SECRET_CODEX'), false);
    assert.equal(dump.includes('SUPER_SECRET_OC'), false);
    const cl = snap.items.find((x) => x.id === 'claude');
    assert.ok(cl.text.includes('Read(//d/lab/**)'));
    assert.ok(cl.text.includes('Local lab note'));
    const cx = snap.items.find((x) => x.id === 'codex');
    assert.ok(cx.text.includes('approval_policy = "on-request"'));
    assert.ok(cx.text.includes('sandbox = "elevated"'));
    assert.ok(cx.text.includes('extra_policy:'));
    assert.ok(cx.text.includes('ame-mesh=approve'));
    const oc = snap.items.find((x) => x.id === 'opencode');
    assert.ok(oc.text.includes('"read": "allow"'));
    assert.equal(snap.items.find((x) => x.id === 'kiro').status, 'skipped');
  });

  it('buildTemplateFromLocal extracts portable unified draft, strips local paths/secrets, and keeps autoSync off', () => {
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'NEVER_EXPORT_ME' },
      permissions: {
        blockReadsOutsideWorkingDirectories: false,
        allow: ['Read(//d/local/**)', 'Bash(git status *)', 'Bash(cat C:/Users/Alice/secret)', 'Bash(pytest *)', 'WebSearch'],
        additionalDirectories: ['D:/local'],
      },
      autoMode: {
        environment: ['$defaults', 'Portable guideline for coding', 'Local proxy at 127.0.0.1:10808'],
      },
    }, null, 2));
    write(path.join(home, '.codex', 'config.toml'), [
      'approval_policy = "on-request"',
      'approvals_reviewer = "auto_review"',
      '[windows]',
      'sandbox = "elevated"',
      '[projects."D:/repo"]',
      'trust_level = "trusted"',
      '[auto_review]',
      `extra_policy = ${JSON.stringify('## General\nKeep safe\n\n## Environment and task scope\nD:/repo\n')}`,
      '',
    ].join('\n'));
    write(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({
      agentMode: 'accept-edits',
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: true,
      trustedWorkspaces: ['C:\\Users\\Alice'],
      permissions: { allow: ['command(git status *)', 'command(Set-Location D:\\repo)', 'command(agy --help)'] },
    }, null, 2));
    write(path.join(home, '.kiro', 'settings', 'permissions.yaml'), [
      'rules:',
      '  - capability: fs_read',
      '    match:',
      '      - "D:/repo/**"',
      '    effect: allow',
      '  - capability: shell',
      '    match:',
      '      - "git diff *"',
      '      - "type C:/Users/Alice/a.txt"',
      '    effect: allow',
      '',
    ].join('\n'));
    write(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
      providers: { magpie: { settings: { apiKey: 'OC_SECRET' } } },
      permission: { read: 'allow', bash: { 'git status *': 'allow', 'cat D:/secret': 'allow' } },
    }, null, 2));

    const r = buildTemplateFromLocal({ home, env: {}, platform: 'win32' });
    assert.equal(r.ok, true);
    const dump = JSON.stringify(r);
    assert.equal(dump.includes('NEVER_EXPORT_ME'), false);
    assert.equal(dump.includes('OC_SECRET'), false);
    assert.equal(r.policy.autoSync, false);
    assert.equal(r.policy.unified.mode, 'auto');
    assert.equal(r.policy.unified.allowReadOutsideWorkspace, true);
    assert.equal(r.policy.unified.webSearch, true);
    assert.equal(r.policy.unified.syncOpenCode, true);
    assert.ok(r.policy.unified.shellAllow.includes('git status *'));
    assert.ok(r.policy.unified.shellAllow.includes('pytest *'));
    assert.ok(r.policy.unified.shellAllow.includes('git diff *'));
    assert.equal(r.policy.unified.shellAllow.some((x) => /Alice|C:/.test(x)), false);
    assert.deepEqual(r.policy.unified.reviewGuidelines, ['$defaults', 'Portable guideline for coding']);
    assert.equal(r.policy.codex.sandboxWin, 'elevated');
    assert.ok(r.policy.codex.autoReviewExtraPolicy.includes('Keep safe'));
    assert.equal(r.policy.codex.autoReviewExtraPolicy.includes('D:/repo'), false);
    assert.deepEqual(r.policy.agy.allow, ['command(agy --help)']);
    assert.deepEqual(r.policy.opencode.permission, { read: 'allow', bash: { 'git status *': 'allow' } });
    assert.ok(r.dropped.length >= 4);
  });

  it('manages per-machine notes idempotently without touching handwritten entries and cleans generic template specifics', () => {
    const claudeFile = path.join(home, '.claude', 'settings.json');
    const codexFile = path.join(home, '.codex', 'config.toml');
    write(claudeFile, JSON.stringify({
      autoMode: { environment: ['$defaults', 'Handwritten workstation rule'] },
    }, null, 2));
    write(codexFile, [
      'approval_policy = "on-request"',
      'approvals_reviewer = "auto_review"',
      'sandbox_mode = "danger-full-access"',
      '[windows]',
      'sandbox = "elevated"',
      '[auto_review]',
      `extra_policy = ${JSON.stringify('Full original body')}`,
      '',
    ].join('\n'));

    // Add machine notes
    const r1 = applyPermissionsPolicy({
      policy: DEFAULT_POLICY, home, env: {}, platform: 'win32',
      machineNotes: ['Data lives on /data', 'Avoid scanning cold storage'],
    });
    assert.equal(r1.ok, true);
    const cl1 = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    assert.deepEqual(cl1.autoMode.environment, [
      '$defaults',
      'Handwritten workstation rule',
      '[machine] Data lives on /data',
      '[machine] Avoid scanning cold storage',
    ]);
    const cx1 = fs.readFileSync(codexFile, 'utf8');
    assert.ok(cx1.includes('Full original body'));
    assert.ok(cx1.includes('windose-machine-notes:start'));
    assert.ok(cx1.includes('- Data lives on /data'));

    // Idempotent second run
    const r2 = applyPermissionsPolicy({
      policy: DEFAULT_POLICY, home, env: {}, platform: 'win32',
      machineNotes: ['Data lives on /data', 'Avoid scanning cold storage'],
    });
    assert.equal(r2.results.find((x) => x.id === 'claude').status, 'unchanged');
    assert.equal(r2.results.find((x) => x.id === 'codex').status, 'unchanged');

    // Update notes -> replaces old managed items, preserves handwritten body
    applyPermissionsPolicy({
      policy: DEFAULT_POLICY, home, env: {}, platform: 'win32',
      machineNotes: ['Updated note only'],
    });
    const cl3 = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    assert.deepEqual(cl3.autoMode.environment, [
      '$defaults',
      'Handwritten workstation rule',
      '[machine] Updated note only',
    ]);
    const cx3 = fs.readFileSync(codexFile, 'utf8');
    assert.ok(cx3.includes('Full original body'));
    assert.ok(cx3.includes('- Updated note only'));
    assert.equal(cx3.includes('Data lives on /data'), false);

    // Clear notes -> removes managed items cleanly
    applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'win32', machineNotes: [] });
    const cl4 = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    assert.deepEqual(cl4.autoMode.environment, ['$defaults', 'Handwritten workstation rule']);
    const cx4 = fs.readFileSync(codexFile, 'utf8');
    assert.ok(cx4.includes('Full original body'));
    assert.equal(cx4.includes('windose-machine-notes:start'), false);

    // effectivePolicyHash equals policyHash when empty, differs when notes exist
    assert.equal(effectivePolicyHash(DEFAULT_POLICY, []), policyHash(DEFAULT_POLICY));
    assert.notEqual(effectivePolicyHash(DEFAULT_POLICY, ['Note A']), policyHash(DEFAULT_POLICY));

    // cleanGenericTemplate strips primary workstation specifics
    const dirty = normalizePolicy({
      unified: {
        reviewGuidelines: [
          '$defaults',
          'Primary use: a single-user personal Windows 11 workstation. Claude Code runs in Git Bash and PowerShell.',
          'Secrets stay local. G: is a cloud-synced drive that downloads files on access, so whole-drive recursive scans of G: should be avoided.',
        ],
      },
      codex: {
        autoReviewExtraPolicy: 'Rule header. The user currently wants whether to commit and what to include discussed for each task. Keep safe.',
      },
    });
    const cleaned = cleanGenericTemplate(dirty);
    assert.equal(cleaned.changed, true);
    const joined = cleaned.policy.unified.reviewGuidelines.join('\n');
    assert.equal(joined.includes('Windows 11'), false);
    assert.equal(joined.includes('Git Bash'), false);
    assert.equal(joined.includes('G: is a cloud-synced'), false);
    assert.equal(cleaned.policy.codex.autoReviewExtraPolicy.includes('currently wants whether to commit'), false);
    assert.ok(cleaned.policy.codex.autoReviewExtraPolicy.includes('Keep safe.'));
  });

  it('compiles per-machine trustedDirs into Claude Read/Edit/Write, Codex trust_level, and agy trustedWorkspaces while skipping Kiro', () => {
    const claudeFile = path.join(home, '.claude', 'settings.json');
    const codexFile = path.join(home, '.codex', 'config.toml');
    const agyFile = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    const kiroFile = path.join(home, '.kiro', 'settings', 'permissions.yaml');
    write(claudeFile, JSON.stringify({ permissions: { allow: [], additionalDirectories: [] } }, null, 2));
    write(codexFile, [
      'approval_policy = "on-request"',
      'approvals_reviewer = "auto_review"',
      'sandbox_mode = "danger-full-access"',
      '[windows]',
      'sandbox = "elevated"',
      "[projects.'d:\\existing']",
      'trust_level = "untrusted"',
      '',
    ].join('\n'));
    write(agyFile, JSON.stringify({
      agentMode: 'accept-edits',
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: true,
      trustedWorkspaces: ['D:\\existing\\'],
    }, null, 2));
    const kiroInitial = 'rules:\n  - capability: shell\n    match:\n      - "git status *"\n    effect: allow\n';
    write(kiroFile, kiroInitial);

    assert.deepEqual(cleanTrustedDirs(['D:', 'D:/existing/', 'relative/path', '~/proj']), ['D:/', 'D:/existing', '~/proj']);
    assert.equal(toClaudePathPattern('D:/', 'win32'), '//d/**');
    assert.equal(toClaudePathPattern('/mnt/data', 'linux'), '//mnt/data/**');

    const r1 = applyPermissionsPolicy({
      policy: DEFAULT_POLICY, home, env: {}, platform: 'win32',
      trustedDirs: ['D:/', 'D:/existing', 'D:/feko'],
    });
    assert.equal(r1.ok, true);

    const cl = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    assert.ok(cl.permissions.allow.includes('Read(//d/**)'));
    assert.ok(cl.permissions.allow.includes('Edit(//d/**)'));
    assert.ok(cl.permissions.allow.includes('Write(//d/**)'));
    assert.ok(cl.permissions.allow.includes('Read(//d/feko/**)'));
    assert.ok(cl.permissions.additionalDirectories.includes('D:/'));
    assert.ok(cl.permissions.additionalDirectories.includes('D:/feko'));
    assert.ok(cl.autoMode.environment.some((x) => x.startsWith('[machine] ') && x.includes('D:/feko')));

    const cx = fs.readFileSync(codexFile, 'utf8');
    assert.ok(cx.includes("[projects.'d:\\existing']\ntrust_level = \"trusted\""));
    assert.ok(cx.includes("[projects.'D:\\']\ntrust_level = \"trusted\""));
    assert.ok(cx.includes("[projects.'D:\\feko']\ntrust_level = \"trusted\""));
    assert.ok(cx.includes('Trusted local workspace directories on this machine: D:/, D:/existing, D:/feko'));

    const ag = JSON.parse(fs.readFileSync(agyFile, 'utf8'));
    assert.equal(ag.trustedWorkspaces.filter((x) => /existing/i.test(x)).length, 1);
    assert.ok(ag.trustedWorkspaces.includes('D:\\'));
    assert.ok(ag.trustedWorkspaces.includes('D:\\feko'));

    // Kiro must not receive any trustedDirs / fs_read / fs_write entries (user no longer uses Kiro harness)
    const kiroAfter = fs.readFileSync(kiroFile, 'utf8');
    assert.equal(kiroAfter.includes('fs_read'), false);
    assert.equal(kiroAfter.includes('fs_write'), false);
    assert.equal(kiroAfter.includes('feko'), false);
    assert.equal(kiroAfter.includes('//d/'), false);

    // Strictly idempotent on second run
    const r2 = applyPermissionsPolicy({
      policy: DEFAULT_POLICY, home, env: {}, platform: 'win32',
      trustedDirs: ['D:/', 'D:/existing', 'D:/feko'],
    });
    assert.equal(r2.results.find((x) => x.id === 'claude').status, 'unchanged');
    assert.equal(r2.results.find((x) => x.id === 'codex').status, 'unchanged');
    assert.equal(r2.results.find((x) => x.id === 'agy').status, 'unchanged');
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
      unified: { enabled: false },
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
    assert.equal(m.content.match(/"pdftotext \*"/g).length, 1);

    const flow = 'rules:\n  - capability: shell\n    match: ["git status *"]\n    effect: allow\n';
    const mf = mergeKiroYaml(flow, ['git diff *']);
    assert.equal(mf.ok, false);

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

    // Default syncOpenCode=false leaves file untouched
    const rEmpty = applyPermissionsPolicy({ policy: DEFAULT_POLICY, home, env: {}, platform: 'linux' });
    assert.equal(rEmpty.results.find((x) => x.id === 'opencode').status, 'unchanged');

    const policy = normalizePolicy({ unified: { enabled: false }, opencode: { permission: { read: 'allow', bash: { 'git status *': 'allow' } } } });
    const r = applyPermissionsPolicy({ policy, home, env: {}, platform: 'linux' });
    assert.equal(r.results.find((x) => x.id === 'opencode').status, 'updated');
    const after = JSON.parse(fs.readFileSync(ocFile, 'utf8'));
    assert.equal(after.model, 'magpie/opus');
    assert.equal(after.permission.read, 'allow');
    assert.deepEqual(after.permission.bash, { 'ls *': 'allow', 'git status *': 'allow' });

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
    write(path.join(agentHome, '.codex', 'config.toml'), [
      'model = "gpt-5"',
      '[auto_review]',
      `extra_policy = ${JSON.stringify('## Codex integration and precedence\nRule A\n\n## Environment and task scope\nD:/private\n\n## Source allow exceptions\nAllow X')}`,
      '',
    ].join('\n'));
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
          const r = agentFleet.syncPermissions(msg.policy, { dryRun: msg.dryRun === true, targets: msg.targets, machineNotes: msg.machineNotes, trustedDirs: msg.trustedDirs });
          serverFleet.fromAgent(machine, { t: 'fleet-sync-permissions-result', rid: msg.rid, ...r }, ws);
        });
      } else if (msg.t === 'fleet-export-review-policy') {
        setImmediate(() => {
          const r = agentFleet.exportReviewPolicy();
          serverFleet.fromAgent(machine, { t: 'fleet-export-review-policy-result', rid: msg.rid, ...r }, ws);
        });
      } else if (msg.t === 'fleet-inspect-permissions') {
        setImmediate(() => {
          const r = agentFleet.inspectPermissions(msg.policy, { machineNotes: msg.machineNotes, trustedDirs: msg.trustedDirs });
          serverFleet.fromAgent(machine, { t: 'fleet-inspect-permissions-result', rid: msg.rid, ...r }, ws);
        });
      } else if (msg.t === 'fleet-import-template') {
        setImmediate(() => {
          const r = agentFleet.importTemplate();
          serverFleet.fromAgent(machine, { t: 'fleet-import-template-result', rid: msg.rid, ...r }, ws);
        });
      } else if (msg.t === 'fleet-sync-hooks') {
        setImmediate(() => serverFleet.fromAgent(machine, { t: 'fleet-sync-hooks-result', rid: msg.rid, ok: true, hooks: [] }, ws));
      }
    };
    return sent;
  }

  it('keeps autoSync off by default, exports portable extra_policy, supports dryRun/custom policy, and auto-syncs when opted in', async () => {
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

      // Read-only GET inspect-permissions works without fresh TOTP and never mutates state.permissions
      let getBody = null;
      await srv.handle(
        { method: 'GET' },
        { end() {} },
        new URL('http://127.0.0.1/api/fleet/inspect-permissions?machine=pc-lab'),
        '127.0.0.1',
        (_res, _st, payload) => { getBody = payload; },
        async () => '',
        () => false
      );
      assert.equal(getBody.machine, 'pc-lab');
      assert.equal(getBody.items.length, 5);
      assert.equal(JSON.stringify(getBody).includes('"K"'), false);
      assert.equal(srv.view().machines.find((m) => m.name === 'pc-lab').permissions, null);

      // Read-only GET import-template works without fresh TOTP and never mutates saved central template
      const prevHash = srv.view().permissionsHash;
      let impBody = null;
      await srv.handle(
        { method: 'GET' },
        { end() {} },
        new URL('http://127.0.0.1/api/fleet/import-template?machine=pc-lab'),
        '127.0.0.1',
        (_res, _st, payload) => { impBody = payload; },
        async () => '',
        () => false
      );
      assert.equal(impBody.ok, true);
      assert.equal(impBody.machine, 'pc-lab');
      assert.equal(impBody.policy.autoSync, false);
      assert.ok(impBody.policy.codex.autoReviewExtraPolicy.includes('Allow X'));
      assert.equal(impBody.policy.codex.autoReviewExtraPolicy.includes('D:/private'), false);
      assert.equal(srv.view().permissionsHash, prevHash);

      // Export portable extra_policy (read-only, strips local path section)
      const exp = await handlePost('/api/fleet/export-review-policy', { machine: 'pc-lab' });
      assert.equal(exp.ok, true);
      assert.ok(exp.text.includes('Allow X'));
      assert.equal(exp.text.includes('D:/private'), false);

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

      // Temporary custom policy (unified disabled) sync does not overwrite permissionsHash baseline
      const custom = normalizePolicy({ unified: { enabled: false }, codex: { approvalPolicy: 'never', approvalsReviewer: 'auto_review', sandboxWin: 'elevated' } });
      const rc = await srv.syncPermissions('pc-lab', { policy: custom });
      assert.equal(rc.ok, true);
      assert.ok(fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8').includes('approval_policy = "never"'));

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
      const codexFinal = fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8');
      assert.ok(codexFinal.includes('approval_policy = "on-request"'));
      assert.ok(codexFinal.includes('[windows]\nsandbox = "elevated"'));
      assert.ok(codexFinal.includes('D:/private')); // fill-if-empty preserved existing extra_policy
      assert.ok(srv.view().machines.find((m) => m.name === 'pc-lab').permissions.ok);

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

      // Updating per-machine notes + trustedDirs triggers auto-sync for pc-lab only and writes managed block without losing body
      const mnRes = await handlePost('/api/fleet/machine-notes', { machine: 'pc-lab', notes: ['Data lives under /data'], trustedDirs: ['D:/', 'C:/Users/lab'] });
      assert.equal(mnRes.ok, true);
      assert.deepEqual(mnRes.notes, ['Data lives under /data']);
      assert.deepEqual(mnRes.trustedDirs, ['D:/', 'C:/Users/lab']);
      for (let i = 0; i < 40; i++) {
        const codexNow = fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8');
        if (codexNow.includes('Data lives under /data') && codexNow.includes("[projects.'D:\\']")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const codexWithNotes = fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8');
      assert.ok(codexWithNotes.includes('D:/private'));
      assert.ok(codexWithNotes.includes('Data lives under /data'));
      assert.ok(codexWithNotes.includes("[projects.'D:\\']"));
      assert.deepEqual(srv.view().machines.find((m) => m.name === 'pc-lab').permNotes, ['Data lives under /data']);
      assert.deepEqual(srv.view().machines.find((m) => m.name === 'pc-lab').trustedDirs, ['D:/', 'C:/Users/lab']);
    } finally {
      srv.close();
    }
  });
});
