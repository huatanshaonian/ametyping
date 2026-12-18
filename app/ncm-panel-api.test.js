'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createNcmPanelApi, splitTitleArtist } = require('./ncm-panel-api');

describe('app/ncm-panel-api.js state.title parsing and persistent playlist/daily cache', () => {
  it('splits real ncm-cli state.title ("Song - Artist") cleanly', () => {
    assert.deepEqual(splitTitleArtist('青花难遮双眉，绿叶难衬泪。 - 天使盐'), {
      title: '青花难遮双眉，绿叶难衬泪。',
      artist: '天使盐',
    });
    assert.deepEqual(splitTitleArtist('Solo Track'), { title: 'Solo Track', artist: '' });
  });

  it('parses top-level state.title/position/duration, caches daily/playlists/tracks on disk, and updates liked state', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-ncm-cache-'));
    const cacheFile = path.join(tmp, 'ncm-cache.json');
    try {
      const calls = [];
      let curNow = new Date('2026-12-19T10:00:00+08:00').getTime();
      const execCli = async (args) => {
        calls.push(args.join(' '));
        const key = args.slice(0, 2).join(' ');
        if (key === 'login --check') return { code: 0, stdout: JSON.stringify({ success: true }), stderr: '' };
        if (key === 'state --output') {
          return {
            code: 0,
            stdout: JSON.stringify({
              success: true,
              state: { status: 'playing', title: '青花难遮双眉，绿叶难衬泪。 - 天使盐', position: 42.5, duration: 347.3, volume: 60 },
            }),
            stderr: '',
          };
        }
        if (key === 'recommend daily') {
          return {
            code: 0,
            stdout: JSON.stringify({
              code: 200,
              data: [{ originalId: 101, id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: '峨眉', artists: [{ name: '刘森' }], liked: false }],
            }),
            stderr: '',
          };
        }
        if (key === 'playlist radar') {
          return { code: 0, stdout: JSON.stringify({ code: 200, data: [{ originalId: 201, id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', name: '雷达歌单', trackCount: 30 }] }), stderr: '' };
        }
        if (key === 'song like') return { code: 0, stdout: JSON.stringify({ code: 200, data: true }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ code: 200, data: [] }), stderr: '' };
      };

      const api1 = createNcmPanelApi({ execCli, cacheFile, now: () => curNow });
      const st = await api1.status();
      assert.equal(st.ok, true);
      assert.equal(st.playing, true);
      assert.equal(st.track.title, '青花难遮双眉，绿叶难衬泪。');
      assert.equal(st.track.artist, '天使盐');
      assert.equal(st.positionSec, 42.5);
      assert.equal(st.durationSec, 347.3);

      // First daily hits CLI; second hits memory cache
      const d1 = await api1.daily();
      assert.equal(d1.cached, false);
      assert.equal(d1.tracks.length, 1);
      const beforeCount = calls.length;
      const d2 = await api1.daily();
      assert.equal(d2.cached, true);
      assert.equal(calls.length, beforeCount);

      // Liking track mutates cache immediately
      const lr = await api1.likeTrack(d1.tracks[0], false);
      assert.equal(lr.ok, true);
      assert.equal((await api1.daily()).tracks[0].liked, true);

      // Reload fresh instance from disk cache -> zero CLI calls for daily!
      const calls2 = [];
      const api2 = createNcmPanelApi({ execCli: async (a) => { calls2.push(a.join(' ')); return execCli(a); }, cacheFile, now: () => curNow });
      const dReload = await api2.daily();
      assert.equal(dReload.cached, true);
      assert.equal(dReload.tracks[0].liked, true);
      assert.equal(calls2.length, 0);

      // Force refresh bypasses cache
      const dForce = await api2.daily({ force: true });
      assert.equal(dForce.cached, false);
      assert.equal(calls2.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
