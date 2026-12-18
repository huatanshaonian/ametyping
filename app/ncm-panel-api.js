'use strict';

const path = require('path');
const { execFile } = require('child_process');
const {
  SETUP_MSG,
  NOT_INSTALLED_MSG,
  parseCliJson,
  detectSetupError,
  extractTracks,
  extractPlaylists,
  resolveNcmCliEntry,
} = require('./ncm-bridge');

function defaultExec(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const entry = resolveNcmCliEntry();
    const cmd = entry ? process.execPath : (process.platform === 'win32' ? 'ncm-cli.cmd' : 'ncm-cli');
    const argv = entry ? [entry, ...args] : args;
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NO_COLOR: '1', FORCE_COLOR: '0' };
    execFile(cmd, argv, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        errMsg: err ? String(err.message || '') : '',
      });
    });
  });
}

function createNcmPanelApi({ ncmBridge, execCli = defaultExec, timeoutMs = 15000 } = {}) {
  let cachedCmdText = null;
  let cachedPlaylists = null;

  async function run(args) {
    const raw = await execCli(args, timeoutMs);
    const combined = `${raw.stdout}\n${raw.stderr}\n${raw.errMsg}`;
    if (/ENOENT|not recognized|无法将.*识别为/i.test(combined) && raw.code !== 0) {
      return { ok: false, needSetup: 'install', msg: NOT_INSTALLED_MSG };
    }
    const setupErr = detectSetupError(combined);
    if (setupErr) {
      return { ok: false, needSetup: setupErr.needSetup || 'configure', msg: setupErr.msg || SETUP_MSG };
    }
    const parsed = parseCliJson(raw.stdout) || parseCliJson(raw.stderr);
    if (parsed && parsed.success === false) {
      const m = String(parsed.message || parsed.msg || '');
      const se = detectSetupError(m);
      if (se) return { ok: false, needSetup: se.needSetup || 'login', msg: se.msg || SETUP_MSG };
      return { ok: false, msg: m || '命令执行失败', parsed };
    }
    if (raw.code !== 0 && !parsed) {
      return { ok: false, msg: (raw.stderr || raw.stdout || raw.errMsg || '命令执行失败').trim().slice(0, 180) };
    }
    return { ok: true, parsed, stdout: raw.stdout };
  }

  async function discoverCmds() {
    if (cachedCmdText !== null) return cachedCmdText;
    const r = await run(['commands', '--output', 'json']);
    if (r.ok) {
      cachedCmdText = `${JSON.stringify(r.parsed || '')}\n${r.stdout || ''}`.toLowerCase();
    } else {
      cachedCmdText = '';
    }
    return cachedCmdText;
  }

  function trackPlayArgs(track) {
    if (!track || typeof track !== 'object') return null;
    const args = ['play', '--song'];
    if (track.encryptedId) args.push('--encrypted-id', String(track.encryptedId));
    if (track.originalId) args.push('--original-id', String(track.originalId));
    else if (track.id && /^\d+$/.test(String(track.id))) args.push('--original-id', String(track.id));
    if (args.length <= 2) return null;
    args.push('--output', 'json');
    return args;
  }

  function playlistPlayArgs(pl) {
    if (!pl || typeof pl !== 'object') return null;
    const args = ['play', '--playlist'];
    if (pl.encryptedId) args.push('--encrypted-id', String(pl.encryptedId));
    if (pl.originalId) args.push('--original-id', String(pl.originalId));
    else if (pl.id && /^\d+$/.test(String(pl.id))) args.push('--original-id', String(pl.id));
    if (args.length <= 2) return null;
    args.push('--output', 'json');
    return args;
  }

  async function tryFirstOk(argCandidates) {
    let last = { ok: false, msg: '未找到可用的网易云子命令' };
    for (const args of argCandidates) {
      const r = await run(args);
      if (r.needSetup) return r;
      if (r.ok) return r;
      last = r;
    }
    return last;
  }

  async function status() {
    const st = ncmBridge ? await ncmBridge.status() : await run(['login', '--check', '--output', 'json']);
    if (!st.ok) return st;
    const ps = await run(['state', '--output', 'json']);
    const d = (ps.ok && ps.parsed && (ps.parsed.data || ps.parsed)) || {};
    const cur = d.currentTrack || d.track || d.song || null;
    return {
      ok: true,
      loggedIn: true,
      playing: Boolean(d.playing || d.isPlaying || d.state === 'playing' || d.status === 'playing'),
      volume: typeof d.volume === 'number' ? d.volume : null,
      positionSec: Number(d.position || d.currentTime || 0) || 0,
      durationSec: Number(d.duration || (cur && cur.duration ? cur.duration / 1000 : 0) || 0) || 0,
      track: cur ? {
        title: cur.name || cur.title || '',
        artist: Array.isArray(cur.artists) ? cur.artists.map((a) => a.name || a).join(' / ') : (cur.artist || ''),
        encryptedId: cur.encryptedId || cur.encrypted_id || '',
        originalId: String(cur.originalId || cur.original_id || cur.id || ''),
      } : null,
    };
  }

  async function daily() {
    const r = await tryFirstOk([
      ['recommend', 'daily', '--output', 'json'],
      ['recommend', 'songs', '--output', 'json'],
      ['daily', '--output', 'json'],
    ]);
    if (!r.ok) return r;
    return { ok: true, tracks: extractTracks(r.parsed) };
  }

  async function recommendPlaylists() {
    const r = await tryFirstOk([
      ['recommend', 'playlist', '--output', 'json'],
      ['recommend', 'playlists', '--output', 'json'],
      ['playlist', 'recommend', '--output', 'json'],
      ['search', 'playlist', '--keyword', '华语精选', '--output', 'json'],
    ]);
    if (!r.ok) return r;
    return { ok: true, playlists: extractPlaylists(r.parsed) };
  }

  async function myPlaylists() {
    const r = await tryFirstOk([
      ['playlist', 'list', '--output', 'json'],
      ['playlist', 'mine', '--output', 'json'],
      ['user', 'playlist', '--output', 'json'],
      ['playlist', 'collected', '--output', 'json'],
    ]);
    if (!r.ok) return r;
    const playlists = extractPlaylists(r.parsed);
    cachedPlaylists = playlists;
    return { ok: true, playlists };
  }

  async function playlistTracks(pl) {
    const id = String((pl && (pl.originalId || pl.id || pl.encryptedId)) || '').trim();
    if (!id) return { ok: false, msg: '缺少歌单 ID' };
    const r = await tryFirstOk([
      ['playlist', 'detail', '--id', id, '--output', 'json'],
      ['playlist', 'tracks', '--id', id, '--output', 'json'],
      ['playlist', 'songs', '--id', id, '--output', 'json'],
      ['playlist', 'detail', id, '--output', 'json'],
    ]);
    if (!r.ok) return r;
    return { ok: true, tracks: extractTracks(r.parsed) };
  }

  async function search(keyword) {
    const kw = String(keyword || '').trim().slice(0, 80);
    if (!kw) return { ok: true, tracks: [] };
    const r = await run(['search', 'song', '--keyword', kw, '--userInput', kw, '--output', 'json']);
    if (!r.ok) return r;
    return { ok: true, tracks: extractTracks(r.parsed) };
  }

  async function playTrack(track) {
    const args = trackPlayArgs(track);
    if (!args) return { ok: false, msg: '缺少歌曲 ID，无法播放' };
    const r = await run(args);
    if (!r.ok) return r;
    return { ok: true, track, msg: `正在播放：${track.name || track.title || '歌曲'}` };
  }

  async function playPlaylist(pl) {
    const args = playlistPlayArgs(pl);
    if (!args) return { ok: false, msg: '缺少歌单 ID，无法播放' };
    const r = await run(args);
    if (!r.ok) return r;
    return { ok: true, playlist: pl, msg: `正在播放歌单：${pl.name || ''}` };
  }

  async function addToPlaylist(playlistId, track) {
    const pid = String(playlistId || '').trim();
    const tid = String((track && (track.originalId || track.id || track.encryptedId)) || '').trim();
    if (!pid || !tid) return { ok: false, msg: '缺少歌单或歌曲 ID' };
    const r = await tryFirstOk([
      ['playlist', 'add', '--id', pid, '--song-id', tid, '--output', 'json'],
      ['playlist', 'add', '--playlist-id', pid, '--track-id', tid, '--output', 'json'],
      ['playlist', 'tracks', '--op', 'add', '--pid', pid, '--tracks', tid, '--output', 'json'],
    ]);
    if (!r.ok) return { ok: false, msg: r.msg || '当前版本 CLI 暂未开放该歌单写入命令' };
    return { ok: true, msg: `已将「${track.name || track.title || '歌曲'}」加入歌单〜` };
  }

  async function likeTrack(track) {
    const tid = String((track && (track.originalId || track.id || track.encryptedId)) || '').trim();
    if (!tid) return ncmBridge ? ncmBridge.likeCurrent() : { ok: false, msg: '缺少歌曲 ID' };
    const cmds = await discoverCmds();
    if (/\blike\b/.test(cmds)) {
      const r = await tryFirstOk([
        ['like', '--id', tid, '--output', 'json'],
        ['song', 'like', '--id', tid, '--output', 'json'],
      ]);
      if (r.ok) return { ok: true, msg: `已红心收藏「${track.name || track.title || '歌曲'}」♥` };
    }
    // Fallback: add to user's "我喜欢的音乐" playlist if cached/available
    const pls = cachedPlaylists || ((await myPlaylists()).playlists || []);
    const fav = pls.find((p) => /喜欢|红心|liked/i.test(String(p.name || '')));
    if (fav) {
      const addRes = await addToPlaylist(fav.originalId || fav.id || fav.encryptedId, track);
      if (addRes.ok) return { ok: true, msg: `已加入「${fav.name}」♥` };
    }
    return { ok: false, msg: '已尝试收藏；若 CLI 未开放写红心指令，可在 ncm-cli tui 中按 H 收藏哦 Darling〜' };
  }

  async function control(cmd, value) {
    if (cmd === 'volume') {
      const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
      return run(['volume', String(v), '--output', 'json']);
    }
    if (cmd === 'seek') {
      const s = Math.max(0, Math.round(Number(value) || 0));
      return run(['seek', String(s), '--output', 'json']);
    }
    return ncmBridge ? ncmBridge.control(cmd) : run([String(cmd || 'pause'), '--output', 'json']);
  }

  async function dispatch(req) {
    if (!req || typeof req !== 'object') return { ok: false, msg: 'invalid request' };
    switch (req.op) {
      case 'status': return status();
      case 'daily': return daily();
      case 'recommendPlaylists': return recommendPlaylists();
      case 'myPlaylists': return myPlaylists();
      case 'playlistTracks': return playlistTracks(req.playlist);
      case 'search': return search(req.keyword);
      case 'playTrack': return playTrack(req.track);
      case 'playPlaylist': return playPlaylist(req.playlist);
      case 'addToPlaylist': return addToPlaylist(req.playlistId, req.track);
      case 'likeTrack': return likeTrack(req.track);
      case 'control': return control(req.cmd, req.value);
      default: return { ok: false, msg: `unknown ncm op: ${req.op}` };
    }
  }

  return { status, daily, recommendPlaylists, myPlaylists, playlistTracks, search, playTrack, playPlaylist, addToPlaylist, likeTrack, control, dispatch };
}

module.exports = { createNcmPanelApi };
