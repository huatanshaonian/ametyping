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
  extractAlbums,
  resolveNcmCliEntry,
} = require('./ncm-bridge');
const {
  VALID_MODES,
  MODE_LABELS,
  buildOrpheusUrl,
  buildOrpheusVolumeUrl,
  buildOrpheusModeUrl,
  buildOrpheusSeekUrl,
  buildOrpheusQueueNextUrl,
  buildOrpheusClearQueueUrl,
  defaultOpenExternal,
  pollWindowsCloudMusic,
  controlWindowsCloudMusic,
} = require('./ncm-win-client');

const MAX_CACHED_PL_TRACKS = 32;
const MAX_CACHED_LYRICS = 60;

function parseLrc(raw) {
  const lines = String(raw || '').replace(/\r/g, '').split('\n');
  const out = [];
  const tagRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const line of lines) {
    tagRe.lastIndex = 0;
    const times = [];
    let m;
    let lastEnd = 0;
    while ((m = tagRe.exec(line)) !== null) {
      const min = Number(m[1]) || 0;
      const sec = Number(m[2]) || 0;
      const fracStr = m[3] || '0';
      const ms = fracStr.length === 1 ? Number(fracStr) * 100 : fracStr.length === 2 ? Number(fracStr) * 10 : Number(fracStr);
      times.push(min * 60_000 + sec * 1000 + ms);
      lastEnd = m.index + m[0].length;
    }
    const text = line.slice(lastEnd).trim();
    if (!times.length || !text) continue;
    for (const t of times) out.push({ timeMs: t, text });
  }
  out.sort((a, b) => a.timeMs - b.timeMs);
  return out;
}

function mergeLyrics(rawLrc, transLrc) {
  const base = parseLrc(rawLrc);
  const trans = parseLrc(transLrc);
  if (!trans.length) return base.map((x) => ({ timeMs: x.timeMs, text: x.text, trans: '' }));
  return base.map((item) => {
    let best = null;
    let bestDiff = 350;
    for (const tr of trans) {
      const d = Math.abs(tr.timeMs - item.timeMs);
      if (d <= bestDiff) { bestDiff = d; best = tr; }
    }
    return { timeMs: item.timeMs, text: item.text, trans: best ? best.text : '' };
  });
}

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
  getCachedMedia = null,
  onPlaybackAction = null,
  onStatusUpdate = null,
} = {}) {
  let cachedLoginOk = false;
  let cachedLoginAt = 0;
  let lastLaunchedTrack = null;
  let lastWinMedia = null;
  const metaLookupCache = new Map(); // "title|artist" -> { encryptedId, originalId, coverUrl, liked } | null
  const metaLookupInFlight = new Set();

  let cache = { v: 1, daily: null, recPl: null, myPl: null, plTracks: {}, lyrics: {}, prefs: { winMode: 'cycle', winVolume: 50 } };
  if (cacheFile) {
    try {
      const loaded = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (loaded && loaded.v === 1 && typeof loaded === 'object') {
        const lp = loaded.prefs && typeof loaded.prefs === 'object' ? loaded.prefs : {};
        cache = {
          v: 1,
          daily: loaded.daily || null,
          recPl: loaded.recPl || null,
          myPl: loaded.myPl || null,
          plTracks: loaded.plTracks && typeof loaded.plTracks === 'object' ? loaded.plTracks : {},
          lyrics: loaded.lyrics && typeof loaded.lyrics === 'object' ? loaded.lyrics : {},
          prefs: {
            winMode: VALID_MODES.includes(lp.winMode) ? lp.winMode : 'cycle',
            winVolume: typeof lp.winVolume === 'number' && Number.isFinite(lp.winVolume) ? Math.max(0, Math.min(100, Math.round(lp.winVolume))) : 50,
          },
        };
        if (cache.daily || cache.myPl || cache.recPl) {
          cachedLoginOk = true;
          cachedLoginAt = now();
        }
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
      const lKeys = Object.keys(cache.lyrics || {});
      if (lKeys.length > MAX_CACHED_LYRICS) {
        lKeys
          .sort((a, b) => (cache.lyrics[a].at || 0) - (cache.lyrics[b].at || 0))
          .slice(0, lKeys.length - MAX_CACHED_LYRICS)
          .forEach((k) => { delete cache.lyrics[k]; });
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
    if (lastLaunchedTrack && (lastLaunchedTrack.encryptedId === songEncId || lastLaunchedTrack.id === songEncId)) {
      lastLaunchedTrack.liked = Boolean(liked);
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

  function scheduleMetaEnrich(title, artist) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return;
    const key = `${cleanTitle.toLowerCase()}|${String(artist || '').trim().toLowerCase()}`;
    if (metaLookupCache.has(key) || metaLookupInFlight.has(key)) return;
    metaLookupInFlight.add(key);
    const kw = artist ? `${cleanTitle} ${artist}` : cleanTitle;
    search(kw).then((sr) => {
      if (sr && sr.ok && Array.isArray(sr.tracks) && sr.tracks.length) {
        const hit = sr.tracks.find((x) => String(x.name || '').trim().toLowerCase() === cleanTitle.toLowerCase()) || sr.tracks[0];
        metaLookupCache.set(key, hit ? {
          encryptedId: String(hit.encryptedId || ''),
          originalId: String(hit.originalId || ''),
          coverUrl: String(hit.coverUrl || ''),
          liked: Boolean(hit.liked),
        } : null);
        if (hit && hit.coverUrl) {
          let dirty = false;
          const patchCover = (list) => {
            if (!Array.isArray(list)) return;
            for (const t of list) if (t && !t.coverUrl && String(t.name || t.title || '').trim().toLowerCase() === cleanTitle.toLowerCase()) { t.coverUrl = String(hit.coverUrl); dirty = true; }
          };
          if (cache.daily) patchCover(cache.daily.tracks);
          for (const k of Object.keys(cache.plTracks || {})) patchCover(cache.plTracks[k] && cache.plTracks[k].tracks);
          if (dirty) saveCache();
        }
        if (hit && onStatusUpdate && lastWinMedia && lastWinMedia.found) try { onStatusUpdate(buildWinStatus(lastWinMedia)); } catch {}
      } else {
        metaLookupCache.set(key, null);
      }
      if (metaLookupCache.size > 64) metaLookupCache.delete(metaLookupCache.keys().next().value);
    }).catch(() => { metaLookupCache.set(key, null); }).finally(() => { metaLookupInFlight.delete(key); });
  }

  function buildWinStatus(wm) {
    const prefMode = (cache.prefs && cache.prefs.winMode) || 'cycle';
    const prefVol = cache.prefs && typeof cache.prefs.winVolume === 'number' ? cache.prefs.winVolume : 50;
    if (wm && wm.found) {
      let matched = findCachedTrackByMeta(wm.title, wm.artist);
      const key = `${String(wm.title || '').trim().toLowerCase()}|${String(wm.artist || '').trim().toLowerCase()}`;
      if ((!matched || !matched.coverUrl) && metaLookupCache.has(key)) {
        const looked = metaLookupCache.get(key);
        if (looked) matched = { ...(matched || {}), ...looked, liked: (matched && matched.liked) || looked.liked };
      } else if ((!matched || !matched.coverUrl) && wm.title) {
        scheduleMetaEnrich(wm.title, wm.artist);
      }
      return {
        ok: true,
        loggedIn: true,
        backend: 'win-client',
        playing: Boolean(wm.playing),
        paused: !wm.playing,
        playMode: prefMode,
        volume: prefVol,
        positionSec: 0,
        durationSec: 0,
        track: {
          title: wm.title || (matched ? (matched.name || matched.title || '') : ''),
          artist: wm.artist || (matched ? (matched.artist || matched.artists || '') : ''),
          coverUrl: matched ? String(matched.coverUrl || '') : '',
          encryptedId: matched ? String(matched.encryptedId || '') : '',
          originalId: matched ? String(matched.originalId || '') : '',
          liked: Boolean(matched && matched.liked),
        },
      };
    }
    return {
      ok: true,
      loggedIn: true,
      backend: 'win-client',
      playing: false,
      paused: false,
      playMode: prefMode,
      volume: prefVol,
      positionSec: 0,
      durationSec: 0,
      track: null,
    };
  }

  async function status({ fast = false } = {}) {
    if (!cachedLoginOk || (!preferWinClient && (now() - cachedLoginAt > 120_000))) {
      const st = ncmBridge ? await ncmBridge.status() : await run(['login', '--check', '--output', 'json']);
      if (!st.ok) return st;
      cachedLoginOk = true;
      cachedLoginAt = now();
    }
    if (preferWinClient) {
      if (fast) {
        const bg = typeof getCachedMedia === 'function' ? getCachedMedia() : null;
        if (bg && /cloudmusic|netease/i.test(String(bg.app || '')) && bg.title) {
          const wm = { found: true, playing: Boolean(bg.playing), paused: !bg.playing, app: bg.app, title: bg.title, artist: bg.artist || '' };
          lastWinMedia = wm;
          const stFast = buildWinStatus(wm);
          if (typeof onStatusUpdate === 'function') { try { onStatusUpdate(stFast); } catch {} }
          return stFast;
        }
        if (lastWinMedia) return buildWinStatus(lastWinMedia);
      }
      const wm = await pollWinMedia().catch(() => null);
      if (wm) lastWinMedia = wm;
      const stRes = buildWinStatus(wm);
      if (typeof onStatusUpdate === 'function') { try { onStatusUpdate(stRes); } catch {} }
      return stRes;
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

  async function daily({ force = false, allowStale = false } = {}) {
    const today = localDateKey(now());
    if (!force && cache.daily && cache.daily.date === today && Array.isArray(cache.daily.tracks)) {
      return { ok: true, cached: true, stale: false, tracks: cache.daily.tracks };
    }
    if (!force && allowStale && cache.daily && Array.isArray(cache.daily.tracks) && cache.daily.tracks.length) {
      return { ok: true, cached: true, stale: true, tracks: cache.daily.tracks };
    }
    const r = await run(['recommend', 'daily', '--output', 'json']);
    if (!r.ok) return r;
    const tracks = extractTracks(r.parsed, r.stdout).all;
    cache.daily = { date: today, at: now(), tracks };
    saveCache();
    return { ok: true, cached: false, stale: false, tracks };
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

  async function search(keyword, type = 'song') {
    const kw = String(keyword || '').trim().slice(0, 80);
    const cleanType = type === 'playlist' || type === 'album' ? type : 'song';
    if (!kw) return { ok: true, type: cleanType, tracks: [], playlists: [], albums: [] };
    const r = await run(['search', cleanType, '--keyword', kw, '--userInput', kw, '--output', 'json']);
    if (!r.ok) return r;
    if (cleanType === 'playlist') return { ok: true, type: 'playlist', playlists: extractPlaylists(r.parsed) };
    if (cleanType === 'album') return { ok: true, type: 'album', albums: extractAlbums(r.parsed) };
    return { ok: true, type: 'song', tracks: extractTracks(r.parsed, r.stdout).all };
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
            coverUrl: String(track.coverUrl || ''),
            encryptedId: encId,
            originalId: origId,
          };
          lastWinMedia = { found: true, playing: true, paused: false, app: 'cloudmusic.exe', title: lastLaunchedTrack.title, artist: lastLaunchedTrack.artist };
          if (typeof onStatusUpdate === 'function') {
            try { onStatusUpdate(buildWinStatus(lastWinMedia)); } catch {}
          }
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

  async function playPlaylist(pl, kind = 'playlist') {
    if (!pl || typeof pl !== 'object') return { ok: false, msg: '无效歌单' };
    const origId = String(pl.originalId || '').trim();
    const resType = kind === 'album' || pl.type === 'album' ? 'album' : 'playlist';
    const resLabel = resType === 'album' ? '专辑' : '歌单';
    if (preferWinClient && origId) {
      const url = buildOrpheusUrl(resType, origId);
      if (url) {
        try {
          await openExternal(url);
          lastLaunchedTrack = null;
          if (typeof onPlaybackAction === 'function') onPlaybackAction();
          return { ok: true, playlist: pl, backend: 'win-client', url, msg: `正在网易云桌面端播放${resLabel}：${pl.name || ''} ♪` };
        } catch {}
      }
    }
    const args = ['play', `--${resType}`];
    if (pl.encryptedId) args.push('--encrypted-id', String(pl.encryptedId));
    if (origId) args.push('--original-id', origId);
    args.push('--output', 'json');
    const r = await run(args);
    if (r.ok) return { ok: true, playlist: pl, backend: 'mpv', msg: `正在播放${resLabel}：${pl.name || ''} ♪` };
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

  async function queueNext(input) {
    if (!preferWinClient) return { ok: false, msg: '当前仅 Windows 桌面端支持下一首插队' };
    const items = Array.isArray(input) ? input : (input ? [input] : []);
    const ids = items.map((t) => (typeof t === 'object' ? String(t.originalId || '').trim() : String(t || '').trim())).filter(Boolean);
    if (!ids.length) return { ok: false, msg: '缺少歌曲数字 ID，无法加入下一首播放' };
    const url = buildOrpheusQueueNextUrl(ids);
    try {
      await openExternal(url);
      const label = items.length === 1 && items[0] && (items[0].name || items[0].title)
        ? `已将「${items[0].name || items[0].title}」加入下一首播放 ♪`
        : `已将 ${ids.length} 首歌曲加入下一首播放队列 ♪`;
      return { ok: true, count: ids.length, backend: 'win-client', url, msg: label };
    } catch (err) {
      return { ok: false, msg: `加入下一首播放失败：${err && err.message ? err.message : '未知错误'}` };
    }
  }

  async function playDailyAll(tracksArg) {
    let list = Array.isArray(tracksArg) && tracksArg.length ? tracksArg : null;
    if (!list) {
      const dr = await daily({ force: false });
      if (!dr.ok) return dr;
      list = dr.tracks || [];
    }
    const valid = list.filter((t) => t && t.originalId);
    if (!valid.length) return { ok: false, msg: '今日推荐暂无可播放曲目' };
    const firstRes = await playTrack(valid[0]);
    if (!firstRes.ok) return firstRes;
    const restIds = valid.slice(1, 30).map((t) => String(t.originalId));
    if (preferWinClient && restIds.length) {
      const qUrl = buildOrpheusQueueNextUrl(restIds);
      // Small delay so CloudMusic finishes initializing track 1 before appending queue
      await new Promise((r) => setTimeout(r, 550));
      try { await openExternal(qUrl); } catch {}
    }
    return {
      ok: true,
      backend: firstRes.backend,
      count: valid.length,
      msg: `正在连播今日推荐（首曲：${valid[0].name || valid[0].title || ''}，队列共 ${Math.min(valid.length, 30)} 首）♪`,
    };
  }

  async function downloadItem(item, type = 'song') {
    if (!preferWinClient) return { ok: false, msg: '仅 Windows 桌面端支持拉起下载' };
    const origId = String((item && item.originalId) || '').trim();
    if (!origId) return { ok: false, msg: '缺少资源数字 ID，无法下载' };
    const url = buildOrpheusUrl(type, origId, 'download');
    try {
      await openExternal(url);
      return { ok: true, backend: 'win-client', url, msg: `已在网易云客户端开始下载：${item.name || item.title || '资源'} ↓` };
    } catch (err) {
      return { ok: false, msg: `触发下载失败：${err && err.message ? err.message : '未知错误'}` };
    }
  }

  async function control(cmd, value) {
    if (preferWinClient) {
      if (cmd === 'volume') {
        const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
        const url = buildOrpheusVolumeUrl(v);
        try {
          await openExternal(url);
          if (!cache.prefs) cache.prefs = { winMode: 'cycle', winVolume: v };
          cache.prefs.winVolume = v;
          saveCache();
          return { ok: true, cmd: 'volume', value: v, backend: 'win-client', url, msg: `网易云音量已设为 ${v}%` };
        } catch (err) {
          return { ok: false, msg: `设置音量失败：${err && err.message ? err.message : '未知错误'}` };
        }
      }
      if (cmd === 'mode') {
        const m = String(value || '').trim().toLowerCase();
        const url = buildOrpheusModeUrl(m);
        if (!url) return { ok: false, msg: `不支持的循环模式：${m}` };
        try {
          await openExternal(url);
          if (!cache.prefs) cache.prefs = { winMode: m, winVolume: 50 };
          cache.prefs.winMode = m;
          saveCache();
          return { ok: true, cmd: 'mode', value: m, backend: 'win-client', url, msg: `已切换播放模式：${MODE_LABELS[m] || m}` };
        } catch (err) {
          return { ok: false, msg: `切换循环模式失败：${err && err.message ? err.message : '未知错误'}` };
        }
      }
      if (cmd === 'seek') {
        const url = buildOrpheusSeekUrl(value);
        if (!url) return { ok: false, msg: '无效的进度跳转参数' };
        try {
          await openExternal(url);
          const lbl = typeof value === 'string' && /^[+-]/.test(value.trim())
            ? (value.trim().startsWith('-') ? `已快退 ${value.trim().slice(1)} 秒` : `已快进 ${value.trim().slice(1)} 秒`)
            : `已跳转至 ${Math.round(Number(value) || 0)} 秒`;
          return { ok: true, cmd: 'seek', value, backend: 'win-client', url, msg: lbl };
        } catch (err) {
          return { ok: false, msg: `进度跳转失败：${err && err.message ? err.message : '未知错误'}` };
        }
      }
      if (cmd === 'clearQueue') {
        const url = buildOrpheusClearQueueUrl();
        try {
          await openExternal(url);
          return { ok: true, cmd: 'clearQueue', backend: 'win-client', url, msg: '已清空网易云当前播放队列' };
        } catch (err) {
          return { ok: false, msg: `清空队列失败：${err && err.message ? err.message : '未知错误'}` };
        }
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

  async function lyric(track) {
    let sid = String((track && (track.encryptedId || track.id)) || '').trim();
    const title = String((track && (track.name || track.title)) || '').trim();
    const artist = String((track && (track.artist || track.artists)) || '').trim();
    if (!sid && title) {
      const hit = findCachedTrackByMeta(title, artist);
      if (hit && hit.encryptedId) sid = String(hit.encryptedId).trim();
      else {
        const key = `${title.toLowerCase()}|${artist.toLowerCase()}`;
        const looked = metaLookupCache.get(key);
        if (looked && looked.encryptedId) sid = looked.encryptedId;
        else {
          const sr = await search(artist ? `${title} ${artist}` : title);
          if (sr.ok && Array.isArray(sr.tracks) && sr.tracks.length) {
            const exact = sr.tracks.find((x) => String(x.name || '').trim().toLowerCase() === title.toLowerCase()) || sr.tracks[0];
            if (exact && exact.encryptedId) sid = String(exact.encryptedId).trim();
          }
        }
      }
    }
    if (!sid) return { ok: false, lines: [], msg: '暂无歌曲 ID，无法加载歌词' };
    if (!cache.lyrics) cache.lyrics = {};
    const hitCache = cache.lyrics[sid];
    if (hitCache && Array.isArray(hitCache.lines)) {
      return { ok: true, cached: true, songId: sid, lines: hitCache.lines, plain: hitCache.plain || '', noLyric: Boolean(hitCache.noLyric) };
    }
    const r = await run(['song', 'lyric', '--songId', sid, '--output', 'json']);
    if (!r.ok) return { ok: false, lines: [], msg: r.msg || '获取歌词失败' };
    const d = (r.parsed && (r.parsed.data || r.parsed)) || {};
    const lines = mergeLyrics(d.lyric || '', d.transLyric || '');
    const plain = String(d.txtLyric || '').trim();
    const noLyric = Boolean(d.noLyric || d.pureMusic || (!lines.length && !plain));
    cache.lyrics[sid] = { at: now(), lines, plain, noLyric };
    saveCache();
    return { ok: true, cached: false, songId: sid, lines, plain, noLyric };
  }

  async function dispatch(req) {
    if (!req || typeof req !== 'object') return { ok: false, msg: 'invalid request' };
    const force = Boolean(req.force);
    switch (req.op) {
      case 'status': return status({ fast: Boolean(req.fast) });
      case 'daily': return daily({ force, allowStale: Boolean(req.allowStale) });
      case 'recommendPlaylists': return recommendPlaylists({ force });
      case 'myPlaylists': return myPlaylists({ force });
      case 'playlistTracks': return playlistTracks(req.playlist, { force });
      case 'search': return search(req.keyword, req.searchType || req.type || 'song');
      case 'lyric': return lyric(req.track);
      case 'playTrack': return playTrack(req.track);
      case 'playPlaylist': return playPlaylist(req.playlist || req.album, req.type || 'playlist');
      case 'playDailyAll': return playDailyAll(req.tracks);
      case 'queueNext': return queueNext(req.tracks || req.track);
      case 'download': return downloadItem(req.track || req.playlist, req.type || (req.playlist ? 'playlist' : 'song'));
      case 'addToPlaylist': return addToPlaylist(req.playlistId, req.track);
      case 'likeTrack': return likeTrack(req.track, Boolean(req.dislike));
      case 'control': return control(req.cmd, req.value);
      default: return { ok: false, msg: `unknown ncm op: ${req.op}` };
    }
  }

  return { status, daily, recommendPlaylists, myPlaylists, playlistTracks, search, lyric, playTrack, playPlaylist, playDailyAll, queueNext, downloadItem, addToPlaylist, likeTrack, control, dispatch };
}

module.exports = { createNcmPanelApi, splitTitleArtist, parseLrc, mergeLyrics };
