'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { inspectTerminalScreen, createDraftGuard } = require('./terminal-input-guard');
const { createRemoteControl } = require('./remote-control');
const codexCli = require('./codex-cli');

const RULE = '─'.repeat(80);

describe('terminal-input-guard', () => {
  it('treats empty Claude Code and AGY input boxes (and placeholders) as ready to send', () => {
    const claudeIdle = [
      '● 第 8 页已经改对了。',
      '',
      RULE,
      '>',
      RULE,
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n');
    const r1 = inspectTerminalScreen(claudeIdle, 'claude');
    assert.equal(r1.blocked, false);
    assert.equal(r1.hasDraft, false);

    const claudePlaceholder = [
      RULE,
      '> Try "fix typecheck errors"',
      RULE,
      '  ⏵⏵ auto mode on',
    ].join('\n');
    assert.equal(inspectTerminalScreen(claudePlaceholder, 'claude').hasDraft, false);

    const agyIdle = [
      '全部零异常放行。',
      '',
      RULE,
      '>',
      RULE,
      '? for shortcuts                                      accept-edits · Gemini Carbon · high',
    ].join('\n');
    const r2 = inspectTerminalScreen(agyIdle, 'agy');
    assert.equal(r2.blocked, false);
    assert.equal(r2.hasDraft, false);
  });

  it('detects active working footer ("esc to interrupt") and interactive menus as blocked', () => {
    const claudeWorking = [
      '* Newspapering… (3m 59s · ↓ 1.6k tokens)',
      '',
      RULE,
      '>',
      RULE,
      '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
    ].join('\n');
    const rw = inspectTerminalScreen(claudeWorking, 'claude');
    assert.equal(rw.blocked, true);
    assert.equal(rw.reason, 'busy');

    const menuScreen = [
      'Select model:',
      '❯ 1. Opus 5.5',
      '  2. Sonnet 5.5',
      'Enter to select · Esc to cancel',
    ].join('\n');
    const rm = inspectTerminalScreen(menuScreen, 'claude');
    assert.equal(rm.blocked, true);
    assert.equal(rm.reason, 'menu');
  });

  it('Codex busy detection catches real spinner/esc-to-interrupt without false positives on prose words', async () => {
    const busyScreen = '• Working (4s • esc to interrupt)\n› Ask Codex to do anything';
    assert.equal(inspectTerminalScreen(busyScreen, 'codex').blocked, true);

    const proseIdleScreen = [
      'Updated the Working directory check and Running tests now Allow Approve properly.',
      '',
      '› Ask Codex to do anything',
      '  gpt-6.3-astra · 82% context left',
    ].join('\n');
    const r = inspectTerminalScreen(proseIdleScreen, 'codex');
    assert.equal(r.blocked, false);
    assert.equal(r.hasDraft, false);

    // Direct codexCli.send must NOT block on prose words "Working / Running / Allow / Approve"
    const log = [];
    const bridge = {
      screen: async () => proseIdleScreen,
      send: async (pid, t) => (log.push(['send', pid, t]), { ok: true }),
      type: async (pid, t) => (log.push(['type', pid, t]), { ok: true }),
      key: async (pid, k) => (log.push(['key', pid, k]), { ok: true }),
    };
    const res = await codexCli.send(bridge, 42, '你好', { checkBusy: true });
    assert.equal(res.ok, true);
    assert.deepEqual(log, [['send', 42, '你好']]);
  });

  it('extracts visible drafts across Claude/AGY/Codex and refuses unsafe pasted/overflow drafts', () => {
    const claudeDraft = [
      '● 完成了。',
      RULE,
      '> 帮我看一下这个参数',
      '  顺便核对一下单位',
      RULE,
      '  ⏵⏵ auto mode on',
    ].join('\n');
    const r = inspectTerminalScreen(claudeDraft, 'claude');
    assert.equal(r.blocked, false);
    assert.equal(r.hasDraft, true);
    assert.equal(r.safeToStash, true);
    assert.equal(r.draft, '帮我看一下这个参数\n顺便核对一下单位');

    const codexDraft = [
      'Done.',
      '› check the boundary conditions',
      '  gpt-6.3-astra · 90% context left',
    ].join('\n');
    const rc = inspectTerminalScreen(codexDraft, 'codex');
    assert.equal(rc.hasDraft, true);
    assert.equal(rc.safeToStash, true);
    assert.equal(rc.draft, 'check the boundary conditions');

    const pastedDraft = [
      RULE,
      '> 看一下这段日志 [Pasted text #1 +24 lines]',
      RULE,
      '  ⏵⏵ auto mode on',
    ].join('\n');
    const rp = inspectTerminalScreen(pastedDraft, 'claude');
    assert.equal(rp.hasDraft, true);
    assert.equal(rp.safeToStash, false);
    assert.equal(rp.unsafeReason, 'pasted_placeholder');

    const overflowDraft = [
      RULE,
      '> line1',
      '  line2',
      '  line3',
      '  line4',
      '  line5',
      '  line6',
      '  line7',
      '  line8',
      RULE,
      '  ⏵⏵ auto mode on',
    ].join('\n');
    const ro = inspectTerminalScreen(overflowDraft, 'claude');
    assert.equal(ro.hasDraft, true);
    assert.equal(ro.safeToStash, false);
    assert.equal(ro.unsafeReason, 'multiline_overflow');
  });

  it('10s unchanged draft flow: defers while typing/changing, then stashes, clears, sends, and restores draft', async () => {
    let clock = 100_000;
    const guard = createDraftGuard({ idleMs: 10_000, now: () => clock });
    const makeScr = (txt) => `${RULE}\n> ${txt}\n${RULE}\n  ⏵⏵ auto mode on`;

    // First sight -> defer
    let v = guard.evaluate('s1', makeScr('正在打'), 'claude');
    assert.equal(v.action, 'defer');
    assert.equal(v.userTyping, true);

    // 5s later, user typed more -> resets 10s timer
    clock += 5000;
    v = guard.evaluate('s1', makeScr('正在打字中'), 'claude');
    assert.equal(v.action, 'defer');

    // 9s after edit -> still defer
    clock += 9000;
    v = guard.evaluate('s1', makeScr('正在打字中'), 'claude');
    assert.equal(v.action, 'defer');

    // 10s after edit -> stash_send
    clock += 1000;
    v = guard.evaluate('s1', makeScr('正在打字中'), 'claude');
    assert.equal(v.action, 'stash_send');
    assert.equal(v.draft, '正在打字中');
  });

  it('createRemoteControl end-to-end: defers without clearing while typing, then stashes -> clears -> sends -> restores', async () => {
    let clock = 200_000;
    let curScreen = `${RULE}\n> 半句话草稿\n${RULE}\n  ⏵⏵ auto mode on`;
    const log = [];
    const bridge = {
      screen: async () => curScreen,
      key: async (pid, k) => (log.push(['key', pid, k]), { ok: true }),
      send: async (pid, t) => (log.push(['send', pid, t]), { ok: true }),
      type: async (pid, t) => (log.push(['type', pid, t]), { ok: true }),
      ancestors: async () => [],
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-draft-rc-'));
    try {
      const s = { id: 'c1', rawSession: 'c1', provider: 'claude', state: 'done', asking: false, lines: [], claudePid: 77, terminal: true };
      const rc = createRemoteControl({
        sessions: new Map([[s.id, s]]),
        permissions: { list: () => [] },
        bridge,
        procAlive: async () => true,
        pushBubble: () => {},
        home: () => home,
        draftIdleMs: 10_000,
        restoreDelayMs: 0,
        now: () => clock,
      });

      // t=0: first sight -> deferred, zero terminal keys sent!
      const r1 = await rc.chatSend('c1', '[AmeMesh] 消息1', { deferIfBusy: true });
      assert.equal(r1.ok, false);
      assert.equal(r1.busy, true);
      assert.equal(r1.userTyping, true);
      assert.deepEqual(log, []);

      // t=4s: draft changed -> timer reset, still untouched
      clock += 4000;
      curScreen = `${RULE}\n> 半句话草稿继续写\n${RULE}\n  ⏵⏵ auto mode on`;
      const r2 = await rc.chatSend('c1', '[AmeMesh] 消息1', { deferIfBusy: true });
      assert.equal(r2.ok, false);
      assert.equal(r2.busy, true);
      assert.deepEqual(log, []);

      // t=14s (10s unchanged): clear -> send -> type(draft)
      clock += 10_000;
      const r3 = await rc.chatSend('c1', '[AmeMesh] 消息1', { deferIfBusy: true });
      assert.equal(r3.ok, true);
      assert.equal(r3.draftRestored, true);
      assert.deepEqual(log, [
        ['key', 77, 'clear'],
        ['send', 77, '[AmeMesh] 消息1'],
        ['type', 77, '半句话草稿继续写'],
      ]);

      // Immediately after restore, a second automated message waits a fresh 10s window
      log.length = 0;
      clock += 2000;
      const r4 = await rc.chatSend('c1', '[AmeMesh] 消息2', { deferIfBusy: true });
      assert.equal(r4.ok, false);
      assert.equal(r4.busy, true);
      assert.deepEqual(log, []);

      // Codex multiline draft restore uses ctrlj between lines without Enter
      let codexScreen = '› first line\n  second line\n  gpt-6.3-astra · 80% context left';
      const cs = { id: 'codex:t1', rawSession: 't1', provider: 'codex', state: 'done', asking: false, lines: [], claudePid: 88, terminal: true };
      const rc2 = createRemoteControl({
        sessions: new Map([[cs.id, cs]]),
        permissions: { list: () => [] },
        bridge: {
          ...bridge,
          screen: async () => codexScreen,
          send: async (pid, t) => {
            log.push(['send', pid, t]);
            codexScreen = '• Working (1s • esc to interrupt)\n› Ask Codex to do anything';
            return { ok: true };
          },
        },
        procAlive: async () => true,
        pushBubble: () => {},
        home: () => home,
        draftIdleMs: 10_000,
        restoreDelayMs: 0,
        now: () => clock,
      });
      await rc2.chatSend('codex:t1', 'mesh msg', { deferIfBusy: true });
      clock += 10_000;
      log.length = 0;
      const r5 = await rc2.chatSend('codex:t1', 'mesh msg', { deferIfBusy: true });
      assert.equal(r5.ok, true);
      assert.equal(r5.draftRestored, true);
      assert.deepEqual(log, [
        ['key', 88, 'clear'],
        ['send', 88, 'mesh msg'],
        ['type', 88, 'first line'],
        ['key', 88, 'ctrlj'],
        ['type', 88, 'second line'],
      ]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('ignores Claude Code ghost suggestions (cursor at prompt start) and AGY mode-cycle hints (dim + regex)', () => {
    const { parseAnsiMeta } = require('../headless/tmux');

    // 1. Live-captured Claude Code Chinese ghost suggestion on Windows ConPTY:
    //    text looks normal (no dim bit), but cursor stays at col 2 (right after ">\u00a0")
    const claudeGhostText = [
      '✻ Sautéed for 30s · done 4:55',
      RULE,
      '>\u00a0验收门跑完了告诉我',
      RULE,
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n');
    const rGhost = inspectTerminalScreen({
      text: claudeGhostText,
      cursor: { x: 2, y: 2 },
      dimRows: [false, true, false, true, false],
    }, 'claude');
    assert.equal(rGhost.blocked, false);
    assert.equal(rGhost.hasDraft, false);

    // Same text when the user actually typed it (cursor moved past prompt start) -> preserved as real draft!
    const rReal = inspectTerminalScreen({
      text: claudeGhostText,
      cursor: { x: 20, y: 2 },
      dimRows: [false, true, false, true, false],
    }, 'claude');
    assert.equal(rReal.blocked, false);
    assert.equal(rReal.hasDraft, true);
    assert.equal(rReal.draft, '验收门跑完了告诉我');

    // 2. Live-captured AGY mode-cycle placeholder (both with dimRows AND plain-text fallback)
    const agyModeHint = [
      RULE,
      '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
      RULE,
      '? for shortcuts                                      accept-edits · Gemini Carbon · high',
    ].join('\n');
    assert.equal(inspectTerminalScreen({
      text: agyModeHint,
      cursor: { x: 2, y: 1 },
      dimRows: [true, true, true, false],
    }, 'agy').hasDraft, false);
    assert.equal(inspectTerminalScreen(agyModeHint, 'agy').hasDraft, false);

    // AGY shift+ctrl mode hint fallback
    const agyShiftCtrl = [
      RULE,
      '> Shift+Ctrl to switch mode',
      RULE,
      '? for shortcuts',
    ].join('\n');
    assert.equal(inspectTerminalScreen(agyShiftCtrl, 'agy').hasDraft, false);

    // 3. AGY 3-rule screen (input box + running task bar below it)
    const agyThreeRules = [
      RULE,
      '> 这是我打到一半的草稿',
      '',
      RULE,
      '  ● [21:08:52] ssh dell211 ... running',
      RULE,
      'accept-edits · Gemini Neon · medium · 1 task(s) · /tasks',
    ].join('\n');
    const r3 = inspectTerminalScreen({
      text: agyThreeRules,
      cursor: { x: 22, y: 1 },
      dimRows: [true, false, false, true, false, true, false],
    }, 'agy');
    assert.equal(r3.blocked, false);
    assert.equal(r3.hasDraft, true);
    assert.equal(r3.draft, '这是我打到一半的草稿');

    // 4. AGY working footer ("esc to cancel") and braille spinner ("⣻ Running command... 4s")
    const agyBusy = [
      '⣻ Running command... 4s',
      RULE,
      '>',
      RULE,
      'esc to cancel                                          accept-edits · Gemini Neon · high',
    ].join('\n');
    const rb = inspectTerminalScreen(agyBusy, 'agy');
    assert.equal(rb.blocked, true);
    assert.equal(rb.reason, 'busy');

    // 5. Linux tmux ANSI dim/gray parser distinguishes dim ghost text from real typed text
    const ansiScreen = [
      RULE,
      '> \u001b[2m验收门跑完了告诉我\u001b[0m',
      RULE,
      '> 真实输入的文字',
    ].join('\n');
    const parsed = parseAnsiMeta(ansiScreen);
    assert.equal(parsed.dimRows[1], true);
    assert.equal(parsed.dimRows[3], false);
  });
});
