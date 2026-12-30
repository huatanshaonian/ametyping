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
      standby_a_02: { file: 'anims/standby_a_02.webm', durationMs: 2000, loop: true },
      standby_a_09: { file: 'anims/standby_a_09.webm', durationMs: 2000, loop: true },
      standby_a_10: { file: 'anims/standby_a_10.webm', durationMs: 2000, loop: true },
      standby_a_12: { file: 'anims/standby_a_12.webm', durationMs: 2000, loop: true },
      standby_a_14: { file: 'anims/standby_a_14.webm', durationMs: 2000, loop: true },
      standby_a_closed: { file: 'anims/standby_a_closed.webm', durationMs: 2000, loop: true },
      standby_b_01: { file: 'anims/standby_b_01.webm', durationMs: 1000, loop: true },
      standby_c_01: { file: 'anims/standby_c_01.webm', durationMs: 250, loop: true },
      standby_c_03: { file: 'anims/standby_c_03.webm', durationMs: 250, loop: true },
      standby_c_07: { file: 'anims/standby_c_07.webm', durationMs: 1000, loop: true },
      doze_nod: { file: 'anims/doze_nod.webm', durationMs: 2000, loop: true },
      doze_table: { file: 'anims/doze_table.webm', durationMs: 2000, loop: true },
      shuffle_b: { file: 'anims/shuffle_b.webm', durationMs: 958, loop: false },
      proposal_a: { file: 'anims/proposal_a.webm', durationMs: 584, loop: true },
      proposal_accepted_a: { file: 'anims/proposal_accepted_a.webm', durationMs: 333, loop: false },
      cheers_a: { file: 'anims/cheers_a.webm', durationMs: 1000, loop: false },
      cheers_a_still: { file: 'anims/cheers_a_still.webm', durationMs: 250, loop: true },
      drink_a_01: { file: 'anims/drink_a_01.webm', durationMs: 2000, loop: false },
      drink_a_02: { file: 'anims/drink_a_02.webm', durationMs: 2200, loop: false },
      drink_b_01: { file: 'anims/drink_b_01.webm', durationMs: 2625, loop: false },
      drink_a_key: { file: 'anims/drink_a_key.webm', durationMs: 2400, loop: false },
      puke_03: { file: 'anims/puke_03.webm', durationMs: 1000, loop: false },
      puke_04: { file: 'anims/puke_04.webm', durationMs: 4959, loop: false },
      puke_05: { file: 'anims/puke_05.webm', durationMs: 1000, loop: false },
      puke_06: { file: 'anims/puke_06.webm', durationMs: 5500, loop: false },
      victory_b: { file: 'anims/victory_b.webm', durationMs: 500, loop: true },
      result_a_02: { file: 'anims/result_a_02.webm', durationMs: 542, loop: false },
      player_coin_toss: { file: 'anims/player_coin_toss.webm', durationMs: 1250, loop: false },
    },
    bindings: {
      welcome: 'bow',
      idleA: ['standby_a_blink', 'standby_a_01'],
      idleYami: ['standby_a_12', 'standby_a_10'],
      idleB: ['standby_b_01'],
      idleC: ['standby_c_03', 'standby_c_01', 'standby_c_07'],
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
      puke: ['puke_03', 'puke_05'],
      pukeFall: ['puke_04'],
      pukeYami: ['puke_06'],
      pukeRecover: ['standby_c_03'],
      drag: ['standby_a_14'],
      sleep: ['doze_nod', 'doze_table'],
      selfDrink: ['cheers_a_still', 'drink_a_01', 'drink_b_01'],
      musicChill: ['standby_a_closed'],
      selfThink: ['standby_a_09', 'standby_a_02'],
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

  // Advance through the 3-stage puke queue (puke_03 -> puke_05 waterfall -> standby_c_03 recover -> reset drunk to 0)
  sm.tick(t0 + 74_000, 14);
  assert.equal(sm.resolveVisual(t0 + 74_000).animId, 'puke_05');
  sm.tick(t0 + 77_000, 14);
  assert.equal(sm.resolveVisual(t0 + 77_000).animId, 'standby_c_03');
  sm.tick(t0 + 80_500, 14);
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

  // Daytime (14:00) 5 min idle must NOT force permanent sleep
  sm.onClaude('idle', t0 + 90_000);
  sm.state.override = null;
  sm.tick(t0 + 90_000 + 5 * 60 * 1000, 14);
  assert.equal(sm.state.sleeping, false);

  // Late-night (01:30) 2-stage sleep: 5 min -> doze_nod, 12 min (or drunk >= 50) -> doze_table
  sm.onClaude('idle', t0 + 500_000);
  sm.state.override = null;
  sm.setDrunk(0, false);
  const tNod = t0 + 500_000 + 6 * 60 * 1000;
  sm.tick(tNod, 1.5);
  assert.equal(sm.resolveVisual(tNod, 1.5).isSleeping, true);
  assert.equal(sm.resolveVisual(tNod, 1.5).animId, 'doze_nod');

  sm.setDrunk(50, false);
  assert.equal(sm.resolveVisual(tNod, 1.5).animId, 'doze_table');

  sm.setDrunk(0, false);
  const tDeep = t0 + 500_000 + 14 * 60 * 1000;
  sm.tick(tDeep, 1.5);
  assert.equal(sm.resolveVisual(tDeep, 1.5).isSleeping, true);
  assert.equal(sm.resolveVisual(tDeep, 1.5).animId, 'doze_table');
});

test('panel slots carry up to three sessions for the glasses', () => {
  const sm = createStateMachine({ manifest: sampleManifest(), now: 1 });
  sm.onPanel({ collapsed: false, unread: 0, waiting: true, n: 4, slots: [
    { id: 'a', label: 'one', state: 'thinking' },
    { id: 'b', label: 'two', state: 'waiting', asking: true },
    { id: 'c', label: 'three', state: 'waiting', asking: false, replyWaiting: true },
    { id: 'd', label: 'four', state: 'idle' },
  ] });
  const slots = sm.resolveVisual(1).panel.slots;
  assert.equal(slots.length, 3);
  assert.deepEqual(slots.map((s) => s.id), ['a', 'b', 'c']);
  assert.equal(slots[1].asking, true);
  assert.equal(slots[2].asking, false);
  assert.equal(slots[2].replyWaiting, true);
  // Verify bar-glasses slotKind distinguishes waiting (pink ?) vs reply (mint ...)
  const vm = require('vm');
  const barWin = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pet/bar-glasses.js'), 'utf8'), { window: barWin });
  assert.equal(barWin.PetBarGlasses.slotKind(slots[0]), 'working');
  assert.equal(barWin.PetBarGlasses.slotKind(slots[1]), 'waiting');
  assert.equal(barWin.PetBarGlasses.slotKind(slots[2]), 'reply');
  assert.equal(barWin.PetBarGlasses.slotKind(null), 'empty');
  // Verify main-gestures sortBarSlots pins actionable sessions ahead of newer working/done/idle ones
  const { sortBarSlots } = require('./main-gestures');
  const sorted = sortBarSlots([
    { id: 'idle-new', state: 'idle', last: 9000 },
    { id: 'done-new', state: 'done', last: 8000 },
    { id: 'work-new', state: 'thinking', last: 7000 },
    { id: 'reply-old', state: 'waiting', asking: false, replyWaiting: true, last: 2000 },
    { id: 'confirm-oldest', state: 'waiting', asking: true, last: 1000 },
    { id: 'reply-newer', state: 'waiting', asking: false, replyWaiting: true, last: 3000 },
  ]);
  assert.deepEqual(
    sorted.map((s) => s.id),
    ['confirm-oldest', 'reply-newer', 'reply-old', 'work-new', 'done-new', 'idle-new'],
  );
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

test('4-bucket dynamic drunk curve: work rises, relax falls, game 2-phase (40m) with 10m cooldown, neutral holds', () => {
  const t0 = 1_700_000_000_000;
  const sm = createStateMachine({ manifest: sampleManifest(), now: t0, random: () => 0.5 });
  let now = t0;
  const step = (n, idleSec, hour, activity) => {
    for (let i = 0; i < n; i++) {
      now += 10_000;
      sm.onSystemActivity(idleSec, now, hour, activity);
    }
  };

  // Work daytime: 3 min -> +1; late night (23:30): 2 min -> +1
  step(18, 2, 14, { category: 'work', mediaPlaying: false, label: 'VSCode' });
  assert.equal(sm.state.drunk, 1);
  step(12, 2, 23.5, { category: 'work', mediaPlaying: false, label: 'VSCode' });
  assert.equal(sm.state.drunk, 2);

  // Neutral holds steady
  step(30, 2, 14, { category: 'neutral', mediaPlaying: false, label: 'Explorer' });
  assert.equal(sm.state.drunk, 2);

  // Relax: -1 per 2 min down to 0
  sm.setDrunk(10, false);
  step(24, 2, 14, { category: 'relax', mediaPlaying: true, label: 'Bilibili' }); // 4 min -> -2
  assert.equal(sm.state.drunk, 8);
  assert.equal(sm.state.mediaPlaying, true);

  // Game phase 1 (<= 40 min): de-stresses (-1 per 2 min); phase 2 (> 40 min): fatigues (+1 per 3 min)
  sm.setDrunk(30, false);
  step(240, 2, 14, { category: 'game', mediaPlaying: false, label: 'Game' }); // 40 min -> -20
  assert.equal(sm.state.drunk, 10);
  assert.equal(sm.state.gameContinuousMs, 40 * 60 * 1000);
  step(18, 2, 14, { category: 'game', mediaPlaying: false, label: 'Game' }); // +3 min past 40m -> +1
  assert.equal(sm.state.drunk, 11);

  // 10 min away resets gameContinuousMs -> resuming game de-stresses again
  step(60, 360, 14, { category: 'away', mediaPlaying: false, label: '' }); // 10 min away
  assert.equal(sm.state.gameContinuousMs, 0);
  sm.setDrunk(10, false);
  step(12, 2, 14, { category: 'game', mediaPlaying: false, label: 'Game' }); // 2 min -> -1
  assert.equal(sm.state.drunk, 9);
});

test('autonomous bar life: self_drink (cap 75), self_shuffle, self_coin, music_chill, and daytime day_nap', () => {
  const t0 = 1_700_000_000_000;
  const mk = (rVal, extra = {}) => {
    const sm = createStateMachine({ manifest: sampleManifest(), now: t0, random: () => rVal, ...extra });
    sm.onClaude('idle', t0);
    sm.state.override = null;
    return sm;
  };

  // 1. self_drink (tier A -> drink_a_01, tier B -> drink_b_01, capped at 75 & never pukes, uses 'selfDrink' + syncVoice)
  const smDrinkA = mk(0.1);
  smDrinkA.setDrunk(10, false);
  const tActA = smDrinkA.state.nextAutoActionAt + 10;
  smDrinkA.tick(tActA, 14);
  assert.equal(smDrinkA.resolveVisual(tActA, 14).animId, 'cheers_a_still');
  assert.equal(smDrinkA.state.drunk, 13);
  const rSelfA = smDrinkA.tick(tActA + 950, 14);
  assert.equal(rSelfA.audioEvent, 'selfDrink');
  assert.equal(rSelfA.syncVoice, true);
  assert.equal(smDrinkA.resolveVisual(tActA + 950, 14).animId, 'drink_a_01');

  const smDrink = mk(0.1);
  smDrink.setDrunk(74, false);
  const tAct = smDrink.state.nextAutoActionAt + 10;
  smDrink.tick(tAct, 14);
  assert.equal(smDrink.resolveVisual(tAct, 14).animId, 'cheers_a_still');
  assert.equal(smDrink.state.drunk, 75);
  const tDrink2 = smDrink.tick(tAct + 950, 14);
  assert.equal(tDrink2.audioEvent, 'selfDrink');
  assert.equal(tDrink2.syncVoice, true);
  assert.equal(smDrink.resolveVisual(tAct + 950, 14).animId, 'drink_b_01');
  // Already >= 75 stays untouched
  smDrink.setDrunk(82, false);
  smDrink.state.override = null;
  smDrink.tick(smDrink.state.nextAutoActionAt + 10, 14);
  assert.equal(smDrink.state.drunk, 82);

  // 1b. self_murmur -> triggers 'murmur' with syncVoice
  const smMur = mk(0.45);
  const tMur = smMur.state.nextAutoActionAt + 10;
  const rMur = smMur.tick(tMur, 14);
  assert.equal(rMur.audioEvent, 'murmur');
  assert.equal(rMur.syncVoice, true);
  assert.equal(smMur.resolveVisual(tMur, 14).moodTag, 'self-murmur');

  // 2. self_shuffle -> shuffle_b ('shuffle' audio) -> standby_a_09
  const smShuf = mk(0.70);
  const tShuf = smShuf.state.nextAutoActionAt + 10;
  const rShuf = smShuf.tick(tShuf, 14);
  assert.equal(rShuf.audioEvent, 'shuffle');
  assert.equal(smShuf.resolveVisual(tShuf, 14).animId, 'shuffle_b');
  smShuf.tick(tShuf + 1250, 14);
  assert.equal(smShuf.resolveVisual(tShuf + 1250, 14).animId, 'standby_a_09');

  // 3. self_coin -> returns autonomousAction: 'coin'
  const smCoin = mk(0.9);
  const rCoin = smCoin.tick(smCoin.state.nextAutoActionAt + 10, 14);
  assert.equal(rCoin.autonomousAction, 'coin');

  // 4. music_chill when mediaPlaying is true
  const smMusic = mk(0.1);
  smMusic.setMediaPlaying(true);
  const tMus = smMusic.state.nextAutoActionAt + 10;
  smMusic.tick(tMus, 14);
  assert.equal(smMusic.resolveVisual(tMus, 14).animId, 'standby_a_closed');
  assert.equal(smMusic.resolveVisual(tMus, 14).moodTag, 'music-chill');

  // 5. day_nap after >= 15 min daytime idle sets isSleeping: true, then auto-wakes on expiry
  const smNap = mk(0.05);
  const tNap = t0 + 16 * 60 * 1000;
  smNap.tick(tNap, 14);
  assert.equal(smNap.state.sleeping, false);
  assert.equal(smNap.resolveVisual(tNap, 14).isSleeping, true);
  assert.equal(smNap.resolveVisual(tNap, 14).animId, 'doze_nod');
  const tWake = smNap.state.override.until + 10;
  smNap.state.nextAutoActionAt = tWake + 60_000;
  smNap.tick(tWake, 14);
  assert.equal(smNap.resolveVisual(tWake, 14).isSleeping, false);
});

test('audio-engine enforces single-channel voice mutex across native Ogg voices and TTS while preserving SE', async () => {
  const vm = require('node:vm');
  const instances = [];

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.volume = 1;
      this.paused = false;
      this.listeners = {};
      instances.push(this);
    }
    addEventListener(ev, fn) { this.listeners[ev] = fn; }
    play() { return Promise.resolve(); }
    pause() { this.paused = true; }
  }

  let blobId = 0;
  const sandbox = {
    window: {},
    Audio: FakeAudio,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({
      ok: true,
      headers: { get: () => '2.0' },
      blob: async () => ({ id: ++blobId }),
    }),
    URL: { createObjectURL: (b) => `blob:tts-${b.id}`, revokeObjectURL() {} },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pet', 'audio-engine.js'), 'utf8'), sandbox);

  const engine = sandbox.PetAudioEngine.createAudioEngine();
  engine.configure({
    packId: 'femme-soule',
    manifest: {
      audio: {
        v1: { file: 'audio/v1.ogg', kind: 'voice', category: 'chat', durationMs: 3000 },
        v2: { file: 'audio/v2.ogg', kind: 'voice', category: 'cheers', durationMs: 3000 },
        se1: { file: 'audio/bell.ogg', kind: 'se', category: 'bell', durationMs: 800 },
      },
      audioBindings: { chat: ['v1'], cheers: ['v2'], bell: ['se1'] },
    },
    sound: true,
    barSfx: true,
    voice: true,
  });
  engine.setTtsEndpoint('http://127.0.0.1:9880/tts');

  // 1) SE + Voice1 can play together, skipIfBusy yields while Voice1 is speaking,
  //    then interrupt triggers soft fade-out on Voice1 + short breath gap before Voice2 starts (without killing SE!)
  engine.playEvent('bell', { cooldownMs: 0 });
  engine.playEvent('chat', { cooldownMs: 0 });
  const seAudio = instances[0];
  const v1Audio = instances[1];
  assert.equal(seAudio.paused, false);
  assert.equal(v1Audio.paused, false);
  assert.equal(engine.playEvent('cheers', { cooldownMs: 0, voicePolicy: 'skipIfBusy' }), null);

  engine.playEvent('cheers', { cooldownMs: 0, fadeMs: 48, breathMs: 30 });
  assert.equal(seAudio.paused, false, 'short SE must NOT be killed by voice mutex');
  // Wait for breath gap + soft fade-out to complete
  await new Promise((r) => setTimeout(r, 110));
  const v2Audio = instances[2];
  assert.ok(v2Audio, 'voice #2 should start after natural breath gap');
  assert.equal(v1Audio.paused, true, 'voice #1 must smoothly fade out and pause');
  assert.ok(v1Audio.volume <= 0.01, 'voice #1 volume should ramp down to 0');
  assert.equal(v2Audio.paused, false);

  // 2) Starting TTS speak() softly fades out active native voice #2
  const speakP = engine.speak({ text: '嘻嘻，Darling〜', lang: 'zh', mode: 'assistant' });
  await new Promise((r) => setTimeout(r, 170));
  assert.equal(v2Audio.paused, true, 'native voice #2 must fade out when TTS starts');
  const tts1 = instances[3];
  assert.ok(tts1 && tts1.src.startsWith('blob:tts-'));
  assert.equal(tts1.paused, false);

  // 3) Starting another voice while TTS is playing smoothly aborts TTS
  engine.playEvent('chat', { cooldownMs: 0, fadeMs: 48, breathMs: 25 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(tts1.paused, true, 'active TTS must fade out and pause when a new voice triggers');
  await speakP;
});

test('audio-engine shuffle-bag visits every item per cycle and never repeats consecutively across refills', () => {
  const { createAudioEngine } = require('./pet/audio-engine');
  let seed = 42;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  const engine = createAudioEngine({ random: rng });
  const pool = ['a', 'b', 'c', 'd', 'e'];
  const picks = [];
  for (let i = 0; i < 25; i++) picks.push(engine.pickFromBag('chat|A', pool));

  // Every 5-item cycle must be an exact permutation of pool
  for (let c = 0; c < 5; c++) {
    assert.deepEqual([...picks.slice(c * 5, c * 5 + 5)].sort(), pool);
  }
  // Zero consecutive duplicates even across cycle boundaries
  for (let i = 1; i < picks.length; i++) {
    assert.notEqual(picks[i], picks[i - 1], `consecutive duplicate at index ${i}: ${picks[i]}`);
  }
});

test('puke timelines align cues with collapse (puke_04) & Level 4 overkill (puke_06), plus extendOverrideForAudio & keySwitch', () => {
  const t0 = 1_700_000_000_000;

  // 1. Level 4 Yami mode triggers puke_06 with timed pukeYami cue at 2500ms -> standby_c_03 pukeEnd
  const smYami = createStateMachine({ manifest: sampleManifest(), now: t0, personaMode: 'yami', random: () => 0.8 });
  smYami.setDrunk(85, false);
  const rYami = smYami.feedDrink('bottle_hellspiritus', t0);
  assert.equal(rYami.puke, true);
  assert.equal(rYami.audioEvent, 'pukeYamiStart');
  assert.equal(smYami.resolveVisual(t0, 14).animId, 'puke_06');
  assert.equal(smYami.tick(t0 + 2000, 14).audioEvent, '');
  const cueYami = smYami.tick(t0 + 2550, 14);
  assert.equal(cueYami.audioEvent, 'pukeYami');
  assert.equal(cueYami.syncVoice, true);
  assert.equal(smYami.resolveVisual(t0 + 2550, 14).animId, 'puke_06', 'puke_06 must stay continuous when cue fires');
  const recYami = smYami.tick(t0 + 5600, 14);
  assert.equal(recYami.audioEvent, 'pukeEnd');
  assert.equal(smYami.resolveVisual(t0 + 5600, 14).animId, 'standby_c_03');
  smYami.tick(t0 + 8500, 14);
  assert.equal(smYami.state.drunk, 0);

  // 2. Normal mode 30% collapse variant triggers puke_04 with timed pukeFall cue at 3150ms
  const smFall = createStateMachine({ manifest: sampleManifest(), now: t0, personaMode: 'normal', random: () => 0.1 });
  smFall.setDrunk(85, false);
  const rFall = smFall.feedDrink('bottle_hellspiritus', t0);
  assert.equal(rFall.audioEvent, 'pukeStart');
  assert.equal(smFall.resolveVisual(t0, 14).animId, 'puke_04');
  assert.equal(smFall.tick(t0 + 2800, 14).audioEvent, '');
  const cueFall = smFall.tick(t0 + 3200, 14);
  assert.equal(cueFall.audioEvent, 'pukeFall');
  assert.equal(smFall.resolveVisual(t0 + 3200, 14).animId, 'puke_04');

  // 3. extendOverrideForAudio prevents cheers_a (1000ms) from cutting off a 2200ms cheers voice
  const smCh = createStateMachine({ manifest: sampleManifest(), now: t0, personaMode: 'normal', random: () => 0.8 });
  smCh.feedDrink('bottle_hellmouth', t0);
  const beforeUntil = smCh.state.override.until;
  assert.equal(smCh.extendOverrideForAudio('cheers', 2200, t0), true);
  assert.ok(smCh.state.override.until >= t0 + 2300 && smCh.state.override.until > beforeUntil);

  // 4. selectKey uses keySwitch audioEvent (not click)
  const rKey = smCh.selectKey('key_goddess', t0 + 5000);
  assert.equal(rKey.audioEvent, 'keySwitch');
});

test('live femme-soule manifest removes standby_c_04 from idleC and balances B/C voice pools', () => {
  const mPath = 'D:/ametyping-pet-packs/femme-soule/manifest.json';
  if (!fs.existsSync(mPath)) return;
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  assert.ok(!m.bindings.idleC.includes('standby_c_04'), 'Level 4 abstract silhouette must not loop in regular idleC');
  assert.ok(!m.audioBindings.drinkWeak.includes('custom_selfdrink_01'), 'self-drink line must not leak into drinkWeak');
  assert.ok(m.audioBindings.selfDrink.includes('custom_selfdrink_01'));
  assert.ok(m.audioBindings.murmur.includes('voice_bar_talk_challenge_101_000'));
  assert.ok(!m.audioBindings.puke.includes('se_level4_overkill_puke_se'), 'overkill SFX belongs only in pukeYami');
  assert.ok(m.audioBindings.pukeYami.includes('se_level4_overkill_puke_se'));
  // B-tier (10 <= phase <= 30) must have real coverage in drinkWeak, proposal, and chat
  const inTierB = (ev) => (m.audioBindings[ev] || []).filter((id) => {
    const e = m.audio[id];
    return e && e.kind === 'voice' && typeof e.phase === 'number' && e.phase >= 10 && e.phase <= 30;
  }).length;
  assert.ok(inTierB('drinkWeak') >= 2, 'drinkWeak needs B-tier voices');
  assert.ok(inTierB('proposal') >= 3, 'proposal needs B-tier voices');
  assert.ok(inTierB('chat') >= 20, 'chat needs rich B-tier voices');
});

test('autoVoiceFreq profiles and volumeScale control autonomous chatter cadence and volume', () => {
  const vm = require('node:vm');
  const t0 = 1_700_000_000_000;

  // 1. State machine frequency profiles: off suppresses self_murmur & selfDrink/musicChill voice; low vs high intervals differ
  const smOff = createStateMachine({ manifest: sampleManifest(), now: t0, autoVoiceFreq: 'off', random: () => 0.1 });
  smOff.onClaude('idle', t0);
  smOff.state.override = null;
  const t1 = smOff.state.nextAutoActionAt + 10;
  smOff.tick(t1, 14);
  assert.equal(smOff.resolveVisual(t1, 14).animId, 'cheers_a_still');
  const r2 = smOff.tick(t1 + 950, 14);
  assert.equal(r2.audioEvent, '', 'off profile must suppress autonomous selfDrink voice');

  const smFreq = createStateMachine({ manifest: sampleManifest(), now: t0, random: () => 0.5 });
  smFreq.setAutoVoiceFreq('low', t0);
  const lowDelta = smFreq.state.nextAutoActionAt - t0;
  assert.ok(lowDelta >= 160_000 && lowDelta <= 280_000, `expected low interval 160-280s, got ${lowDelta}`);
  smFreq.setAutoVoiceFreq('high', t0);
  const highDelta = smFreq.state.nextAutoActionAt - t0;
  assert.ok(highDelta >= 25_000 && highDelta <= 55_000, `expected high interval 25-55s, got ${highDelta}`);

  // 2. Audio engine volumeScale scales volume and supports 0% text-only silent mode
  const audios = [];
  class FakeAudio {
    constructor(src) { this.src = src; this.volume = 1; audios.push(this); }
    addEventListener() {}
    play() { return Promise.resolve(); }
    pause() {}
  }
  const sandbox = { window: {}, Audio: FakeAudio };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pet', 'audio-engine.js'), 'utf8'), sandbox);
  const eng = sandbox.PetAudioEngine.createAudioEngine();
  eng.configure({
    packId: 'femme-soule',
    manifest: {
      audio: { m1: { file: 'audio/m1.ogg', kind: 'voice', category: 'chat', durationMs: 2000, zh: '梵梵梵梵。' } },
      audioBindings: { murmur: ['m1'] },
    },
    voice: true,
    vol: 0.8,
  });

  const silent = eng.playEvent('murmur', { cooldownMs: 0, volumeScale: 0 });
  assert.ok(silent && silent.silentTextOnly === true && silent.played === false && silent.zh === '梵梵梵梵。');
  assert.equal(audios.length, 0, '0% volumeScale must not spawn an Audio element');

  const soft = eng.playEvent('murmur', { cooldownMs: 0, volumeScale: 0.4 });
  assert.ok(soft && soft.played === true);
  assert.equal(audios.length, 1);
  assert.ok(Math.abs(audios[0].volume - 0.32) < 1e-6, `expected 0.8 * 0.4 = 0.32, got ${audios[0].volume}`);
});

test('standby_c_01 head crawl completes full 10.5s cross-screen pass uninterrupted in full & counter modes', () => {
  const vm = require('node:vm');
  const sandbox = { window: {} };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'pet', 'bar-decor.js'), 'utf8'), sandbox);
  const { computeHeadCrawl } = sandbox.PetBarDecor;

  // Full 16:9 mode: sweeps smoothly from +0.62w -> 0 -> -0.62w over 10.5s
  const fullStart = computeHeadCrawl(640, 'full', 0);
  const fullMid = computeHeadCrawl(640, 'full', 5.25);
  const fullEnd = computeHeadCrawl(640, 'full', 10.49);
  assert.ok(fullStart.offsetX > 390 && Math.abs(fullMid.offsetX) < 1 && fullEnd.offsetX < -390);
  assert.equal(fullStart.flipX, false);

  // 1:1 counter mode: also sweeps full right-to-left (+0.44w -> -0.44w) without mid-bar bounce
  const cntStart = computeHeadCrawl(640, 'counter', 0);
  const cntMid = computeHeadCrawl(640, 'counter', 5.25);
  const cntEnd = computeHeadCrawl(640, 'counter', 10.49);
  assert.ok(cntStart.offsetX > 275 && Math.abs(cntMid.offsetX) < 1 && cntEnd.offsetX < -275);
  assert.equal(cntEnd.flipX, false);

  // State machine holds standby_c_01 for full 10.6s and delays nextAutoActionAt past crawl completion
  const t0 = 1_700_000_000_000;
  // idleC in sampleManifest is ['standby_c_03', 'standby_c_01', 'standby_c_07']:
  // First rand() >= 0.65 enters random pick, second rand() in [0.34, 0.66) selects index 1 ('standby_c_01')
  const seq = [0.8, 0.5];
  let k = 0;
  const sm = createStateMachine({ manifest: sampleManifest(), now: t0, random: () => seq[k++ % seq.length] });
  sm.onClaude('idle', t0);
  sm.state.override = null;
  sm.setDrunk(90, false);
  sm.state.nextIdleSwitchAt = t0 + 100;
  sm.state.nextAutoActionAt = t0 + 500;
  sm.tick(t0 + 100, 14);
  assert.equal(sm.resolveVisual(t0 + 100, 14).animId, 'standby_c_01');
  assert.ok(sm.state.nextIdleSwitchAt >= t0 + 10_700, 'crawl must hold full 10.6s');
  assert.ok(sm.state.nextAutoActionAt >= sm.state.nextIdleSwitchAt + 1500, 'autonomous action must not cut off crawl');
});
