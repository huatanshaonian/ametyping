'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createSystemContext,
  classifyBuiltIn,
  extractBrowserHint,
  isPrivacyBlocked,
  DEFAULT_RULES,
  pollWindowsSnapshot,
} = require('./system-context');

function makeTempCacheFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sysctx-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, 'nested', 'system-context-cache.json');
}

test('built-in work, game, relax process rules and normalization', () => {
  assert.ok(Array.isArray(DEFAULT_RULES.work));
  assert.equal(classifyBuiltIn('Code.exe', 'system-context.js - AmeTyping'), 'work');
  assert.equal(classifyBuiltIn('CADFEKO', 'wing.cfx'), 'work');
  assert.equal(classifyBuiltIn('matlab.exe', 'MATLAB R2024a'), 'work');
  assert.equal(classifyBuiltIn('zotero', 'Zotero'), 'work');
  assert.equal(classifyBuiltIn('agy', 'Antigravity'), 'work');
  assert.equal(classifyBuiltIn('codex', 'Codex'), 'work');

  assert.equal(classifyBuiltIn('GenshinImpact.exe', '原神'), 'game');
  assert.equal(classifyBuiltIn('pukey_goddess_shot_trick', 'Shot Trick'), 'game');
  assert.equal(classifyBuiltIn('League of Legends.exe', 'League of Legends'), 'game');
  assert.equal(classifyBuiltIn('factorio', 'Factorio 2.0'), 'game');
  assert.equal(classifyBuiltIn('javaw.exe', 'Minecraft 1.21.4'), 'game');
  assert.equal(classifyBuiltIn('javaw.exe', 'Some Custom Java Tool'), '');
  assert.equal(classifyBuiltIn('steamwebhelper', 'Steam 商店'), 'relax');

  assert.equal(classifyBuiltIn('CloudMusic.exe', '网易云音乐'), 'relax');
  assert.equal(classifyBuiltIn('spotify', 'Spotify'), 'relax');
  assert.equal(classifyBuiltIn('PotPlayerMini64.exe', 'movie.mkv'), 'relax');
  assert.equal(classifyBuiltIn('bilibili', '哔哩哔哩'), 'relax');

  assert.equal(classifyBuiltIn('mystery_custom_app.exe', 'Mystery Workspace'), '');
  assert.equal(classifyBuiltIn('', ''), 'neutral');
});

test('browser classification and extractBrowserHint sanitization', () => {
  // Work sites
  assert.equal(classifyBuiltIn('chrome', 'openai/codex - GitHub - Google Chrome'), 'work');
  assert.equal(classifyBuiltIn('msedge', '论文初稿 - Overleaf - Microsoft\u200B Edge'), 'work');
  assert.equal(classifyBuiltIn('firefox', 'arXiv:2401.00001 - Mozilla Firefox'), 'work');
  assert.equal(classifyBuiltIn('chrome', '电磁散射 - 中国知网 CNKI - Google Chrome'), 'work');
  assert.equal(classifyBuiltIn('msedge', '梵梵看板 - 个人 - Microsoft\u200B Edge'), 'work');
  assert.equal(classifyBuiltIn('chrome', 'http://127.0.0.1:3000/panel - Google Chrome'), 'work');
  assert.equal(classifyBuiltIn('chrome', 'https://docs.python.org/3/library/os.html - Google Chrome'), 'work');

  // Relax sites
  assert.equal(classifyBuiltIn('chrome', '【鬼畜】测试视频 - 哔哩哔哩_bilibili - Google Chrome'), 'relax');
  assert.equal(classifyBuiltIn('msedge', 'Lo-fi Beats - YouTube 和另外 4 个页面 - 个人 - Microsoft\u200B Edge'), 'relax');
  assert.equal(classifyBuiltIn('chrome', '怎么评价 - 知乎 - Google Chrome'), 'relax');
  assert.equal(classifyBuiltIn('chrome', 'NGA玩家社区 - Google Chrome'), 'relax');
  assert.equal(classifyBuiltIn('chrome', 'Home / X - x.com - Google Chrome'), 'relax');
  assert.equal(classifyBuiltIn('chrome', 'Steam 商店 - Google Chrome'), 'relax');
  assert.equal(classifyBuiltIn('chrome', 'SteamDB - Google Chrome'), 'relax');

  // Web games
  assert.equal(classifyBuiltIn('chrome', 'Play Chess - lichess - Google Chrome'), 'game');
  assert.equal(classifyBuiltIn('chrome', '4399小游戏 - Google Chrome'), 'game');
  assert.equal(classifyBuiltIn('chrome', 'Subway Surfers - Poki - Google Chrome'), 'game');

  // Neutral tabs
  assert.equal(classifyBuiltIn('chrome', '新标签页 - Google Chrome'), 'neutral');
  assert.equal(classifyBuiltIn('msedge', 'New Tab - Microsoft\u200B Edge'), 'neutral');
  assert.equal(classifyBuiltIn('chrome', ''), 'neutral');

  // Boundary safety: 'nga' should not match 'engagement', 'x.com' should not match 'index.com'
  assert.equal(classifyBuiltIn('chrome', 'Engagement Report - ExamplePortal - Google Chrome'), '');
  assert.equal(classifyBuiltIn('chrome', 'Catalog - index.com - Google Chrome'), '');

  // Sanitization: max 40 chars, never full private URLs
  assert.equal(extractBrowserHint('新标签页 - Google Chrome'), '');
  assert.equal(extractBrowserHint('New Tab - Microsoft\u200B Edge'), '');
  assert.equal(extractBrowserHint('PR #12 - GitHub - Google Chrome'), 'GitHub');

  const urlHint = extractBrowserHint('https://private.example.org/users/alice/secret?token=xyz123#frag - Google Chrome');
  assert.equal(urlHint, 'private.example.org');
  assert.ok(!urlHint.includes('secret'));
  assert.ok(!urlHint.includes('token'));

  const longHint = extractBrowserHint('A'.repeat(80) + ' - Google Chrome');
  assert.ok(longHint.length > 0 && longHint.length <= 40);
});

test('privacy-blocked apps are always neutral and never invoke classifyUnknown', async (t) => {
  assert.equal(isPrivacyBlocked('WeChat.exe', '张三'), true);
  assert.equal(isPrivacyBlocked('qq', '工作群'), true);
  assert.equal(isPrivacyBlocked('keepass', 'passwords.kdbx'), true);
  assert.equal(isPrivacyBlocked('ametyping', 'AmeTyping'), true);
  assert.equal(isPrivacyBlocked('chrome', 'Private Page - InPrivate - Microsoft Edge'), true);
  assert.equal(isPrivacyBlocked('code', 'main.js'), false);

  assert.equal(classifyBuiltIn('wechat', '秘密聊天'), 'neutral');
  assert.equal(classifyBuiltIn('qq', '私聊'), 'neutral');

  let clock = 1000;
  let llmCalls = 0;
  let current = { processName: 'WeChat.exe', title: '敏感对话', media: { playing: false, app: '', title: '', artist: '' } };
  const ctx = createSystemContext({
    cacheFile: makeTempCacheFile(t),
    dwellMs: 20000,
    now: () => clock,
    poller: async () => current,
    classifyUnknown: async () => {
      llmCalls += 1;
      return { ok: true, category: 'relax' };
    },
  });

  const r1 = await ctx.pollOnce();
  assert.equal(r1.category, 'neutral');
  assert.equal(r1.label, '');
  assert.equal(r1.unknownPending, false);

  clock += 30000;
  const r2 = await ctx.pollOnce();
  assert.equal(r2.category, 'neutral');
  assert.equal(r2.unknownPending, false);

  current = { processName: 'QQ.exe', title: '群聊', media: { playing: false, app: '', title: '', artist: '' } };
  clock += 60000;
  const r3 = await ctx.pollOnce();
  assert.equal(r3.category, 'neutral');
  assert.equal(llmCalls, 0);
});

test('20s dwell requirement, dwell reset on switch, in-flight dedupe, and failure cooldown', async (t) => {
  let clock = 10000;
  let current = { processName: 'novel_cad_tool', title: 'Wing Mesh', media: { playing: false, app: '', title: '', artist: '' } };
  const calls = [];
  let llmMode = 'ok';

  const ctx = createSystemContext({
    cacheFile: makeTempCacheFile(t),
    dwellMs: 20000,
    failureCooldownMs: 600000,
    now: () => clock,
    poller: async () => current,
    classifyUnknown: async (payload) => {
      calls.push(payload);
      await new Promise((r) => setTimeout(r, 15));
      if (llmMode === 'fail') return { ok: false };
      return { ok: true, category: 'work', label: 'Novel CAD' };
    },
  });

  // t=10s: dwell starts
  const p1 = await ctx.pollOnce();
  assert.equal(p1.category, '');
  assert.equal(p1.unknownPending, true);
  assert.equal(calls.length, 0);

  // t=25s: elapsed 15s < 20s -> still not called
  clock += 15000;
  const p2 = await ctx.pollOnce();
  assert.equal(p2.category, '');
  assert.equal(p2.unknownPending, true);
  assert.equal(calls.length, 0);

  // Switch away to a known app -> resets dwell timer
  current = { processName: 'code', title: 'index.js', media: { playing: false, app: '', title: '', artist: '' } };
  clock += 2000;
  const pSwitch = await ctx.pollOnce();
  assert.equal(pSwitch.category, 'work');
  assert.equal(pSwitch.unknownPending, false);

  // Return to unknown app -> dwell restarts from 27s
  current = { processName: 'novel_cad_tool', title: 'Wing Mesh', media: { playing: false, app: '', title: '', artist: '' } };
  clock += 1000; // 28s
  await ctx.pollOnce();
  clock += 19000; // 47s (elapsed 19s < 20s)
  await ctx.pollOnce();
  assert.equal(calls.length, 0);

  // First attempt fails -> enters 10-min cooldown
  llmMode = 'fail';
  clock += 1000; // 48s (elapsed 20s)
  const pFail = await ctx.pollOnce();
  assert.equal(pFail.category, '');
  assert.equal(pFail.unknownPending, true);
  assert.equal(calls.length, 1);

  // 2 minutes later -> still in cooldown, must not spam
  clock += 120000;
  await ctx.pollOnce();
  assert.equal(calls.length, 1);

  // After 10-min cooldown, concurrent polls must still invoke classifyUnknown only ONCE
  llmMode = 'ok';
  clock += 600000;
  const [c1, c2] = await Promise.all([ctx.pollOnce(), ctx.pollOnce()]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { processName: 'novel_cad_tool', hint: 'Wing Mesh' });
  assert.ok(c1.category === 'work' || c2.category === 'work');

  // Next poll uses cache immediately
  const pCached = await ctx.pollOnce();
  assert.equal(pCached.category, 'work');
  assert.equal(pCached.label, 'Novel CAD');
  assert.equal(pCached.unknownPending, false);
  assert.equal(calls.length, 2);
});

test('cache persists across instance reload for both apps and browser sites, plus setRule override', async (t) => {
  const cacheFile = makeTempCacheFile(t);
  let clock = 50000;
  let current = {
    processName: 'chrome',
    title: 'Quarterly Notes - MysteryWiki - Google Chrome',
    media: { playing: false, app: '', title: '', artist: '' },
  };
  let calls1 = 0;

  const ctx1 = createSystemContext({
    cacheFile,
    dwellMs: 20000,
    now: () => clock,
    poller: async () => current,
    classifyUnknown: async (arg) => {
      calls1 += 1;
      assert.equal(arg.processName, 'chrome');
      assert.equal(arg.hint, 'MysteryWiki');
      return { ok: true, category: 'work' };
    },
  });

  await ctx1.pollOnce();
  clock += 21000;
  const classified = await ctx1.pollOnce();
  assert.equal(classified.category, 'work');
  assert.equal(classified.unknownPending, false);
  assert.equal(calls1, 1);

  // Verify cache JSON structure on disk
  const rawJson = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(rawJson.v, 1);
  assert.equal(rawJson.apps['web:mysterywiki'].category, 'work');
  assert.equal(rawJson.apps['web:mysterywiki'].source, 'llm');

  // Manual override persisted
  assert.equal(ctx1.setRule('app:code', 'relax', 'Chill VSCode'), true);

  // Reload into a brand-new instance: should hit cache with 0 LLM calls
  let calls2 = 0;
  const ctx2 = createSystemContext({
    cacheFile,
    dwellMs: 20000,
    now: () => clock,
    poller: async () => current,
    classifyUnknown: async () => {
      calls2 += 1;
      return { ok: true, category: 'relax' };
    },
  });

  const reloaded = await ctx2.pollOnce();
  assert.equal(reloaded.category, 'work');
  assert.equal(reloaded.unknownPending, false);
  assert.equal(calls2, 0);

  // Manual override wins over built-in
  current = { processName: 'code', title: 'main.js', media: { playing: false, app: '', title: '', artist: '' } };
  const overridden = await ctx2.pollOnce();
  assert.equal(overridden.category, 'relax');
  assert.equal(overridden.label, 'Chill VSCode');
});

test('SMTC media snapshot propagation, getLatest, and start/stop lifecycle', async (t) => {
  const sampleMedia = {
    playing: true,
    app: 'cloudmusic.exe',
    title: '夜曲',
    artist: '周杰伦',
  };

  const ctx = createSystemContext({
    cacheFile: makeTempCacheFile(t),
    pollIntervalMs: 300,
    poller: async () => ({
      processName: 'code',
      title: 'system-context.js',
      media: sampleMedia,
    }),
  });

  const updates = [];
  await new Promise((resolve) => {
    ctx.start((snap) => {
      updates.push(snap);
      if (updates.length >= 1) {
        ctx.stop();
        resolve();
      }
    });
  });

  assert.equal(updates.length, 1);
  assert.equal(updates[0].category, 'work');
  assert.deepEqual(updates[0].media, sampleMedia);
  assert.deepEqual(ctx.getLatest().media, sampleMedia);
});

test('live 1-shot probe of pollWindowsSnapshot returns valid snapshot shape without crashing', async () => {
  const snap = await pollWindowsSnapshot();
  assert.equal(typeof snap, 'object');
  assert.equal(typeof snap.processName, 'string');
  assert.equal(typeof snap.title, 'string');
  assert.equal(typeof snap.media, 'object');
  assert.equal(typeof snap.media.playing, 'boolean');
  assert.equal(typeof snap.media.app, 'string');
  assert.equal(typeof snap.media.title, 'string');
  assert.equal(typeof snap.media.artist, 'string');
});
