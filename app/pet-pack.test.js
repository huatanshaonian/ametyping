'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const packLoader = require('./pet/pack-loader');
const { createStateMachine, drunkTierOf } = require('./pet/state-machine');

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
      standby_a_14: { file: 'anims/standby_a_14.webm', durationMs: 2000, loop: true },
      standby_b_01: { file: 'anims/standby_b_01.webm', durationMs: 1000, loop: true },
      standby_c_01: { file: 'anims/standby_c_01.webm', durationMs: 250, loop: true },
      standby_c_07: { file: 'anims/standby_c_07.webm', durationMs: 1000, loop: true },
      shuffle_b: { file: 'anims/shuffle_b.webm', durationMs: 958, loop: false },
      proposal_a: { file: 'anims/proposal_a.webm', durationMs: 584, loop: true },
      proposal_accepted_a: { file: 'anims/proposal_accepted_a.webm', durationMs: 333, loop: false },
      cheers_a: { file: 'anims/cheers_a.webm', durationMs: 1000, loop: false },
      drink_a_01: { file: 'anims/drink_a_01.webm', durationMs: 2000, loop: false },
      puke_03: { file: 'anims/puke_03.webm', durationMs: 1000, loop: false },
      puke_04: { file: 'anims/puke_04.webm', durationMs: 4959, loop: false },
      victory_b: { file: 'anims/victory_b.webm', durationMs: 500, loop: true },
      result_a_02: { file: 'anims/result_a_02.webm', durationMs: 542, loop: false },
      player_coin_toss: { file: 'anims/player_coin_toss.webm', durationMs: 1250, loop: false },
    },
    bindings: {
      welcome: 'bow',
      idleA: ['standby_a_blink', 'standby_a_01'],
      idleB: ['standby_b_01'],
      idleC: ['standby_c_01', 'standby_c_07'],
      thinking: ['shuffle_b', 'standby_b_01', 'standby_a_09'],
      waiting: ['proposal_a'],
      approved: ['proposal_accepted_a'],
      denied: ['standby_a_10'],
      done: ['victory_b'],
      donePartial: ['result_a_02'],
      drinkA: ['cheers_a', 'drink_a_01'],
      drinkB: ['cheers_a', 'drink_a_01'],
      drinkC: ['cheers_a', 'drink_a_01'],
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

  // Advance through puke queue (puke_03 -> puke_04 -> reset drunk to 0)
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
