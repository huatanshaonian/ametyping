'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { modeFromScreen } = require('./permission-mode');
const agyRecords = require('./agy-records');
const commands = require('../remote/agent/commands');

test('permission-mode detects Antigravity status lines without false positives in body text', () => {
  assert.equal(modeFromScreen('› Type your message\nmode: accept-edits · shift+tab to cycle'), 'acceptEdits');
  assert.equal(modeFromScreen('› Type your message\nplan mode · shift+tab'), 'plan');
  assert.equal(modeFromScreen('› Type your message\nauto (shift+tab) · ? for shortcuts'), 'auto');
  assert.equal(modeFromScreen('› Type your message\nmanual (shift+tab)'), 'manual');
  assert.equal(modeFromScreen('we talked about plan mode earlier\n' + 'line\n'.repeat(10) + '› ready\n? for shortcuts'), null);
});

test('agy-records computes model-aware context windows', () => {
  assert.equal(agyRecords.contextWindowOf('gemini-4-neon-high'), 1000000);
  assert.equal(agyRecords.contextWindowOf('claude-opus-5-5-high'), 200000);
  assert.equal(agyRecords.contextWindowOf('claude-opus-5-5-1m'), 1000000);
  assert.equal(agyRecords.contextWindowOf('claude-opus-5-5-high', 500000), 500000);
  const recs = agyRecords.recordsOf({
    type: 'PLANNER_RESPONSE',
    model: 'claude-sonnet-5-5-high',
    token_usage: { input_tokens: 40000, output_tokens: 10000 },
  });
  const ctx = recs.find((r) => r.role === 'ctx');
  assert.ok(ctx);
  assert.equal(ctx.text, '50000/200000');
});

test('term-parse supports Codex and Antigravity › cursors and terse key hints', async () => {
  const tp = await import(pathToFileURL(path.resolve(__dirname, '../remote/public/js/apps/term-parse.js')).href);
  const codexMenu = [
    '─'.repeat(50),
    'Select Model',
    '',
    '  › 1. gpt-6-codex (default)',
    '    2. gpt-6-mini',
    '',
    '  ↑/↓ select · enter confirm · esc back',
  ].join('\n');
  const p = tp.parseScreen(codexMenu);
  assert.equal(p.kind, 'dialog');
  const cur = tp.cursorOf(p);
  assert.ok(cur);
  assert.equal(cur.row.num, '1');
  assert.match(cur.row.label, /gpt-6-codex/);
  assert.ok(p.hints.some((h) => h.keys.some((k) => k.key === 'enter')));
  assert.ok(p.hints.some((h) => h.keys.some((k) => k.key === 'esc')));

  const agyIdle = [
    '─'.repeat(50),
    '› hello draft',
    '─'.repeat(50),
    '  accept-edits · shift+tab to cycle',
  ].join('\n');
  const pi = tp.parseScreen(agyIdle);
  assert.equal(pi.kind, 'idle');
  assert.equal(pi.input, 'hello draft');
});

test('commands.js scans project-level commands and skills across all harnesses', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cmds-proj-'));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  try {
    fs.mkdirSync(path.join(proj, '.claude', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'commands', 'deploy.md'), '---\ndescription: Deploy app\n---\n');
    fs.mkdirSync(path.join(proj, '.agents', 'skills', 'proj-skill'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.agents', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Shared skill\n---\n');
    fs.mkdirSync(path.join(proj, '.opencode', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.opencode', 'commands', 'lint.md'), '# Run linter\n');

    assert.ok(commands.scan(home, [proj]).some((c) => c.name === 'deploy'));
    assert.ok(commands.scanCodex(home, [proj]).some((c) => c.name === 'proj-skill'));
    assert.ok(commands.scanAgy(home, [proj]).some((c) => c.name === 'proj-skill'));
    assert.ok(commands.scanOpenCode(home, [proj]).some((c) => c.name === 'lint'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
