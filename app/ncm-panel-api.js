'use strict';

const fs = require('fs');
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
const {
  buildOrpheusUrl,
  defaultOpenExternal,
  pollWindowsCloudMusic,
  controlWindowsCloudMusic,
} = require('./ncm-win-client');

const MAX_CACHED_PL_TRACKS = 32;

function defaultExec(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const entry = resolveNcmCliEntry();
    const mpvDir = 'C:\\Program Files\\MPV Player';
    const curPath = process.env.PATH || process.env.Path || '';
    const mergedPath = process.platform === 'win32' && !curPath.toLowerCase().includes(mpvDir.toLowerCase())
      ? `${mpvDir};${curPath}`
      : curPath;
    const baseEnv = { ...process.env, PATH: mergedPath, Path: mergedPath, NO_COLOR: '1', FORCE_COLOR: '0' };
    const runOne = (cmd, argv, env) => new Promise((done) => {
      execFile(cmd, argv, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env }, (err, stdout, stderr) => {
        done({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          errnoCode: err && err.code ? String(err.code) : '',
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          errMsg: err ? String(err.message || '') : '',
        });
      });
    });
    (async () => {
      if (entry) {
        let r = await runOne('node', [entry, ...args], baseEnv);
        if (r.errnoCode === 'ENOENT') {
          r = await runOne(process.execPath, [entry, ...args], { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' });
        }
        return resolve(r);
      }
      resolve(await runOne(process.platform === 'win32' ? 'ncm-cli.cmd' : 'ncm-cli', args, baseEnv));
    })();
  });
}

function splitTitleArtist(rawTitle) {
  const s = String(rawTitle || '').trim();
  if (!s) return { title: '', artist: '' };
  const idx = s.lastIndexOf(' - ');
  if (idx > 0 && idx < s.length - 3) {
    return { title: s.slice(0, idx).trim(), artist: s.slice(idx + 3).trim() };
  }
  return { title: s, artist: '' };
}

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function createNcmPanelApi({
  ncmBridge,
  execCli = defaultExec,
  cacheFile = '',
  timeoutMs = 15000,
  now = () => Date.now(),
  preferWinClient = process.platform === 'win32',
  openExternal = defaultOpenExternal,
  pollWinMedia = pollWindowsCloudMusic,
  controlWinMedia = controlWindowsCloudMusic,
  onPlaybackAction = null,
} = {}) {
  let cachedLoginOk = false;
  let cachedLoginAt = 0;
  let lastLaunchedTrack = null;

  let cache = { v: 1, daily: null, recPl: null, myPl: null, plTracks: {} };
  if (cacheFile) {
    try {
      const loaded = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (loaded && loaded.v === 1 && typeof loaded === 'object') {
        cache = {
          v: 1,
          daily: loaded.daily || null,
          recPl: loaded.recPl || null,
          myPl: loaded.myPl || null,
          plTracks: loaded.plTracks && typeof loaded.plTracks === 'object' ? loaded.plTracks : {},
        };
      }
    } catch {}
  }

  function saveCache() {
    if (!cacheFile) return;
    try {
      const keys = Object.keys(cache.plTracks || {});
      if (keys.length > MAX_CACHED_PL_TRACKS) {
        keys
          .sort((a, b) => (cache.plTracks[a].at || 0) - (cache.plTracks[b].at || 0))
          .slice(0, keys.length - MAX_CACHED_PL_TRACKS)
          .forEach((k) => { delete cache.plTracks[k]; });
      }
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cache), 'utf8');
      fs.renameSync(tmp, cacheFile);
    } catch {}
  }

  function patchTrackLikedInCache(songEncId, liked) {
    if (!songEncId) return;
    let dirty = false;
    const touchList = (list) => {
      if (!Array.isArray(list)) return;
      for (const t of list) {
        if (t && (t.encryptedId === songEncId || t.id === songEncId)) {
          t.liked = Boolean(liked);
          dirty = true;
        }
      }
    };
    if (cache.daily) touchList(cache.daily.tracks);
    for (const k of Object.keys(cache.plTracks || {})) {
      touchList(cache.plTracks[k] && cache.plTracks[k].tracks);
    }
    if (dirty) saveCache();
  }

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
      const rawMsg = String(parsed.message || parsed.error || parsed.msg || '命令执行失败');
      if (/controller disconnected/i.test(rawMsg)) {
        return { ok: false, controllerDisconnected: true, msg: 'ncm-cli 后台播放服务已断开（Windows v0.1.7 已知 3s 超时问题）', parsed };
      }
      return { ok: false, msg: rawMsg, parsed };
    }
    if (raw.code !== 0) {
      return { ok: false, msg: (raw.stderr || raw.stdout || raw.errMsg || '命令执行失败').trim().slice(0, 180) };
    }
    return { ok: true, parsed, stdout: raw.stdout };
  }

  function findCachedTrackByMeta(title, artist) {
    const cleanTitle = String(title || '').trim().toLowerCase();
    if (!cleanTitle) return null;
    const cleanArtist = String(artist || '').trim().toLowerCase();
    const pools = [];
    if (lastLaunchedTrack) pools.push([lastLaunchedTrack]);
    if (cache.daily && Array.isArray(cache.daily.tracks)) pools.push(cache.daily.tracks);
    for (const k of Object.keys(cache.plTracks || {})) {
      const list = cache.plTracks[k] && cache.plTracks[k].tracks;
      if (Array.isArray(list)) pools.push(list);
    }
    let titleOnlyHit = null;
    for (const list of pools) {
      for (const t of list) {
        if (!t) continue;
        const tn = String(t.name || t.title || '').trim().toLowerCase();
        if (tn !== cleanTitle) continue;
        if (!titleOnlyHit) titleOnlyHit = t;
        const ta = String(t.artist || t.artists || '').trim().toLowerCase();
        if (!cleanArtist || !ta || ta.includes(cleanArtist) || cleanArtist.includes(ta)) {
          return t;
        }
      }
    }
    return titleOnlyHit;
  }

  async function status() {
    if (!cachedLoginOk || (now() - cachedLoginAt > 120_000)) {
      const st = ncmBridge ? await ncmBridge.status() : await run(['login', '--check', '--output', 'json']);
      if (!st.ok) return st;
      cachedLoginOk = true;
      cachedLoginAt = now();
    }
    if (preferWinClient) {
      const wm = await pollWinMedia().catch(() => null);
      if (wm && wm.found) {
        const matched = findCachedTrackByMeta(wm.title, wm.artist);
        return {
          ok: true,
          loggedIn: true,
          backend: 'win-client',
          playing: Boolean(wm.playing),
          paused: !wm.playing,
          volume: null,
          positionSec: 0,
          durationSec: 0,
          track: {
            title: wm.title || (matched ? (matched.name || matched.title || '') : ''),
            artist: wm.artist || (matched ? (matched.artist || matched.artists || '') : ''),
            encryptedId: matched ? String(matched.encryptedId || '') : '',
            originalId: matched ? String(matched.originalId || '') : '',
          },
        };
      }
      return {
        ok: true,
        loggedIn: true,
        backend: 'win-client',
        playing: false,
        paused: false,
        volume: null,
        positionSec: 0,
        durationSec: 0,
        track: null,
      };
    }
    const ps = await run(['state', '--output', 'json']);
    if (!ps.ok) return { ...ps, loggedIn: !ps.needSetup };
    const stObj = (ps.parsed && (ps.parsed.state || ps.parsed.data || ps.parsed)) || {};
    const cur = stObj.currentTrack || stObj.current || stObj.track || stObj.song || null;

    let track = null;
    if (cur && typeof cur === 'object') {
      track = {
        title: cur.name || cur.title || '',
        artist: Array.isArray(cur.artists) ? cur.artists.map((a) => a.name || a).join(' / ') : (cur.artist || ''),
        encryptedId: cur.encryptedId || cur.id || '',
        originalId: String(cur.originalId || ''),
      };
    } else if (typeof stObj.title === 'string' && stObj.title.trim()) {
      const split = splitTitleArtist(stObj.title);
      track = {
        title: split.title,
        artist: split.artist,
        encryptedId: String(stObj.encryptedId || ''),
        originalId: String(stObj.originalId || ''),
      };
    }

    return {
      ok: true,
      loggedIn: true,
      backend: 'mpv',
      playing: stObj.status === 'playing' || Boolean(stObj.playing),
      paused: stObj.status === 'paused',
      volume: typeof stObj.volume === 'number' ? stObj.volume : null,
      positionSec: Number(stObj.position || stObj.currentTime || 0) || 0,
      durationSec: Number(stObj.duration || (cur && cur.duration ? cur.duration / 1000 : 0) || 0) || 0,
      track,
    };
  }

  async function daily({ force = false } = {}) {
    const today = localDateKey(now());
    if (!force && cache.daily && cache.daily.date === today && Array.isArray(cache.daily.tracks)) {
      return { ok: true, cached: true, tracks: cache.daily.tracks };
    }
    const r = await run(['recommend', 'daily', '--output', 'json']);
    if (!r.ok) return r;
    const tracks = extractTracks(r.parsed, r.stdout).all;
    cache.daily = { date: today, at: now(), tracks };
    saveCache();
    return { ok: true, cached: false, tracks };
  }

  async function recommendPlaylists({ force = false } = {}) {
    if (!force && cache.recPl && Array.isArray(cache.recPl.playlists)) {
      return { ok: true, cached: true, playlists: cache.recPl.playlists };
    }
    const r = await run(['playlist', 'radar', '--output', 'json']);
    if (!r.ok) return r;
    const playlists = extractPlaylists(r.parsed);
    cache.recPl = { at: now(), playlists };
    saveCache();
    return { ok: true, cached: false, playlists };
  }

  async function myPlaylists({ force = false } = {}) {
    if (!force && cache.myPl && Array.isArray(cache.myPl.playlists)) {
      return { ok: true, cached: true, playlists: cache.myPl.playlists };
    }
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
    cache.myPl = { at: now(), playlists: out };
    saveCache();
    return { ok: true, cached: false, playlists: out };
  }

  async function playlistTracks(pl, { force = false } = {}) {
    const encId = String((pl && (pl.encryptedId || pl.id)) || '').trim();
    if (!encId) return { ok: false, msg: '缺少加密歌单 ID' };
    const hit = cache.plTracks && cache.plTracks[encId];
    if (!force && hit && Array.isArray(hit.tracks)) {
      return { ok: true, cached: true, tracks: hit.tracks };
    }
    const r = await run(['playlist', 'tracks', '--playlistId', encId, '--limit', '50', '--output', 'json']);
    if (!r.ok) return r;
    const tracks = extractTracks(r.parsed, r.stdout).all;
    cache.plTracks[encId] = { at: now(), tracks };
    saveCache();
    return { ok: true, cached: false, tracks };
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
    if (preferWinClient && origId) {
      const url = buildOrpheusUrl('song', origId);
      if (url) {
        try {
          await openExternal(url);
          lastLaunchedTrack = {
            ...track,
            name: track.name || track.title || '',
            title: track.title || track.name || '',
            artist: track.artist || track.artists || '',
            encryptedId: encId,
            originalId: origId,
          };
          if (typeof onPlaybackAction === 'function') onPlaybackAction();
          return { ok: true, track, backend: 'win-client', url, msg: `正在网易云桌面端播放：${track.name || track.title || '歌曲'} ♪` };
        } catch (err) {
          // Fall through to ncm-cli mpv if desktop client protocol failed
        }
      }
    }
    const args = ['play', '--song'];
    if (encId) args.push('--encrypted-id', encId);
    if (origId) args.push('--original-id', origId);
    args.push('--output', 'json');
    const r = await run(args);
    if (r.ok) return { ok: true, track, backend: 'mpv', msg: `正在播放：${track.name || track.title || '歌曲'} ♪` };
    return r;
  }

  async function playPlaylist(pl) {
    if (!pl || typeof pl !== 'object') return { ok: false, msg: '无效歌单' };
    const origId = String(pl.originalId || '').trim();
    if (preferWinClient && origId) {
      const url = buildOrpheusUrl('playlist', origId);
      if (url) {
        try {
          await openExternal(url);
          lastLaunchedTrack = null;
          if (typeof onPlaybackAction === 'function') onPlaybackAction();
          return { ok: true, playlist: pl, backend: 'win-client', url, msg: `正在网易云桌面端播放歌单：${pl.name || ''} ♪` };
        } catch (err) {
          // Fall through to ncm-cli mpv if desktop client protocol failed
        }
      }
    }
    const args = ['play', '--playlist'];
    if (pl.encryptedId) args.push('--encrypted-id', String(pl.encryptedId));
    if (origId) args.push('--original-id', origId);
    args.push('--output', 'json');
    const r = await run(args);
    if (r.ok) return { ok: true, playlist: pl, backend: 'mpv', msg: `正在播放歌单：${pl.name || ''} ♪` };
    return r;
  }

  async function addToPlaylist(playlistId, track) {
    const pid = String(playlistId || '').trim();
    const sid = String((track && (track.encryptedId || track.id)) || '').trim();
    if (!pid || !sid) return { ok: false, msg: '缺少加密歌单 ID 或加密歌曲 ID' };
    const r = await run(['playlist', 'add', '--playlistId', pid, '--songIdList', JSON.stringify([sid]), '--output', 'json']);
    if (!r.ok) return { ok: false, msg: r.msg || '加入歌单失败' };
    // Auto-refresh affected playlist tracks + myPlaylists counts after write
    const [refTracks, refPls] = await Promise.all([
      playlistTracks({ encryptedId: pid }, { force: true }).catch(() => null),
      myPlaylists({ force: true }).catch(() => null),
    ]);
    return {
      ok: true,
      playlistId: pid,
      tracks: refTracks && refTracks.ok ? refTracks.tracks : null,
      playlists: refPls && refPls.ok ? refPls.playlists : null,
      msg: `已将「${track.name || track.title || '歌曲'}」加入歌单并刷新缓存〜`,
    };
  }

  async function likeTrack(track, dislike = false) {
    let sid = String((track && (track.encryptedId || track.id)) || '').trim();
    const title = String((track && (track.name || track.title)) || '').trim();
    const artist = String((track && (track.artist || track.artists)) || '').trim();
    if (!sid && title) {
      const hit = findCachedTrackByMeta(title, artist);
      if (hit && hit.encryptedId) {
        sid = String(hit.encryptedId).trim();
      } else {
        const kw = artist ? `${title} ${artist}` : title;
        const sr = await search(kw);
        if (sr.ok && Array.isArray(sr.tracks) && sr.tracks.length) {
          const exact = sr.tracks.find((x) => String(x.name || '').trim().toLowerCase() === title.toLowerCase()) || sr.tracks[0];
          if (exact && exact.encryptedId) sid = String(exact.encryptedId).trim();
        }
      }
    }
    if (!sid) {
      return { ok: false, msg: '请点击曲目列表里的 ♥（未能解析当前歌曲加密 ID）' };
    }
    const sub = dislike ? 'dislike' : 'like';
    const r = await run(['song', sub, '--songId', sid, '--output', 'json']);
    if (!r.ok) return { ok: false, msg: r.msg || '红心操作失败' };
    patchTrackLikedInCache(sid, !dislike);
    // Auto-refresh myPlaylists (favorite count) & favorite playlist tracks after like/dislike
    const refPls = await myPlaylists({ force: true }).catch(() => null);
    const favPl = refPls && refPls.ok && Array.isArray(refPls.playlists)
      ? refPls.playlists.find((p) => p.tag === 'favorite' || p.specialType === 5)
      : null;
    const refFavTracks = favPl && favPl.encryptedId
      ? await playlistTracks({ encryptedId: favPl.encryptedId }, { force: true }).catch(() => null)
      : null;
    return {
      ok: true,
      liked: !dislike,
      favoritePlaylistId: favPl ? favPl.encryptedId : '',
      favoriteTracks: refFavTracks && refFavTracks.ok ? refFavTracks.tracks : null,
      playlists: refPls && refPls.ok ? refPls.playlists : null,
      msg: dislike ? `已取消红心「${track.name || track.title || '歌曲'}」` : `已红心收藏「${track.name || track.title || '歌曲'}」♥`,
    };
  }

  async function control(cmd, value) {
    if (preferWinClient) {
      if (cmd === 'volume') {
        return { ok: false, unsupported: true, backend: 'win-client', msg: '网易云桌面端暂不支持远程调音量，请在客户端内调整' };
      }
      if (cmd === 'seek') {
        return { ok: false, unsupported: true, backend: 'win-client', msg: '网易云桌面端暂不支持远程拖动进度条' };
      }
      const r = await controlWinMedia(cmd);
      if (r.ok && typeof onPlaybackAction === 'function') onPlaybackAction();
      return { ...r, backend: 'win-client' };
    }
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
    const force = Boolean(req.force);
    switch (req.op) {
      case 'status': return status();
      case 'daily': return daily({ force });
      case 'recommendPlaylists': return recommendPlaylists({ force });
      case 'myPlaylists': return myPlaylists({ force });
      case 'playlistTracks': return playlistTracks(req.playlist, { force });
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

module.exports = { createNcmPanelApi, splitTitleArtist };
