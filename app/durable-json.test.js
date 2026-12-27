'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readJsonWithBackup, createDebouncedSaver } = require('./durable-json');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ame-durable-json-'));
}

describe('durable-json: debounced atomic persistence, content dedupe, and BSOD .bak fallback', () => {
  it('coalesces 100 rapid drag/slider saves into 1 disk write and skips unchanged flushes', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'settings.json');
    const state = { x: 0, y: 0, bgmVolume: 0.2 };
    let writes = 0;

    const saver = createDebouncedSaver({
      file,
      getData: () => state,
      delayMs: 40,
      onWrite: () => { writes++; },
    });

    for (let i = 1; i <= 100; i++) {
      state.x = i * 3;
      state.bgmVolume = Math.round((0.2 + i * 0.005) * 100) / 100;
      saver.save();
    }
    assert.equal(writes, 0, 'must not write synchronously during drag burst');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(writes, 1, '100 rapid updates must coalesce into a single disk write');
    assert.deepEqual(readJsonWithBackup(file), { x: 300, y: 0, bgmVolume: 0.7 });

    // 50 identical flushes (e.g. duplicate morning report push on agent reconnect) -> 0 writes
    for (let i = 0; i < 50; i++) saver.flush();
    assert.equal(writes, 1, 'identical content must never rewrite disk');
  });

  it('shortens slow drunk timer on interactive save, never delays fast timer, and falls back to .bak on BSOD NUL corruption', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'settings.json');
    const state = { scale: 1.2, drunk: 10, petMuted: false };
    let writes = 0;

    const saver = createDebouncedSaver({
      file,
      getData: () => state,
      delayMs: 35,
      onWrite: () => { writes++; },
    });
    // Initial write -> establishes primary file
    saver.flush();
    assert.equal(writes, 1);

    // Slow 60s drunk tick scheduled first...
    state.drunk = 11;
    saver.save({ delayMs: 60000 });
    assert.equal(saver.hasPending(), true);

    // ...then user toggles mute (fast 35ms save) -> must shorten timer, NOT wait 60s!
    state.petMuted = true;
    saver.save();
    // Another slow 60s drunk tick arrives right after -> must NOT push the 35ms timer back out to 60s!
    state.drunk = 12;
    saver.save({ delayMs: 60000 });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(writes, 2);
    assert.deepEqual(readJsonWithBackup(file), { scale: 1.2, drunk: 12, petMuted: true });

    // Simulate NTFS BSOD: primary settings.json becomes NUL bytes -> automatically recovers previous healthy .bak!
    fs.writeFileSync(file, Buffer.alloc(1024, 0));
    assert.deepEqual(readJsonWithBackup(file), { scale: 1.2, drunk: 10, petMuted: false });
  });
});
