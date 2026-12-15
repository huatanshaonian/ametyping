'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { runGoogleAi } = require('../server/ai/google-ai-api');
const { createClippyReminders } = require('../server/research/clippy-reminders');
const { createClippyVoice, sanitizePetActions, cleanSpokenText } = require('../server/research/clippy-voice');
const { createClippyConversations } = require('../server/research/clippy-conversations');

describe('google-ai-api native audio inlineData support', () => {
  it('attaches audio inlineData before prompt text and honors custom system instruction', async () => {
    let seenBody = null;
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seenBody = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ transcript: '静音', route: 'pet_action' }) }] } }],
        }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const out = await runGoogleAi({
        key: 'AIzaTestKey12345678901234567890',
        model: 'gemini-2.5-flash',
        system: 'Custom Femme System',
        prompt: '听音频',
        audio: { mimeType: 'audio/webm', dataBase64: 'AAAA' },
        base: `http://127.0.0.1:${port}`,
      });
      assert.equal(out.route, 'pet_action');
      assert.equal(seenBody.contents[0].parts[0].inlineData.mimeType, 'audio/webm');
      assert.equal(seenBody.contents[0].parts[0].inlineData.data, 'AAAA');
      assert.match(seenBody.systemInstruction.parts[0].text, /Custom Femme System/);

      // Gemini 4 effort='low' maps to thinkingConfig.thinkingLevel='LOW'
      await runGoogleAi({
        key: 'AIzaTestKey12345678901234567890',
        model: 'gemini-4-neon',
        effort: 'low',
        system: 'Custom Femme System',
        prompt: '听音频',
        base: `http://127.0.0.1:${port}`,
      });
      assert.equal(seenBody.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
    } finally {
      srv.close();
    }
  });
});

describe('clippy-reminders persistent NAS scheduler', () => {
  it('persists reminders across reload, fires once when due, and supports cancel', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-rem-'));
    try {
      let cur = 1_700_000_000_000;
      const fired = [];
      const r1 = createClippyReminders({ dataDir: tmp, now: () => cur, onFire: (x) => fired.push(x), autoStart: false });
      const a = r1.add({ text: '检查仿真结果', jaSpeak: 'ダーリン、確認してね。', delaySec: 60, machine: 'huatanshaonian' });
      const b = r1.add({ text: '喝水', delaySec: 300, machine: 'huatanshaonian' });
      assert.equal(r1.list().length, 2);
      assert.equal(r1.cancel(b.id).ok, true);
      assert.equal(r1.list().length, 1);

      // Reload from disk to verify persistence
      const r2 = createClippyReminders({ dataDir: tmp, now: () => cur, onFire: (x) => fired.push(x), autoStart: false });
      assert.equal(r2.list().length, 1);
      assert.equal(r2.list()[0].id, a.id);

      // Not due yet
      cur += 30_000;
      assert.equal(r2.tick().length, 0);
      assert.equal(fired.length, 0);

      // Due now -> fires exactly once
      cur += 35_000;
      const due = r2.tick();
      assert.equal(due.length, 1);
      assert.equal(due[0].id, a.id);
      assert.equal(due[0].jaSpeak, 'ダーリン、確認してね。');
      assert.equal(fired.length, 1);

      // Subsequent ticks do not double-fire
      assert.equal(r2.tick().length, 0);
      assert.equal(r2.list().length, 0);
      assert.equal(r2.list({ includeDone: true }).length, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('clippy-voice router (pet actions, reminders, Clippy Omni sync)', () => {
  it('sanitizes pet actions strictly against whitelist and clamps volume/persona', () => {
    const clean = sanitizePetActions([
      { type: 'bgm_play' },
      { type: 'set_volume', value: '1.5' },
      { type: 'bgm_volume', delta: -0.9 },
      { type: 'set_persona', value: 'yami' },
      { type: 'set_persona', value: 'hacked' },
      { type: 'exec_shell', value: 'rm -rf /' },
      { type: 'unload_tts_vram' },
    ]);
    assert.deepEqual(clean, [
      { type: 'bgm_play' },
      { type: 'set_volume', value: 1 },
      { type: 'bgm_volume', delta: -0.5 },
      { type: 'set_persona', value: 'yami' },
      { type: 'unload_tts_vram' },
    ]);
    assert.equal(cleanSpokenText('**结论**：看 `D:/foo/bar.js` 和 https://example.com'), '结论 ：看 D:/foo/bar.js 和');
  });

  it('routes pet_action, reminder, and clippy_omni (persisting into shared Clippy conversations)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-cv-'));
    try {
      let cur = 1_700_000_000_000;
      const reminders = createClippyReminders({ dataDir: tmp, now: () => cur, autoStart: false });
      const conversations = createClippyConversations({ dir: path.join(tmp, 'conv') });
      const fakeKey = { get: () => 'AIzaFakeKey12345678901234567890', models: () => [{ model: 'gemini-2.5-flash' }] };

      let mockDecision = null;
      const omniCalls = [];
      const voice = createClippyVoice({
        googleKey: fakeKey,
        reminders,
        conversations,
        now: () => cur,
        directories: {
          askAssistant: async (args) => {
            omniCalls.push(args);
            return {
              mood: 'congratulate',
              headline: 'dell97 和 dell211 的 4090 目前都是空闲的。',
              answer: '详细机器列表见看板。',
              key_results: [],
              locations: [],
              evidence_refs: [],
              paper_refs: [],
              item_refs: [],
              actions: [],
            };
          },
        },
        runAi: async ({ audio }) => {
          assert.ok(audio && audio.dataBase64 === 'UklGRg==');
          return mockDecision;
        },
      });

      // 1) Pet action (music + unload VRAM)
      mockDecision = {
        transcript: '放点音乐，然后释放显存',
        route: 'pet_action',
        emotion: 'accept',
        spoken_zh: '好呀亲爱的，音乐放起来了，显存也帮你清空啦。',
        pet_actions: [{ type: 'bgm_play' }, { type: 'unload_tts_vram' }, { type: 'forbidden_op' }],
      };
      const rAct = await voice.handleVoice({ audioBase64: 'UklGRg==', mimeType: 'audio/wav', machine: 'huatanshaonian' });
      assert.equal(rAct.ok, true);
      assert.equal(rAct.route, 'pet_action');
      assert.deepEqual(rAct.petActions, [{ type: 'bgm_play' }, { type: 'unload_tts_vram' }]);

      // 2) Persistent reminder
      mockDecision = {
        transcript: '25分钟后叫我看算力结果',
        route: 'reminder',
        emotion: 'accept',
        spoken_zh: '好呀，25分钟后我会准时提醒你。',
        reminder: { op: 'add', text: '看算力结果', ja_speak: 'ダーリン、計算結果を見る時間だよ。', delay_sec: 1500 },
      };
      const rRem = await voice.handleVoice({ audioBase64: 'UklGRg==', mimeType: 'audio/wav', machine: 'huatanshaonian' });
      assert.equal(rRem.ok, true);
      assert.equal(rRem.route, 'reminder');
      assert.equal(rRem.reminder.text, '看算力结果');
      assert.equal(reminders.list().length, 1);

      // 3) Clippy Omni business query -> persists to shared web Clippy conversation
      mockDecision = {
        transcript: '算力机现在谁空着',
        route: 'clippy_omni',
        emotion: 'chat',
        spoken_zh: '',
        omni_question: '现在哪些算力机 GPU 是空闲的？',
      };
      const rOmni = await voice.handleVoice({ audioBase64: 'UklGRg==', mimeType: 'audio/wav', machine: 'huatanshaonian' });
      assert.equal(rOmni.ok, true);
      assert.equal(rOmni.route, 'clippy_omni');
      assert.equal(omniCalls.length, 1);
      assert.equal(omniCalls[0].scope, 'omni');
      assert.match(rOmni.spokenZh, /dell97/);
      assert.ok(rOmni.conversation && rOmni.conversation.id);
      const savedConv = conversations.get(rOmni.conversation.id);
      assert.ok(savedConv && savedConv.turns.length === 1);

      // 4) Defaults to gemini-4-neon (effort='low'), honors ai-settings.json clippyVoice slot, and falls back to gemini-2.5-flash on timeout/400
      const triedModels = [];
      const keyWithNeon = {
        get: () => 'AIzaFakeKey12345678901234567890',
        models: () => [{ model: 'gemini-2.5-flash' }, { model: 'gemini-4-neon' }, { model: 'gemini-4-hydrogen' }, { model: 'gemini-3.8-flash' }],
      };
      const vDefault = createClippyVoice({
        dataDir: tmp,
        googleKey: keyWithNeon,
        runAi: async ({ model, effort }) => {
          triedModels.push(`${model}:${effort}`);
          if (model === 'gemini-4-neon') {
            throw new Error('Google AI Studio 请求超时');
          }
          return { transcript: '你好', route: 'chat', emotion: 'welcome', spoken_zh: '亲爱的你好呀！' };
        },
      });
      const rFb = await vDefault.handleVoice({ audioBase64: 'UklGRg==', mimeType: 'audio/wav' });
      assert.equal(rFb.ok, true);
      assert.deepEqual(triedModels, ['gemini-4-neon:low', 'gemini-2.5-flash:low']);
      assert.equal(rFb.model, 'gemini-2.5-flash');

      // Explicit panel selection in ai-settings.json overrides default
      fs.writeFileSync(path.join(tmp, 'ai-settings.json'), JSON.stringify({ clippyVoice: { model: 'google:gemini-3.8-flash' } }));
      let pickedSlotModel = '';
      const vSlot = createClippyVoice({
        dataDir: tmp,
        googleKey: keyWithNeon,
        runAi: async ({ model }) => {
          pickedSlotModel = model;
          return { transcript: '静音', route: 'pet_action', emotion: 'accept', spoken_zh: '好呀，静音了。', pet_actions: [{ type: 'mute' }] };
        },
      });
      const rSlot = await vSlot.handleVoice({ audioBase64: 'UklGRg==', mimeType: 'audio/wav' });
      assert.equal(rSlot.ok, true);
      assert.equal(pickedSlotModel, 'gemini-3.8-flash');
      assert.equal(rSlot.model, 'gemini-3.8-flash');

      // 5) Continuous chat history injection into router prompt & Clippy Omni fallback
      let seenPrompt = '';
      let seenOmniHist = null;
      const vHist = createClippyVoice({
        dataDir: tmp,
        googleKey: keyWithNeon,
        reminders,
        conversations,
        directories: {
          askAssistant: async (args) => {
            seenOmniHist = args.history;
            return { mood: 'chat', headline: 'dell97 正在跑一个仿真任务。', answer: '详情见看板。' };
          },
        },
        runAi: async ({ prompt }) => {
          seenPrompt = prompt;
          return { transcript: '那上面跑着什么', route: 'clippy_omni', emotion: 'chat', spoken_zh: '', omni_question: 'dell97 上面跑着什么？' };
        },
      });
      const rHist = await vHist.handleVoice({
        text: '那上面跑着什么',
        history: [{ user: 'dell97 空着吗', assistant: '刚有一台空闲呢。' }],
      });
      assert.equal(rHist.ok, true);
      assert.match(seenPrompt, /dell97 空着吗/);
      assert.match(seenPrompt, /刚有一台空闲呢/);
      assert.deepEqual(seenOmniHist, [{ q: 'dell97 空着吗', a: '刚有一台空闲呢。' }]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('app/pet/voice-assistant.js facade actions and daily Japanese reminder rule', () => {
  it('dispatches whitelisted pet actions (BGM/mute/volume/persona/unload) and speaks reminders in Japanese with Ogg fallback', async () => {
    const vm = require('vm');
    const code = fs.readFileSync(path.join(__dirname, '../../app/pet/voice-assistant.js'), 'utf8');
    const calls = { bgm: [], muted: null, vol: 0.65, persona: '', unloaded: 0, bubbles: [], speak: [], ogg: [] };
    const sandbox = { window: {} };
    sandbox.window = sandbox;
    sandbox.pet = {
      setMuted: (v) => { calls.muted = v; },
      setPersonaMode: (m) => { calls.persona = m; },
      toggleBgmPanel: () => calls.bgm.push({ action: 'open' }),
      unloadLocalTts: async () => { calls.unloaded += 1; },
      openWebHash: (h) => calls.bgm.push({ action: 'openWeb', h }),
    };
    vm.runInNewContext(code, sandbox);

    let ttsReady = true;
    const va = sandbox.PetVoiceAssistant.createPetVoiceAssistant({
      sm: { showBubble: (t) => calls.bubbles.push(t), feedDrink: () => ({ audioEvent: 'drink' }) },
      audio: {
        setMuted: (v) => { calls.muted = v; },
        getVolume: () => calls.vol,
        setVolume: (v) => { calls.vol = v; },
        stopAll: () => {},
        speak: async (req) => { calls.speak.push(req); return ttsReady; },
      },
      bgm: { handleCommand: (msg) => calls.bgm.push(msg) },
      props: { setBottle: () => {} },
      applyAudio: (ev) => calls.ogg.push(ev),
      getStateSnapshot: () => ({ bgmVolume: 0.4 }),
    });

    await va.executePetActions([
      { type: 'bgm_play' },
      { type: 'bgm_next' },
      { type: 'set_volume', delta: -0.2 },
      { type: 'set_persona', value: 'yami' },
      { type: 'unload_tts_vram' },
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(calls.bgm)), [{ action: 'play' }, { action: 'next' }]);
    assert.equal(Math.round(calls.vol * 100), 45);
    assert.equal(calls.persona, 'yami');
    assert.equal(calls.unloaded, 1);

    // Scheduled reminder uses Japanese (mode='daily', lang='ja')
    await va.handleReminder({ text: '看看仿真结果', jaSpeak: 'ダーリン、確認してね。' });
    assert.equal(calls.speak.length, 1);
    assert.equal(calls.speak[0].lang, 'ja');
    assert.equal(calls.speak[0].mode, 'daily');
    assert.equal(calls.ogg.length, 0);

    // When local TTS server is absent, gracefully falls back to native Ogg pool
    ttsReady = false;
    await va.handleReminder({ text: '喝水', jaSpeak: 'お水を飲んでね。' });
    assert.equal(calls.ogg.length, 1);
    assert.equal(calls.ogg[0], 'proposal');

    // Mode toggle: single (default) -> chat (fresh context) -> single (clears) -> chat (new conversation)
    assert.equal(va.getMode(), 'single');
    assert.equal(va.getTurnCount(), 0);
    assert.equal(va.toggleMode(), 'chat');
    assert.equal(va.getMode(), 'chat');
    assert.equal(va.toggleMode(), 'single');
    assert.equal(va.getMode(), 'single');
    assert.equal(va.getTurnCount(), 0);
  });
});
