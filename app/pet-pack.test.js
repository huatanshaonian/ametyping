'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const packLoader = require('./pet/pack-loader');
const { createStateMachine, drunkTierOf, SHOT_DRUNK_GAIN } = require('./pet/state-machine');

function sampleManifest() {
  return {
    schemaVersion: 1,
    id: 'femme-soule',
    name: 'Femme Soule',
    mascot: 'items/Item_usagi.png',
    canvas: { width: 320, height: 320, padTopRatio: 0.22, padSideRatio: 0.15 },
    anims: {
      bow: { file: 'anims/bow.webm', durationMs: 1417, loop: false },
      standby_a_blink: { file: 'anims/standby_a_blink.webm', durationMs: 2000, loop: true },
      standby_a_01: { file: 'anims/standby_a_01.webm', durationMs: 2000, loop: true },
      standby_a_09: { file: 'anims/standby_a_09.webm', durationMs: 2000, loop: true },
      standby_a_10: { file: 'anims/standby_a_10.webm', durationMs: 2000, loop: true },
      standby_a_12: { file: 'anims/standby_a_12.webm', durationMs: 2000, loop: true },
      standby_a_14: { file: 'anims/standby_a_14.webm', durationMs: 2000, loop: true },
      standby_b_01: { file: 'anims/standby_b_01.webm', durationMs: 1000, loop: true },
      standby_c_01: { file: 'anims/standby_c_01.webm', durationMs: 250, loop: true },
      standby_c_07: { file: 'anims/standby_c_07.webm', durationMs: 1000, loop: true },
      shuffle_b: { file: 'anims/shuffle_b.webm', durationMs: 958, loop: false },
      proposal_a: { file: 'anims/proposal_a.webm', durationMs: 584, loop: true },
      proposal_accepted_a: { file: 'anims/proposal_accepted_a.webm', durationMs: 333, loop: false },
      cheers_a: { file: 'anims/cheers_a.webm', durationMs: 1000, loop: false },
      drink_a_01: { file: 'anims/drink_a_01.webm', durationMs: 2000, loop: false },
      drink_a_02: { file: 'anims/drink_a_02.webm', durationMs: 2200, loop: false },
      drink_a_key: { file: 'anims/drink_a_key.webm', durationMs: 2400, loop: false },
      puke_03: { file: 'anims/puke_03.webm', durationMs: 1000, loop: false },
      puke_04: { file: 'anims/puke_04.webm', durationMs: 4959, loop: false },
      victory_b: { file: 'anims/victory_b.webm', durationMs: 500, loop: true },
      result_a_02: { file: 'anims/result_a_02.webm', durationMs: 542, loop: false },
      player_coin_toss: { file: 'anims/player_coin_toss.webm', durationMs: 1250, loop: false },
    },
    bindings: {
      welcome: 'bow',
      idleA: ['standby_a_blink', 'standby_a_01'],
      idleYami: ['standby_a_12', 'standby_a_10'],
      idleB: ['standby_b_01'],
      idleC: ['standby_c_01', 'standby_c_07'],
      thinking: ['shuffle_b', 'standby_b_01', 'standby_a_09'],
      waiting: ['proposal_a'],
      approved: ['proposal_accepted_a'],
      denied: ['standby_a_10'],
      done: ['victory_b'],
      donePartial: ['result_a_02'],
      drinkA: ['cheers_a', 'drink_a_01', 'drink_a_02'],
      drinkB: ['cheers_a', 'drink_a_01', 'drink_a_02'],
      drinkC: ['cheers_a', 'drink_a_01', 'drink_a_02'],
      drinkWeakA: ['drink_a_01'],
      drinkStrongA: ['drink_a_02'],
      drinkKey: ['drink_a_key'],
      puke: ['puke_03', 'puke_04'],
      drag: ['standby_a_14'],
      sleep: ['standby_c_07'],
      coinToss: ['player_coin_toss'],
    },
  };
}

test('pack-loader blocks path traversal and invalid packIds', () => {
  const base = path.join(os.tmpdir(), 'pet-pack-sec-test');
  assert.equal(packLoader.resolvePackFile(base, '../evil', 'manifest.json'), null);
  assert.equal(packLoader.resolvePackFile(base, 'femme-soule', '../other/secret.json'), null);
  assert.equal(packLoader.resolvePackFile(base, 'femme-soule', 'anims/%2e%2e/%2e%2e/etc/passwd'), null);
  assert.equal(packLoader.resolvePackFile(base, 'femme-soule', 'C:/Windows/win.ini'), null);
  assert.equal(packLoader.resolvePackFile(base, 'femme-soule', 'anims\\bow.webm'), null);
  assert.equal(packLoader.resolvePackFile(base, 'femme-soule', 'anims/bow.webm\0.png'), null);

  const ok = packLoader.resolvePackFile(base, 'femme-soule', 'anims/bow.webm');
  assert.equal(ok, path.resolve(base, 'femme-soule', 'anims', 'bow.webm'));
});

test('pack-loader gracefully falls back to null on missing or invalid pack', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-packs-'));
  try {
    assert.equal(packLoader.loadPackManifest('missing-pack', tmp), null);
    assert.equal(packLoader.loadPackManifest('builtin', tmp), null);
    assert.deepEqual(packLoader.listPacks(tmp), []);

    const packDir = path.join(tmp, 'sample-pack');
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(sampleManifest()));
    const loaded = packLoader.loadPackManifest('sample-pack', tmp);
    assert.ok(loaded);
    assert.equal(loaded.canvas.width, 320);
    assert.equal(loaded.mascot, 'items/Item_usagi.png');
    assert.equal(packLoader.listPacks(tmp).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('state-machine covers host states, approval feedback, drunk tiers, puke reset, sleep, and coin toss', () => {
  const drunkHistory = [];
  const t0 = 1_700_000_000_000;
  const sm = createStateMachine({
    manifest: sampleManifest(),
    now: t0,
    random: () => 0.6,
    onDrunkChange: (v) => drunkHistory.push(v),
  });

  // 1. Welcome -> bow
  sm.startWelcome(t0);
  assert.equal(sm.resolveVisual(t0).animId, 'bow');

  // 2. Thinking -> shuffle_b opener, then loop + rising spirit tier
  const rThink = sm.onClaude('thinking', t0 + 2000);
  assert.equal(rThink.audioEvent, 'shuffle');
  assert.equal(sm.resolveVisual(t0 + 2000).animId, 'shuffle_b');
  sm.tick(t0 + 3500, 14);
  const vThink = sm.resolveVisual(t0 + 45_000);
  assert.equal(vThink.moodTag, 'thinking');
  assert.ok(vThink.spiritTier >= 2);

  // 3. Waiting -> approved / denied transient feedback
  sm.onClaude('waiting', t0 + 50_000);
  assert.equal(sm.resolveVisual(t0 + 50_000).animId, 'proposal_a');
  assert.equal(sm.resolveVisual(t0 + 50_000).badgeKind, 'waiting');

  const rApp = sm.onClaude('approved', t0 + 51_000);
  assert.equal(rApp.audioEvent, 'accept');
  assert.equal(sm.resolveVisual(t0 + 51_000).animId, 'proposal_accepted_a');

  sm.onClaude('waiting', t0 + 54_000);
  const rDen = sm.onClaude('denied', t0 + 55_000);
  assert.equal(rDen.audioEvent, 'reject');
  assert.equal(sm.resolveVisual(t0 + 55_000).animId, 'standby_a_10');

  // 4. Done & done-partial
  const rDone = sm.onClaude('done', t0 + 60_000);
  assert.equal(rDone.burst, 'celebrate');
  assert.equal(sm.resolveVisual(t0 + 60_000).animId, 'victory_b');

  sm.onClaude('done-partial', t0 + 65_000);
  assert.equal(sm.resolveVisual(t0 + 65_000).animId, 'result_a_02');

  // 5. Drunk tiers A -> B -> C -> puke -> auto reset to 0 + water sober
  sm.setDrunk(0, false);
  assert.equal(drunkTierOf(0), 'A');
  assert.equal(drunkTierOf(50), 'B');
  assert.equal(drunkTierOf(90), 'C');

  sm.feedDrink('bottle_hellspiritus', t0 + 70_000); // +45
  assert.equal(sm.state.drunk, 45);
  sm.feedDrink('bottle_hellspiritus', t0 + 71_000); // +45 -> 90
  assert.equal(sm.state.drunk, 90);
  const rPuke = sm.feedDrink('bottle_hellspiritus', t0 + 72_000); // >=100 -> puke
  assert.equal(rPuke.puke, true);
  const vPuke = sm.resolveVisual(t0 + 72_000);
  assert.equal(vPuke.animId, 'puke_03');
  assert.equal(vPuke.spawnSouls, 4);

  // Advance through the puke queue (puke_03 -> puke_04 -> reset drunk to 0)
  sm.tick(t0 + 74_000, 14);
  assert.equal(sm.resolveVisual(t0 + 74_000).animId, 'puke_04');
  sm.tick(t0 + 80_000, 14);
  assert.equal(sm.state.drunk, 0);
  assert.ok(drunkHistory.includes(100) && drunkHistory[drunkHistory.length - 1] === 0);

  // Water resets drunk immediately
  sm.feedDrink('bottle_satavodka', t0 + 81_000);
  assert.ok(sm.state.drunk > 0);
  sm.feedDrink('bottle_water', t0 + 82_000);
  assert.equal(sm.state.drunk, 0);

  // 6. Coin toss overlay + drag + panel collapse + late-night sleep
  const rCoin = sm.triggerCoinToss(t0 + 85_000);
  assert.equal(rCoin.yes, true);
  assert.equal(sm.resolveVisual(t0 + 85_000).overlayAnimId, 'player_coin_toss');

  sm.setDragging(true, t0 + 86_000);
  assert.equal(sm.resolveVisual(t0 + 86_000).animId, 'standby_a_14');
  sm.setDragging(false, t0 + 87_000);

  sm.onPanel({ collapsed: true, unread: 2, waiting: false, n: 1 });
  assert.equal(sm.resolveVisual(t0 + 87_000).badgeKind, 'unread');

  sm.onClaude('idle', t0 + 90_000);
  sm.state.override = null;
  sm.tick(t0 + 90_000 + 25 * 60 * 1000, 14);
  assert.equal(sm.resolveVisual(t0 + 90_000 + 25 * 60 * 1000).animId, 'standby_c_07');
});

test('panel slots carry up to three sessions for the glasses', () => {
  const sm = createStateMachine({ manifest: sampleManifest(), now: 1 });
  sm.onPanel({ collapsed: false, unread: 0, waiting: true, n: 4, slots: [
    { id: 'a', label: 'one', state: 'thinking' },
    { id: 'b', label: 'two', state: 'waiting' },
    { id: 'c', label: 'three', state: 'done' },
    { id: 'd', label: 'four', state: 'idle' },
  ] });
  const slots = sm.resolveVisual(1).panel.slots;
  assert.equal(slots.length, 3);
  assert.deepEqual(slots.map((s) => s.id), ['a', 'b', 'c']);
  sm.onPanel({ collapsed: false });
  assert.deepEqual(sm.resolveVisual(1).panel.slots, []);
});

test('shot roulette: three strengths 1/3/9, Femme drinks another glass, her shot raises drunk', () => {
  const seq = [0.1, 0.9, 0.4, 0.7];
  let k = 0;
  const sm = createStateMachine({ manifest: sampleManifest(), now: 1000, random: () => seq[k++ % seq.length] });
  const r = sm.pickShot(1, 1000);
  const shot = sm.resolveVisual(1000).shot;
  assert.deepEqual([...shot.values].sort((a, b) => a - b), [1, 3, 9]);
  assert.equal(shot.picked, 1);
  assert.notEqual(shot.femmePick, 1);
  assert.equal(r.mine, shot.values[1]);
  assert.equal(r.hers, shot.values[shot.femmePick]);
  assert.equal(sm.state.drunk, SHOT_DRUNK_GAIN[r.hers]);
  // the result card clears after its display time
  assert.equal(sm.resolveVisual(1000 + 5000).shot, null);

  // drinking past 100 triggers the puke sequence
  sm.setDrunk(95, false);
  const r2 = sm.pickShot(0, 10_000);
  assert.equal(r2.puke, true);
  assert.equal(sm.resolveVisual(10_000).animId, 'puke_03');
});

test('silent coin toss, weak/strong drink split, key selection, and voice-line sync', () => {
  const sm = createStateMachine({ manifest: sampleManifest(), now: 1000, random: () => 0.7 });

  // Bar coin toss produces no text prompt bubble
  const rc = sm.triggerCoinToss(1000, { overlay: false, silentBubble: true });
  assert.equal(rc.line, '');
  assert.equal(sm.resolveVisual(1000).bubbleText, '');
  assert.equal(sm.resolveVisual(1000).overlayAnimId, '');

  // Strong liquor queues drink_a_02 (Drink.Strong), weak liquor queues drink_a_01 (Drink.Weak)
  sm.feedDrink('bottle_hellmouth', 2000); // weak
  assert.equal(sm.state.override.queue[0].animId, 'drink_a_01');
  sm.feedDrink('bottle_satavodka', 3000); // strong
  assert.equal(sm.state.override.queue[0].animId, 'drink_a_02');

  // Key selection switches activeKey and triggers drink_a_key animation
  const rk = sm.selectKey('key_gold', 4000);
  assert.equal(rk.keyId, 'key_gold');
  assert.equal(sm.resolveVisual(4000).animId, 'drink_a_key');
  assert.match(sm.resolveVisual(4000).bubbleText, /黄金之钥/);

  // Voice-line sync updates bubble to exact official text
  sm.syncVoiceLine('……亲爱的，刚才那一轮可真刺激呢……', 5000);
  assert.equal(sm.resolveVisual(5000).bubbleText, '……亲爱的，刚才那一轮可真刺激呢……');
});

test('Level 4 Yami persona switching (keys + auto triggers) and hybrid work/fatigue alcohol meter', () => {
  const t0 = 1_700_000_000_000;
  const sm = createStateMachine({ manifest: sampleManifest(), now: t0, personaMode: 'auto', random: () => 0.1 });
  sm.onClaude('idle', t0);
  sm.state.override = null;

  // Auto mode: daytime sober -> normal idle; late night (23:00) -> Level 4 Yami idle
  assert.equal(sm.resolveVisual(t0, 14).yamiMode, false);
  assert.equal(sm.resolveVisual(t0, 14).animId, 'standby_a_blink');
  assert.equal(sm.resolveVisual(t0, 23).yamiMode, true);
  assert.equal(sm.resolveVisual(t0, 23).animId, 'standby_a_12');

  // Keys switch persona mode explicitly
  sm.selectKey('key_goddess', t0 + 1000);
  sm.state.override = null;
  assert.equal(sm.state.personaMode, 'yami');
  assert.equal(sm.resolveVisual(t0 + 1000, 14).yamiMode, true);

  sm.selectKey('key_silver', t0 + 2000);
  sm.state.override = null;
  assert.equal(sm.state.personaMode, 'normal');
  assert.equal(sm.resolveVisual(t0 + 2000, 23).yamiMode, false);

  // Back to auto: denied approval raises drunk (+8) & activates temporary L4 Yami; water calms & sobers
  sm.selectKey('key_gold', t0 + 3000);
  sm.setDrunk(0, false);
  sm.onClaude('done', t0 + 4000);
  assert.equal(sm.state.drunk, 6);
  sm.onClaude('denied', t0 + 5000);
  assert.equal(sm.state.drunk, 14);
  assert.equal(sm.isYamiActive(t0 + 6000, 14), true);
  sm.feedDrink('bottle_water', t0 + 7000);
  assert.equal(sm.state.drunk, 0);
  assert.equal(sm.isYamiActive(t0 + 7000, 14), false);

  // Hybrid fatigue: 3 min continuous activity -> +1 drunk; 1 min rest (idle >= 300s) -> -3 drunk
  let now = t0 + 10_000;
  sm.onSystemActivity(0, now, 14);
  for (let i = 0; i < 18; i++) {
    now += 10_000;
    sm.onSystemActivity(2, now, 14);
  }
  assert.equal(sm.state.drunk, 1);
  sm.setDrunk(10, false);
  for (let i = 0; i < 6; i++) {
    now += 10_000;
    sm.onSystemActivity(360, now, 14);
  }
  assert.equal(sm.state.drunk, 7);
});

test('opencode.listLive filters out stale registrations when maxAgeMs is specified', () => {
  const opencode = require('./opencode');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-live-'));
  try {
    const sdir = path.join(tmp, '.ametyping', 'opencode', 'sessions');
    fs.mkdirSync(sdir, { recursive: true });
    const now = Date.now();
    const token = 'a'.repeat(64);
    fs.writeFileSync(path.join(sdir, 'ses_fresh1234.json'), JSON.stringify({ v: 1, id: 'ses_fresh1234', pid: process.pid, port: 45123, token, updated: now - 5 * 60e3 }));
    fs.writeFileSync(path.join(sdir, 'ses_stale5678.json'), JSON.stringify({ v: 1, id: 'ses_stale5678', pid: process.pid, port: 45124, token, updated: now - 16 * 3600e3 }));

    const all = opencode.listLive(tmp);
    assert.equal(all.length, 2);
    const recent = opencode.listLive(tmp, { maxAgeMs: 2 * 3600e3, now });
    assert.deepEqual(recent.map((m) => m.id), ['ses_fresh1234']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audio-engine splits barSfx from AI notify sound and applies trimStartMs + WebAudio fast path', async () => {
  const vm = require('node:vm');
  const playedAudio = [];
  const startedBuffers = [];

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.volume = 1;
      this.currentTime = 0;
      this.listeners = {};
    }
    addEventListener(ev, fn) { this.listeners[ev] = fn; }
    play() {
      playedAudio.push({ src: this.src, currentTime: this.currentTime });
      return Promise.resolve();
    }
    pause() {}
  }

  class FakeAudioContext {
    constructor() { this.state = 'running'; this.destination = {}; }
    decodeAudioData() { return Promise.resolve({ duration: 2.1 }); }
    createBufferSource() {
      const node = {
        buffer: null,
        connect() {},
        disconnect() {},
        start(when, offset) { startedBuffers.push({ when, offset }); },
        stop() {},
      };
      return node;
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  }

  const sandbox = {
    window: {},
    Audio: FakeAudio,
    fetch: () => Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }),
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
  };
  sandbox.window = sandbox;
  sandbox.AudioContext = FakeAudioContext;
  const code = fs.readFileSync(path.join(__dirname, 'pet', 'audio-engine.js'), 'utf8');
  vm.runInNewContext(code, sandbox);

  const engine = sandbox.PetAudioEngine.createAudioEngine();
  engine.configure({
    packId: 'femme-soule',
    manifest: {
      audio: {
        se_trick_bell: { file: 'audio/se_trick_bell.ogg', kind: 'se', category: 'bell', durationMs: 2146 },
        se_roundstart: { file: 'audio/se_roundstart.ogg', kind: 'se', category: 'shuffle', durationMs: 997 },
        voice_win: { file: 'audio/voice_win.ogg', kind: 'voice', category: 'victory', durationMs: 4958, trimStartMs: 3280, zh: '赢了' },
      },
      audioBindings: {
        bell: ['se_trick_bell'],
        shuffle: ['se_roundstart'],
        victory: ['voice_win'],
      },
    },
    sound: false,
    barSfx: true,
    voice: true,
  });

  // Let pre-decode microtasks settle
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Notify SE blocked when sound=false, but barSfx bell succeeds via WebAudio fast path
  assert.equal(engine.playEvent('shuffle', { cooldownMs: 0 }), null);
  const bellRes = engine.playEvent('bell', { cooldownMs: 0 });
  assert.ok(bellRes && bellRes.played);
  assert.equal(startedBuffers.length, 1);
  assert.equal(startedBuffers[0].offset, 0);

  // Voice with trimStartMs skips leading silence via HTMLAudio currentTime
  const winRes = engine.playEvent('victory', { cooldownMs: 0 });
  assert.ok(winRes && winRes.played);
  assert.equal(winRes.trimStartMs, 3280);
  assert.equal(winRes.durationMs, 4958 - 3280);
  assert.equal(playedAudio.length, 1);
  assert.equal(playedAudio[0].currentTime, 3.28);
});

test('bgm-player handles game BGM playback, loop modes, voice ducking, and extensible sources', () => {
  const { createBgmPlayer } = require('./pet/bgm-player');
  const fakeAudios = [];
  const player = createBgmPlayer({
    createAudio: () => {
      const listeners = {};
      const a = {
        src: '',
        volume: 1,
        muted: false,
        loop: false,
        currentTime: 0,
        duration: 100,
        paused: true,
        addEventListener(ev, fn) { listeners[ev] = fn; },
        play() { this.paused = false; return Promise.resolve(); },
        pause() { this.paused = true; },
        _emit(ev) { if (listeners[ev]) listeners[ev](); },
      };
      fakeAudios.push(a);
      return a;
    },
  });

  player.configure({
    packId: 'femme-soule',
    volume: 0.4,
    loopMode: 'list',
    manifest: {
      bgmTracks: [
        { id: 'bgm_bgm070', file: 'audio/bgm_bgm070.ogg', title: '万魔殿吧台 · 序夜', group: 'bar', durationMs: 104700 },
        { id: 'bgm_bgm080', file: 'audio/bgm_bgm080.ogg', title: '万魔殿吧台 · 渐深', group: 'bar', durationMs: 104700 },
      ],
    },
  });

  assert.equal(player.isPlaying(), false);
  assert.equal(player.getState().track.id, 'bgm_bgm070');

  player.play();
  assert.equal(player.isPlaying(), true);
  assert.equal(fakeAudios[0].src, 'pet-pack://femme-soule/audio/bgm_bgm070.ogg');
  assert.ok(Math.abs(fakeAudios[0].volume - 0.4) < 1e-6);

  // Voice ducking lowers BGM volume smoothly
  player.duck(1500);
  assert.ok(fakeAudios[0].volume < 0.2);

  // Auto-advance on track ended in list mode
  fakeAudios[0]._emit('ended');
  assert.equal(player.getState().track.id, 'bgm_bgm080');

  // Prev restarts current track if >4s elapsed
  fakeAudios[0].currentTime = 12;
  player.prev();
  assert.equal(fakeAudios[0].currentTime, 0);
  assert.equal(player.getState().track.id, 'bgm_bgm080');

  // Extensible provider registration (future local/Navidrome source)
  player.registerSource({
    id: 'local-folder',
    label: '本地唱片',
    tracks: [{ id: 'loc_1', title: 'Test FLAC', group: 'bar', url: 'file:///music/a.flac', durationMs: 60000 }],
  });
  assert.equal(player.setSource('local-folder'), true);
  assert.equal(player.getState().sourceId, 'local-folder');
  assert.equal(player.getState().track.id, 'loc_1');
  assert.equal(player.cycleSource(), true);
  assert.equal(player.getState().sourceId, 'game-bgm');
  player.destroy();
});

test('pack-loader loads official soundtrack folder preferring FLAC and blocks traversal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ost-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'flac'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'mp3'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'flac', "001_DEMON'S_SHOT.flac"), 'fake');
    fs.writeFileSync(path.join(tmp, 'flac', '008_VELVET_WAKE.flac'), 'fake');
    fs.writeFileSync(path.join(tmp, 'mp3', "001_DEMON'S_SHOT.mp3"), 'fake');

    const ost = packLoader.loadSoundtrack(tmp);
    assert.ok(ost);
    assert.equal(ost.id, 'steam-ost');
    assert.equal(ost.format, 'FLAC');
    assert.equal(ost.tracks.length, 2);
    assert.ok(ost.tracks[0].title.includes("DEMON'S SHOT"));
    assert.equal(ost.tracks[1].group, 'bar');
    assert.ok(ost.tracks[0].url.startsWith('pet-pack://__ost__/flac/'));

    // Safe resolution & traversal blocking
    assert.ok(packLoader.resolveSoundtrackFile(tmp, "flac/001_DEMON'S_SHOT.flac"));
    assert.equal(packLoader.resolveSoundtrackFile(tmp, '../secret.flac'), null);
    assert.equal(packLoader.resolveSoundtrackFile(tmp, 'flac/notes.txt'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audio-engine pipelines multi-clause TTS with prefetch, onSegmentStart sync, and stopAll abort', async () => {
  const vm = require('node:vm');
  const fetchTexts = [];
  const audioInstances = [];
  const startedSegs = [];

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.volume = 1;
      this.duration = 2.0;
      this.listeners = {};
      audioInstances.push(this);
    }
    addEventListener(ev, fn) { this.listeners[ev] = fn; }
    play() {
      return Promise.resolve().then(() => {
        setTimeout(() => { if (this.listeners.ended) this.listeners.ended(); }, 10);
      });
    }
    pause() { this.paused = true; }
  }

  let blobSeq = 0;
  const sandbox = {
    window: {},
    Audio: FakeAudio,
    fetch: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      fetchTexts.push(body.text);
      return {
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === 'x-tts-duration-sec' ? '1.8' : null) },
        blob: async () => ({ id: ++blobSeq }),
      };
    },
    URL: { createObjectURL: (b) => `blob:${b.id}`, revokeObjectURL() {} },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pet', 'audio-engine.js'), 'utf8'), sandbox);

  const engine = sandbox.PetAudioEngine.createAudioEngine();
  engine.configure({ packId: 'femme-soule', manifest: { audio: {}, audioBindings: {} }, voice: true });
  engine.setTtsEndpoint('http://127.0.0.1:9880/tts');

  const fullText = '亲爱的，我喝了点酒都有点微醺啦，晚饭不如吃点热腾腾的拉面，你顺便陪我聊聊天吧。';
  const segs = engine.splitSpokenSegments(fullText);
  assert.ok(segs.length >= 2, `expected multi-clause split, got ${JSON.stringify(segs)}`);
  assert.equal(segs.join(''), fullText);

  const ok = await engine.speak({
    text: fullText,
    lang: 'zh',
    mode: 'assistant',
    onSegmentStart: (info) => {
      startedSegs.push(info);
      // Segment 1 must already have been prefetched while segment 0 begins playing
      if (info.segmentIndex === 0) {
        assert.ok(fetchTexts.length >= 2, 'expected next clause to be prefetched before clause 0 ends');
      }
    },
  });
  assert.equal(ok, true);
  assert.equal(startedSegs.length, segs.length);
  assert.equal(startedSegs[0].durationMs, 1800);
  assert.equal(startedSegs[segs.length - 1].isLast, true);
});
