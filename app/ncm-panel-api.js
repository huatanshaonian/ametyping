'use strict';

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
    const mpvDir = 'C:\\Program Files\\MPV Player';
    const curPath = process.env.PATH || process.env.Path || '';
    const mergedPath = process.platform === 'win32' && !curPath.toLowerCase().includes(mpvDir.toLowerCase())
      ? `${mpvDir};${curPath}`
      : curPath;
    const env = { ...process.env, PATH: mergedPath, Path: mergedPath, ELECTRON_RUN_AS_NODE: '1', NO_COLOR: '1', FORCE_COLOR: '0' };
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
  let cachedLoginOk = false;
  let cachedLoginAt = 0;

  async function run(args) {
    const raw = await execCli(args, timeoutMs);
    if (/ENOENT|not recognized|无法将.*识别为/i.test(raw.errMsg || '') && raw.code !== 0) {
      return { ok: false, needSetup: 'install', msg: NOT_INSTALLED_MSG };
    }
    const parsed = parseCliJson(raw.stdout) || parseCliJson(raw.stderr);
    const setupErr = detectSetupError(raw, parsed);
    if (setupErr) {
      cachedLoginOk = false;
      return { ok: false, needSetup: setupErr.needSetup || 'configure', msg: setupErr.msg || SETUP_MSG };
    }
    if (parsed && parsed.success === false) {
      return { ok: false, msg: String(parsed.message || parsed.error || parsed.msg || '命令执行失败'), parsed };
    }
    if (raw.code !== 0) {
      return { ok: false, msg: (raw.stderr || raw.stdout || raw.errMsg || '命令执行失败').trim().slice(0, 180) };
    }
    return { ok: true, parsed, stdout: raw.stdout };
  }

  async function status() {
    // Cache login --check for 2 min so 5s state polling stays snappy
    if (!cachedLoginOk || (Date.now() - cachedLoginAt > 120_000)) {
      const st = ncmBridge ? await ncmBridge.status() : await run(['login', '--check', '--output', 'json']);
      if (!st.ok) return st;
      cachedLoginOk = true;
      cachedLoginAt = Date.now();
    }
    const ps = await run(['state', '--output', 'json']);
    if (!ps.ok) return { ...ps, loggedIn: !ps.needSetup };
    const stObj = (ps.parsed && (ps.parsed.state || ps.parsed.data || ps.parsed)) || {};
    const cur = stObj.currentTrack || stObj.current || stObj.track || stObj.song || null;

    return {
      ok: true,
      loggedIn: true,
      backend: 'mpv',
      playing: stObj.status === 'playing' || Boolean(stObj.playing),
      volume: typeof stObj.volume === 'number' ? stObj.volume : null,
      positionSec: Number(stObj.position || stObj.currentTime || 0) || 0,
      durationSec: Number(stObj.duration || (cur && cur.duration ? cur.duration / 1000 : 0) || 0) || 0,
      track: cur ? {
        title: cur.name || cur.title || '',
        artist: Array.isArray(cur.artists) ? cur.artists.map((a) => a.name || a).join(' / ') : (cur.artist || ''),
        encryptedId: cur.encryptedId || cur.id || '',
        originalId: String(cur.originalId || ''),
      } : null,
    };
  }

  async function daily() {
    const r = await run(['recommend', 'daily', '--output', 'json']);
    if (!r.ok) return r;
    return { ok: true, tracks: extractTracks(r.parsed, r.stdout).all };
  }

  async function recommendPlaylists() {
    const r = await run(['playlist', 'radar', '--output', 'json']);
    if (!r.ok) return r;
    return { ok: true, playlists: extractPlaylists(r.parsed) };
  }

  async function myPlaylists() {
    const [favRes, createdRes, colRes] = await Promise.all([
      run(['user', 'favorite', '--output', 'json']),
      run(['playlist', 'created', '--limit', '50', '--output', 'json']),
      run(['playlist', 'collected', '--limit', '50', '--output', 'json']),
    ]);
    if (favRes.needSetup) return favRes;
    if (createdRes.needSetup) return createdRes;

    const seen = new Set();
    const out = [];
    const pushList = (list, tag) => {
      for (const pl of list) {
        const key = pl.encryptedId || pl.originalId;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ ...pl, tag });
      }
    };
    if (favRes.ok) pushList(extractPlaylists(favRes.parsed), 'favorite');
    if (createdRes.ok) pushList(extractPlaylists(createdRes.parsed), 'created');
    if (colRes.ok) pushList(extractPlaylists(colRes.parsed), 'collected');
    return { ok: true, playlists: out };
  }

  async function playlistTracks(pl) {
    const encId = String((pl && (pl.encryptedId || pl.id)) || '').trim();
    if (!encId) return { ok: false, msg: '缺少加密歌单 ID' };
    const r = await run(['playlist', 'tracks', '--playlistId', encId, '--limit', '50', '--output', 'json']);
    if (!r.ok) return r;
    return { ok: true, tracks: extractTracks(r.parsed, r.stdout).all };
  }

  async function search(keyword) {
    const kw = String(keyword || '').trim().slice(0, 80);
    if (!kw) return { ok: true, tracks: [] };
    const r = await run(['search', 'song', '--keyword', kw, '--userInput', kw, '--output', 'json']);
    if (!r.ok) return r;
    return { ok: true, tracks: extractTracks(r.parsed, r.stdout).all };
  }

  async function playTrack(track) {
    if (!track || typeof track !== 'object') return { ok: false, msg: '无效曲目' };
    const encId = String(track.encryptedId || '').trim();
    const origId = String(track.originalId || '').trim();
    const args = ['play', '--song'];
    if (encId) args.push('--encrypted-id', encId);
    if (origId) args.push('--original-id', origId);
    args.push('--output', 'json');
    const r = await run(args);
    if (r.ok) return { ok: true, track, backend: 'mpv', msg: `正在播放：${track.name || track.title || '歌曲'}` };
    return r;
  }

  async function playPlaylist(pl) {
    if (!pl || typeof pl !== 'object') return { ok: false, msg: '无效歌单' };
    const origId = String(pl.originalId || '').trim();
    const args = ['play', '--playlist'];
    if (pl.encryptedId) args.push('--encrypted-id', String(pl.encryptedId));
    if (origId) args.push('--original-id', origId);
    args.push('--output', 'json');
    return run(args);
  }

  async function addToPlaylist(playlistId, track) {
    const pid = String(playlistId || '').trim();
    const sid = String((track && (track.encryptedId || track.id)) || '').trim();
    if (!pid || !sid) return { ok: false, msg: '缺少加密歌单 ID 或加密歌曲 ID' };
    const r = await run(['playlist', 'add', '--playlistId', pid, '--songIdList', JSON.stringify([sid]), '--output', 'json']);
    if (!r.ok) return { ok: false, msg: r.msg || '加入歌单失败' };
    return { ok: true, msg: `已将「${track.name || track.title || '歌曲'}」加入歌单〜` };
  }

  async function likeTrack(track, dislike = false) {
    const sid = String((track && (track.encryptedId || track.id)) || '').trim();
    if (!sid) {
      return { ok: false, msg: '请点击曲目列表里的 ♥（当前外部播放曲目缺少加密 ID）' };
    }
    const sub = dislike ? 'dislike' : 'like';
    const r = await run(['song', sub, '--songId', sid, '--output', 'json']);
    if (!r.ok) return { ok: false, msg: r.msg || '红心操作失败' };
    return {
      ok: true,
      liked: !dislike,
      msg: dislike ? `已取消红心「${track.name || track.title || '歌曲'}」` : `已红心收藏「${track.name || track.title || '歌曲'}」♥`,
    };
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
      case 'likeTrack': return likeTrack(req.track, Boolean(req.dislike));
      case 'control': return control(req.cmd, req.value);
      default: return { ok: false, msg: `unknown ncm op: ${req.op}` };
    }
  }

  return { status, daily, recommendPlaylists, myPlaylists, playlistTracks, search, playTrack, playPlaylist, addToPlaylist, likeTrack, control, dispatch };
}

module.exports = { createNcmPanelApi };
