'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createNcmBridge,
  parseCliJson,
  SETUP_MSG,
  LIKE_UNSUPPORTED_MSG,
} = require('./ncm-bridge');

function okJson(obj) {
  return { code: 0, stdout: JSON.stringify(obj), stderr: '' };
}

describe('app/ncm-bridge.js (@music163/ncm-cli v0.1.7)', () => {
  it('parseCliJson strips ANSI codes and extracts JSON surrounded by log lines', () => {
    const raw = '\x1b[33m[info]\x1b[0m checking update...\n{"success":true,"data":{"ok":1}}\ndone';
    assert.deepEqual(parseCliJson(raw), { success: true, data: { ok: 1 } });
    assert.equal(parseCliJson('plain text without json'), null);
  });

  it('detects unconfigured state (API key 未设置) cleanly', async () => {
    const calls = [];
    const bridge = createNcmBridge({
      execCli: async (args) => {
        calls.push(args);
        return {
          code: 1,
          stdout: '',
          stderr: '[错误] API key 未设置，请通过以下方式之一配置：\n  - 运行 ncm-cli configure 进行交互式配置\n',
        };
      },
    });

    const st = await bridge.status();
    assert.equal(st.ok, false);
    assert.equal(st.configured, false);
    assert.equal(st.loggedIn, false);
    assert.equal(st.needSetup, 'configure');
    assert.equal(st.msg, SETUP_MSG);
    assert.deepEqual(calls[0], ['login', '--check', '--output', 'json']);

    const play = await bridge.playQuery('晴天');
    assert.equal(play.ok, false);
    assert.equal(play.needSetup, 'configure');
    assert.equal(play.msg, SETUP_MSG);
  });

  it('detects not-logged-in state from real login --check JSON output', async () => {
    const bridge = createNcmBridge({
      execCli: async () => okJson({
        success: false,
        message: '未登录，请执行 ncm-cli login 完成登录',
      }),
    });

    const st = await bridge.status();
    assert.equal(st.ok, false);
    assert.equal(st.configured, true);
    assert.equal(st.loggedIn, false);
    assert.equal(st.needSetup, 'login');
    assert.equal(st.msg, SETUP_MSG);
  });

  it('returns status with current playback state when logged in', async () => {
    const bridge = createNcmBridge({
      execCli: async (args) => {
        if (args[0] === 'login') return okJson({ success: true, message: '已登录' });
        if (args[0] === 'state') {
          return okJson({
            success: true,
            data: {
              playing: true,
              current: { name: '夜曲', artists: [{ name: '周杰伦' }], originalId: '186016', encryptedId: '330AC3639A5C32EE474A474D64654431' },
            },
          });
        }
        return okJson({ success: true });
      },
    });

    const st = await bridge.status();
    assert.equal(st.ok, true);
    assert.equal(st.loggedIn, true);
    assert.equal(st.track.name, '夜曲');
    assert.equal(st.track.artists, '周杰伦');
  });

  it('playQuery searches songs, skips visible:false tracks, and invokes play --song with exact IDs', async () => {
    const calls = [];
    const bridge = createNcmBridge({
      execCli: async (args) => {
        calls.push(args);
        if (args[0] === 'search' && args[1] === 'song') {
          return okJson({
            success: true,
            data: {
              songs: [
                { name: '灰歌', visible: false, encryptedId: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', originalId: '111' },
                {
                  name: '晴天',
                  visible: true,
                  artists: [{ name: '周杰伦' }],
                  album: { name: '叶惠美' },
                  encryptedId: '330AC3639A5C32EE474A474D64654431',
                  originalId: '186016',
                },
              ],
            },
          });
        }
        if (args[0] === 'play') return okJson({ success: true });
        return okJson({ success: true });
      },
    });

    const r = await bridge.playQuery('周杰伦 晴天');
    assert.equal(r.ok, true);
    assert.equal(r.track.name, '晴天');
    assert.equal(r.track.artists, '周杰伦');
    assert.equal(r.track.encryptedId, '330AC3639A5C32EE474A474D64654431');
    assert.equal(r.track.originalId, '186016');
    assert.equal(r.track.url, 'https://music.163.com/#/song?id=186016');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].slice(0, 4), ['search', 'song', '--keyword', '周杰伦 晴天']);
    assert.deepEqual(calls[1], [
      'play', '--song',
      '--encrypted-id', '330AC3639A5C32EE474A474D64654431',
      '--original-id', '186016',
      '--output', 'json',
    ]);

    // Empty keyword
    const empty = await bridge.playQuery('   ');
    assert.equal(empty.ok, false);
  });

  it('playQuery reports cleanly when all search hits have visible:false', async () => {
    const bridge = createNcmBridge({
      execCli: async () => okJson({
        success: true,
        songs: [{ name: '无版权歌', visible: false, encryptedId: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', originalId: '999' }],
      }),
    });
    const r = await bridge.playQuery('无版权歌');
    assert.equal(r.ok, false);
    assert.match(r.msg, /版权/);
  });

  it('playDaily plays first daily recommended song and queues subsequent tracks', async () => {
    const calls = [];
    const bridge = createNcmBridge({
      execCli: async (args) => {
        calls.push(args);
        if (args[0] === 'commands') return okJson({ commands: ['recommend daily', 'playlist list'] });
        if (args[0] === 'recommend' && args[1] === 'daily') {
          return okJson({
            success: true,
            data: {
              dailySongs: [
                { name: '日推第一首', artists: [{ name: 'Aimer' }], encryptedId: '11111111111111111111111111111111', originalId: '1001' },
                { name: '日推第二首', artists: [{ name: 'milet' }], encryptedId: '22222222222222222222222222222222', originalId: '1002' },
              ],
            },
          });
        }
        return okJson({ success: true });
      },
    });

    const r = await bridge.playDaily();
    assert.equal(r.ok, true);
    assert.equal(r.track.name, '日推第一首');
    assert.equal(r.queuedCount, 1);
    assert.ok(calls.some((c) => c[0] === 'play' && c[1] === '--song' && c.includes('1001')));
    assert.ok(calls.some((c) => c[0] === 'queue' && c[1] === 'add' && c.includes('1002')));
  });

  it('playDaily degrades gracefully when dynamic daily command is unavailable', async () => {
    const bridge = createNcmBridge({
      execCli: async (args) => {
        if (args[0] === 'commands') return { code: 0, stdout: 'play\npause\n', stderr: '' };
        return { code: 1, stdout: '', stderr: "error: unknown command 'recommend'" };
      },
    });
    const r = await bridge.playDaily();
    assert.equal(r.ok, false);
    assert.equal(r.unsupported, true);
  });

  it('playPlaylist finds liked/红心 playlist and named playlist, invoking play --playlist', async () => {
    const calls = [];
    const bridge = createNcmBridge({
      execCli: async (args) => {
        calls.push(args);
        if (args[0] === 'commands') return okJson({ commands: ['playlist list'] });
        if (args[0] === 'playlist' && args[1] === 'list') {
          return okJson({
            success: true,
            data: {
              playlists: [
                { name: 'Darling喜欢的音乐', specialType: 5, encryptedId: 'ABCDEF0123456789ABCDEF0123456789', originalId: '50001' },
                { name: '深夜科研BGM', specialType: 0, encryptedId: '00001111222233334444555566667777', originalId: '50002' },
              ],
            },
          });
        }
        if (args[0] === 'play') return okJson({ success: true });
        return okJson({ success: true });
      },
    });

    const liked = await bridge.playPlaylist('红心歌单');
    assert.equal(liked.ok, true);
    assert.equal(liked.playlist.originalId, '50001');
    assert.ok(calls.some((c) => c[0] === 'play' && c[1] === '--playlist' && c.includes('50001')));

    const named = await bridge.playPlaylist('深夜科研');
    assert.equal(named.ok, true);
    assert.equal(named.playlist.name, '深夜科研BGM');
    assert.ok(calls.some((c) => c[0] === 'play' && c[1] === '--playlist' && c.includes('50002')));
  });

  it('likeCurrent returns clear unsupported message when CLI has no dynamic like command', async () => {
    const bridge = createNcmBridge({
      execCli: async (args) => {
        if (args[0] === 'state') {
          return okJson({ success: true, data: { current: { name: '夜曲', originalId: '186016' } } });
        }
        if (args[0] === 'commands') return okJson({ commands: ['play', 'pause', 'state'] });
        return okJson({ success: true });
      },
    });

    const r = await bridge.likeCurrent();
    assert.equal(r.ok, false);
    assert.equal(r.unsupported, true);
    assert.equal(r.track.name, '夜曲');
    assert.equal(r.msg, LIKE_UNSUPPORTED_MSG);
  });

  it('control and executeAction dispatch pause/resume/next/prev and handle rate limits & errors', async () => {
    const seen = [];
    const bridge = createNcmBridge({
      execCli: async (args) => {
        seen.push(args);
        if (args[0] === 'prev') return { code: 1, stdout: '{"success":false,"message":"请求总量超限"}', stderr: '' };
        return okJson({ success: true });
      },
    });

    const rPause = await bridge.executeAction({ type: 'ncm_pause' });
    assert.equal(rPause.ok, true);
    assert.equal(rPause.cmd, 'pause');

    const rResume = await bridge.executeAction({ type: 'ncm_resume' });
    assert.equal(rResume.ok, true);

    const rNext = await bridge.executeAction({ type: 'ncm_next' });
    assert.equal(rNext.ok, true);

    const rPrev = await bridge.executeAction({ type: 'ncm_prev' });
    assert.equal(rPrev.ok, false);
    assert.equal(rPrev.rateLimited, true);
    assert.match(rPrev.msg, /请求总量超限/);

    const badCtrl = await bridge.control('explode');
    assert.equal(badCtrl.ok, false);

    const badAct = await bridge.executeAction({ type: 'ncm_unknown' });
    assert.equal(badAct.ok, false);

    assert.deepEqual(seen.map((a) => a[0]), ['pause', 'resume', 'next', 'prev']);
  });

  it('preferWinClient playQuery plays visible:false VIP tracks, ranks artist matches, and queues multiple songs via orpheus://', async () => {
    const opened = [];
    const bridge = createNcmBridge({
      preferWinClient: true,
      openExternal: async (u) => { opened.push(u); return true; },
      execCli: async () => okJson({
        code: 200,
        data: [
          { name: 'Oasis', visible: false, artists: [{ name: 'Selira Morn' }], originalId: '999', id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
          { name: 'Live Forever', visible: false, artists: [{ name: 'Oasis' }], originalId: '17822787', id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
          { name: 'Wonderwall', visible: false, artists: [{ name: 'Oasis' }], originalId: '4226257', id: 'cccccccccccccccccccccccccccccccc' },
          { name: 'Supersonic', visible: false, artists: [{ name: 'Oasis' }], originalId: '17822820', id: 'dddddddddddddddddddddddddddddddd' },
        ],
      }),
    });

    const r = await bridge.executeAction({ type: 'ncm_play_query', query: 'Oasis' });
    assert.equal(r.ok, true);
    assert.equal(r.track.name, 'Live Forever');
    assert.equal(r.queuedCount, 2);
    await new Promise((res) => setTimeout(res, 650));
    assert.equal(opened.length, 2);
    const dec = (u) => JSON.parse(Buffer.from(u.slice('orpheus://'.length), 'base64').toString('utf8'));
    assert.deepEqual(dec(opened[0]), { type: 'song', id: '17822787', cmd: 'play' });
    assert.deepEqual(dec(opened[1]), { cmd: 'playingList', type: 'addToNext', value: ['4226257', '17822820'] });
  });
});
