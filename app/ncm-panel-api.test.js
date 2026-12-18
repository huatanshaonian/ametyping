'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createNcmPanelApi, splitTitleArtist, parseLrc, mergeLyrics } = require('./ncm-panel-api');
const { buildOrpheusUrl } = require('./ncm-win-client');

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
        if (key === 'user favorite') {
          return { code: 0, stdout: JSON.stringify({ code: 200, data: { originalId: 301, id: 'cccccccccccccccccccccccccccccccc', name: '我喜欢的音乐', trackCount: 10, specialType: 5 } }), stderr: '' };
        }
        if (key === 'playlist created' || key === 'playlist collected') {
          return { code: 0, stdout: JSON.stringify({ code: 200, data: { records: [] } }), stderr: '' };
        }
        if (key === 'playlist tracks') {
          return { code: 0, stdout: JSON.stringify({ code: 200, data: [{ originalId: 101, id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: '峨眉', artists: [{ name: '刘森' }], liked: true }] }), stderr: '' };
        }
        if (key === 'playlist add') return { code: 0, stdout: JSON.stringify({ code: 200, data: true }), stderr: '' };
        if (key === 'song like') return { code: 0, stdout: JSON.stringify({ code: 200, data: true }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ code: 200, data: [] }), stderr: '' };
      };

      const api1 = createNcmPanelApi({ execCli, cacheFile, now: () => curNow, preferWinClient: false });
      const st = await api1.status();
      assert.equal(st.ok, true);
      assert.equal(st.playing, true);
      assert.equal(st.track.title, '青花难遮双眉，绿叶难衬泪。');
      assert.equal(st.track.artist, '天使盐');
      assert.equal(st.positionSec, 42.5);
      assert.equal(st.durationSec, 347.3);

      // First daily hits CLI; second same-day hits cache; next calendar day auto-refreshes!
      const d1 = await api1.daily();
      assert.equal(d1.cached, false);
      assert.equal(d1.tracks.length, 1);
      const beforeCount = calls.length;
      const d2 = await api1.daily();
      assert.equal(d2.cached, true);
      assert.equal(calls.length, beforeCount);

      // Playlists stay cached forever (even days later) until manual force refresh or write op
      const r1 = await api1.recommendPlaylists();
      assert.equal(r1.cached, false);
      curNow += 26 * 3600 * 1000; // advance to next day
      const r2 = await api1.recommendPlaylists();
      assert.equal(r2.cached, true, 'radar playlists should stay cached until manual refresh');
      const dNextDay = await api1.daily();
      assert.equal(dNextDay.cached, false, 'daily must auto-refresh on first open of a new day');

      // Liking track mutates cache and auto-refreshes myPlaylists + favorite playlist tracks
      const lr = await api1.likeTrack(dNextDay.tracks[0], false);
      assert.equal(lr.ok, true);
      assert.equal(lr.favoritePlaylistId, 'cccccccccccccccccccccccccccccccc');
      assert.equal(Array.isArray(lr.favoriteTracks), true);
      assert.equal((await api1.daily()).tracks[0].liked, true);

      // addToPlaylist auto-refreshes target playlist tracks + myPlaylists
      const ar = await api1.addToPlaylist('cccccccccccccccccccccccccccccccc', dNextDay.tracks[0]);
      assert.equal(ar.ok, true);
      assert.equal(Array.isArray(ar.tracks), true);

      // Reload fresh instance from disk cache -> zero CLI calls for daily & playlists!
      const calls2 = [];
      const api2 = createNcmPanelApi({ execCli: async (a) => { calls2.push(a.join(' ')); return execCli(a); }, cacheFile, now: () => curNow, preferWinClient: false });
      const dReload = await api2.daily();
      assert.equal(dReload.cached, true);
      assert.equal(dReload.tracks[0].liked, true);
      assert.equal((await api2.recommendPlaylists()).cached, true);
      assert.equal(calls2.length, 0);

      // Manual force refresh bypasses cache
      const dForce = await api2.daily({ force: true });
      assert.equal(dForce.cached, false);
      assert.equal(calls2.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefers Windows desktop client (base64 JSON orpheus:// + SMTC) when preferWinClient is true', async () => {
    const songUrl = buildOrpheusUrl('song', '3353911366');
    assert.ok(songUrl.startsWith('orpheus://'));
    assert.deepEqual(
      JSON.parse(Buffer.from(songUrl.slice('orpheus://'.length), 'base64').toString('utf8')),
      { type: 'song', id: '3353911366', cmd: 'play' }
    );
    const plUrl = buildOrpheusUrl('playlist', '17665321836');
    assert.deepEqual(
      JSON.parse(Buffer.from(plUrl.slice('orpheus://'.length), 'base64').toString('utf8')),
      { type: 'playlist', id: '17665321836', cmd: 'play' }
    );

    const opened = [];
    const smtcCalls = [];
    const cliCalls = [];
    let smtcState = { found: true, playing: true, paused: false, app: 'cloudmusic.exe', title: '峨眉', artist: '刘森' };

    const api = createNcmPanelApi({
      preferWinClient: true,
      openExternal: async (u) => { opened.push(u); return true; },
      pollWinMedia: async () => smtcState,
      controlWinMedia: async (cmd) => { smtcCalls.push(cmd); return { ok: true, cmd, msg: `ok:${cmd}` }; },
      execCli: async (args) => {
        cliCalls.push(args.join(' '));
        const key = args.slice(0, 2).join(' ');
        if (key === 'login --check') return { code: 0, stdout: JSON.stringify({ success: true }), stderr: '' };
        if (key === 'search song') {
          return {
            code: 0,
            stdout: JSON.stringify({
              code: 200,
              data: [{ originalId: 999, id: 'dddddddddddddddddddddddddddddddd', name: '夜曲', artists: [{ name: '周杰伦' }] }],
            }),
            stderr: '',
          };
        }
        if (key === 'song like') return { code: 0, stdout: JSON.stringify({ code: 200, data: true }), stderr: '' };
        if (key === 'user favorite') return { code: 0, stdout: JSON.stringify({ code: 200, data: { originalId: 301, id: 'cccccccccccccccccccccccccccccccc', name: '我喜欢的音乐', specialType: 5 } }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ code: 200, data: [] }), stderr: '' };
      },
    });

    // Play song & playlist via orpheus:// without touching ncm-cli play
    const pt = await api.playTrack({ name: '峨眉', artist: '刘森', originalId: '3353911366', encryptedId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' });
    assert.equal(pt.ok, true);
    assert.equal(pt.backend, 'win-client');
    assert.equal(opened[0], songUrl);

    // Status reads SMTC and enriches encryptedId/originalId from lastLaunchedTrack
    const st = await api.status();
    assert.equal(st.ok, true);
    assert.equal(st.backend, 'win-client');
    assert.equal(st.playing, true);
    assert.equal(st.track.title, '峨眉');
    assert.equal(st.track.encryptedId, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');

    const pp = await api.playPlaylist({ name: '雷达', originalId: '17665321836', encryptedId: 'ffffffffffffffffffffffffffffffff' });
    assert.equal(pp.ok, true);
    assert.equal(opened[1], plUrl);
    assert.equal(cliCalls.some((c) => c.startsWith('play ')), false);

    // Transport controls (next/pause) route to silent SMTC; volume/mode/seek/clearQueue/queueNext/download route to orpheus://
    assert.equal((await api.control('next')).ok, true);
    assert.equal((await api.control('pause')).ok, true);
    assert.deepEqual(smtcCalls, ['next', 'pause']);

    const decOrpheus = (u) => JSON.parse(Buffer.from(u.slice('orpheus://'.length), 'base64').toString('utf8'));
    const vr = await api.control('volume', 62);
    assert.equal(vr.ok, true);
    assert.deepEqual(decOrpheus(vr.url), { cmd: 'volume', value: 62 });

    const mr = await api.control('mode', 'random');
    assert.equal(mr.ok, true);
    assert.deepEqual(decOrpheus(mr.url), { cmd: 'mode', value: 'random' });

    const sr1 = await api.control('seek', '+15');
    assert.equal(sr1.ok, true);
    assert.deepEqual(decOrpheus(sr1.url), { cmd: 'seek', value: '+15' });

    const qr = await api.queueNext([{ name: 'A', originalId: '101' }, { name: 'B', originalId: '102' }]);
    assert.equal(qr.ok, true);
    assert.deepEqual(decOrpheus(qr.url), { cmd: 'playingList', type: 'addToNext', value: ['101', '102'] });

    const cr = await api.control('clearQueue');
    assert.equal(cr.ok, true);
    assert.deepEqual(decOrpheus(cr.url), { cmd: 'playingList', type: 'clear' });

    const dlr = await api.downloadItem({ name: '峨眉', originalId: '3353911366' }, 'song');
    assert.equal(dlr.ok, true);
    assert.deepEqual(decOrpheus(dlr.url), { type: 'song', id: '3353911366', cmd: 'download' });

    const stAfter = await api.status();
    assert.equal(stAfter.volume, 62);
    assert.equal(stAfter.playMode, 'random');

    // Liking an SMTC-only track resolves encryptedId via search and calls song like
    const lr = await api.likeTrack({ title: '夜曲', artist: '周杰伦' }, false);
    assert.equal(lr.ok, true);
    assert.ok(cliCalls.some((c) => c.startsWith('song like --songId dddddddddddddddddddddddddddddddd')));

    // LRC parser + translation merger
    const merged = mergeLyrics('[00:02.19]撇下昨日清幽\n[00:10.50]Hello', '[00:10.52]你好');
    assert.equal(merged.length, 2);
    assert.equal(merged[0].timeMs, 2190);
    assert.equal(merged[1].trans, '你好');
  });
});
