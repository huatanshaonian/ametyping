// NetEase Cloud Music CLI (@music163/ncm-cli v0.1.7) bridge for Desktop Femme Pet.
// Invokes globally installed ncm-cli cleanly via Node without cmd.exe console flash on Windows,
// handles unconfigured / unauthenticated states gracefully, and dispatches whitelisted ncm_* actions.
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  buildOrpheusUrl,
  buildOrpheusQueueNextUrl,
  defaultOpenExternal,
  controlWindowsCloudMusic,
} = require('./ncm-win-client');

const SETUP_MSG = '网易云 CLI 尚未完成配置/登录，请先在终端运行 ncm-cli configure 和 ncm-cli login 扫码授权哦 Darling〜';
const NOT_INSTALLED_MSG = '尚未检测到 @music163/ncm-cli，请先在终端运行 npm install -g @music163/ncm-cli 安装哦 Darling〜';
const RATE_LIMIT_MSG = '网易云开放平台请求总量超限，请稍后再试哦 Darling〜';
const LIKE_UNSUPPORTED_MSG = '当前 ncm-cli 非交互模式暂不支持直接红心收藏，可在终端打开 ncm-cli tui 按 H 键收藏，或在网易云客户端点击红心哦 Darling〜';

const CONTROL_CMDS = {
  pause: '已经帮你暂停网易云播放啦 Darling〜',
  resume: '继续为你播放网易云音乐啦 Darling〜',
  next: '已经切到下一首啦 Darling〜',
  prev: '已经切回上一首啦 Darling〜',
};

const LIKED_PLAYLIST_RE = /^(我喜欢的音乐|我喜欢|喜欢|红心|红心歌单|红心音乐|收藏|liked?|favorites?)$/i;

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

function resolveNcmCliEntry() {
  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'npm', 'node_modules', '@music163', 'ncm-cli', 'dist', 'index.js'));
  } else {
    candidates.push(
      '/usr/local/lib/node_modules/@music163/ncm-cli/dist/index.js',
      '/usr/lib/node_modules/@music163/ncm-cli/dist/index.js'
    );
  }
  if (process.env.NPM_CONFIG_PREFIX) {
    candidates.push(
      path.join(process.env.NPM_CONFIG_PREFIX, 'node_modules', '@music163', 'ncm-cli', 'dist', 'index.js'),
      path.join(process.env.NPM_CONFIG_PREFIX, 'lib', 'node_modules', '@music163', 'ncm-cli', 'dist', 'index.js')
    );
  }
  candidates.push(path.join(path.dirname(process.execPath), 'node_modules', '@music163', 'ncm-cli', 'dist', 'index.js'));
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return '';
}

function createDefaultExecCli({ timeoutMs = 15000, cliEntry = '' } = {}) {
  return function execCli(args, opts = {}) {
    const timeout = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutMs;
    const entry = cliEntry || resolveNcmCliEntry();
    const mpvDir = 'C:\\Program Files\\MPV Player';
    const curPath = process.env.PATH || process.env.Path || '';
    const mergedPath = process.platform === 'win32' && !curPath.toLowerCase().includes(mpvDir.toLowerCase())
      ? `${mpvDir};${curPath}`
      : curPath;
    const env = {
      ...process.env,
      PATH: mergedPath,
      Path: mergedPath,
      LANG: process.env.LANG || 'C.UTF-8',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    };

    function runFile(cmd, argv, extra = {}) {
      return new Promise((resolve) => {
        cp.execFile(
          cmd,
          argv,
          {
            timeout,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            encoding: 'utf8',
            env: extra.env || env,
            shell: Boolean(extra.shell),
          },
          (error, stdout, stderr) => {
            resolve({
              code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
              stdout: String(stdout || ''),
              stderr: String(stderr || ''),
              error: error || null,
              errnoCode: error && typeof error.code === 'string' ? error.code : '',
            });
          }
        );
      });
    }

    return (async () => {
      if (entry) {
        let res = await runFile('node', [entry, ...args]);
        if (res.errnoCode === 'ENOENT') {
          // Fallback inside packaged Electron where `node` may not be in PATH
          res = await runFile(process.execPath, [entry, ...args], {
            env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
          });
        }
        return res;
      }
      const res = await runFile('ncm-cli', args, { shell: process.platform === 'win32' });
      if (res.errnoCode === 'ENOENT' || /not recognized|command not found|找不到/i.test(res.stderr)) {
        return { ...res, notInstalled: true };
      }
      return res;
    })();
  };
}

function parseCliJson(raw) {
  const clean = stripAnsi(raw).trim();
  if (!clean) return null;
  try {
    return JSON.parse(clean);
  } catch {}
  // Scan from first '{' or '[' to last matching '}' or ']' in case logs precede/follow JSON
  const firstObj = clean.indexOf('{');
  const firstArr = clean.indexOf('[');
  const starts = [firstObj, firstArr].filter((i) => i >= 0).sort((a, b) => a - b);
  for (const s of starts) {
    const closeChar = clean[s] === '{' ? '}' : ']';
    const e = clean.lastIndexOf(closeChar);
    if (e > s) {
      try {
        return JSON.parse(clean.slice(s, e + 1));
      } catch {}
    }
  }
  return null;
}

function detectSetupError(res, parsed) {
  const parts = [
    res && res.stdout,
    res && res.stderr,
    res && res.error && res.error.message,
    parsed && parsed.message,
    parsed && parsed.error,
    parsed && parsed.msg,
  ].filter(Boolean);
  const text = stripAnsi(parts.join('\n'));
  if (/API\s*key\s*未设置|ncm-cli\s+configure|未配置\s*(appId|privateKey|API)/i.test(text)) {
    return { needSetup: 'configure', msg: SETUP_MSG };
  }
  if (/未登录|请先登录|请执行\s*ncm-cli\s+login|未授权|unauthorized|token\s*(已?过期|无效)/i.test(text)) {
    return { needSetup: 'login', msg: SETUP_MSG };
  }
  if (parsed && parsed.success === false && /登录|login|授权/i.test(String(parsed.message || ''))) {
    return { needSetup: 'login', msg: SETUP_MSG };
  }
  return null;
}

function isUnknownCommand(res, parsed) {
  const text = stripAnsi([res && res.stdout, res && res.stderr, parsed && parsed.message].filter(Boolean).join('\n'));
  return /unknown command|未知命令|too many arguments|did you mean|not found/i.test(text);
}

function isRateLimited(res, parsed) {
  const text = stripAnsi([res && res.stdout, res && res.stderr, parsed && parsed.message].filter(Boolean).join('\n'));
  return /请求总量超限/.test(text);
}

function isHex32(v) {
  return typeof v === 'string' && /^[0-9a-fA-F]{32}$/.test(v.trim());
}

function isDigits(v) {
  return (typeof v === 'number' && Number.isFinite(v) && v > 0)
    || (typeof v === 'string' && /^\d+$/.test(v.trim()));
}

function formatArtists(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .map((a) => (typeof a === 'string' ? a : (a && (a.name || a.artistName)) || ''))
      .filter(Boolean)
      .join(' / ');
  }
  if (typeof raw === 'object' && raw.name) return String(raw.name).trim();
  return '';
}

function normalizeTrack(t) {
  if (!t || typeof t !== 'object') return null;
  const encryptedId = String(
    t.encryptedId || t.encryptId || t.songEncryptedId || t.encId || (isHex32(t.id) ? t.id : '')
  ).trim();
  const originalIdRaw = t.originalId ?? t.originId ?? t.rawId ?? t.songId ?? (isDigits(t.id) ? t.id : '');
  const originalId = originalIdRaw !== '' && originalIdRaw !== null && originalIdRaw !== undefined
    ? String(originalIdRaw).trim()
    : '';
  if (!encryptedId && !originalId) return null;
  const name = String(t.name || t.songName || t.title || '').trim();
  const artists = formatArtists(t.artists || t.ar || t.artistNames || t.artistName || t.artist);
  const album = typeof t.album === 'string'
    ? t.album.trim()
    : String((t.album && t.album.name) || (t.al && t.al.name) || t.albumName || '').trim();
  const visible = t.visible !== false && t.playable !== false;
  const rawCover = String(
    t.coverImgUrl || t.picUrl || (t.album && (t.album.picUrl || t.album.coverImgUrl)) || (t.al && t.al.picUrl) || ''
  ).trim();
  const coverUrl = rawCover ? rawCover.replace(/^http:\/\//i, 'https://') : '';
  return {
    name: name || '未知歌曲',
    artists,
    artist: artists,
    album,
    coverUrl,
    encryptedId,
    originalId,
    durationMs: Number(t.duration || 0) || 0,
    liked: Boolean(t.liked),
    visible,
    url: originalId ? `https://music.163.com/#/song?id=${originalId}` : '',
    jumpUrl: originalId ? `orpheus://song/${originalId}` : '',
  };
}

function extractTracks(parsed, stdout = '') {
  const candidates = [];
  if (Array.isArray(parsed)) {
    candidates.push(...parsed);
  } else if (parsed && typeof parsed === 'object') {
    const pools = [
      parsed.songs,
      parsed.tracks,
      parsed.list,
      parsed.items,
      parsed.dailySongs,
      parsed.data && parsed.data.records,
      parsed.data && parsed.data.songs,
      parsed.data && parsed.data.tracks,
      parsed.data && parsed.data.dailySongs,
      parsed.data && parsed.data.recommend,
      parsed.data && parsed.data.list,
      parsed.data && parsed.data.items,
      parsed.data && parsed.data.result && parsed.data.result.songs,
      parsed.result && parsed.result.songs,
      Array.isArray(parsed.data) ? parsed.data : null,
    ];
    for (const pool of pools) {
      if (Array.isArray(pool) && pool.length) {
        candidates.push(...pool);
        break;
      }
    }
  }
  const all = candidates.map(normalizeTrack).filter(Boolean);
  if (!all.length && stdout) {
    // Fallback for human-formatted CLI output containing explicit play flags
    const clean = stripAnsi(stdout);
    const encMatch = /--encrypted-id\s+([0-9a-fA-F]{16,64})/.exec(clean);
    const origMatch = /--original-id\s+(\d+)/.exec(clean);
    if (encMatch || origMatch) {
      all.push({
        name: '搜索结果歌曲',
        artists: '',
        album: '',
        encryptedId: encMatch ? encMatch[1] : '',
        originalId: origMatch ? origMatch[1] : '',
        visible: true,
        url: origMatch ? `https://music.163.com/#/song?id=${origMatch[1]}` : '',
      });
    }
  }
  const playable = all.filter((t) => t.visible);
  return { all, playable };
}

function normalizePlaylist(p) {
  if (!p || typeof p !== 'object') return null;
  const encryptedId = String(
    p.encryptedId || p.encryptId || p.playlistEncryptedId || (isHex32(p.id) ? p.id : '')
  ).trim();
  const originalIdRaw = p.originalId ?? p.originId ?? p.playlistId ?? (isDigits(p.id) ? p.id : '');
  const originalId = originalIdRaw !== '' && originalIdRaw !== null && originalIdRaw !== undefined
    ? String(originalIdRaw).trim()
    : '';
  if (!encryptedId && !originalId) return null;
  const rawCover = String(p.coverImgUrl || p.picUrl || '').trim();
  const coverUrl = rawCover ? rawCover.replace(/^http:\/\//i, 'https://') : '';
  return {
    name: String(p.name || p.playlistName || p.title || '').trim() || '网易云歌单',
    coverUrl,
    encryptedId,
    originalId,
    specialType: Number(p.specialType || 0),
    trackCount: Number(p.trackCount || 0),
    url: originalId ? `https://music.163.com/#/playlist?id=${originalId}` : '',
  };
}

function extractPlaylists(parsed) {
  if (!parsed) return [];
  const pools = [
    Array.isArray(parsed) ? parsed : null,
    parsed.playlists,
    parsed.playlist,
    parsed.list,
    parsed.items,
    parsed.data && parsed.data.records,
    parsed.data && parsed.data.playlists,
    parsed.data && parsed.data.playlist,
    parsed.data && parsed.data.list,
    parsed.data && parsed.data.items,
    parsed.data && parsed.data.result && parsed.data.result.playlists,
    parsed.result && parsed.result.playlists,
    Array.isArray(parsed.data) ? parsed.data : null,
    parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) && (parsed.data.id || parsed.data.originalId) ? [parsed.data] : null,
  ];
  for (const pool of pools) {
    if (Array.isArray(pool) && pool.length) {
      return pool.map(normalizePlaylist).filter(Boolean);
    }
  }
  return [];
}

function extractAlbums(parsed) {
  if (!parsed) return [];
  const pools = [
    Array.isArray(parsed) ? parsed : null,
    parsed.albums,
    parsed.data && parsed.data.records,
    parsed.data && parsed.data.albums,
    parsed.result && parsed.result.albums,
    Array.isArray(parsed.data) ? parsed.data : null,
  ];
  for (const pool of pools) {
    if (!Array.isArray(pool) || !pool.length) continue;
    return pool.map((a) => {
      if (!a || typeof a !== 'object') return null;
      const encryptedId = String(a.encryptedId || (isHex32(a.id) ? a.id : '')).trim();
      const origRaw = a.originalId ?? a.albumId ?? (isDigits(a.id) ? a.id : '');
      const originalId = origRaw !== '' && origRaw !== null && origRaw !== undefined ? String(origRaw).trim() : '';
      if (!encryptedId && !originalId) return null;
      const rawCover = String(a.coverImgUrl || a.picUrl || '').trim();
      return {
        name: String(a.name || a.albumName || '').trim() || '网易云专辑',
        artist: formatArtists(a.artists || a.artist),
        coverUrl: rawCover ? rawCover.replace(/^http:\/\//i, 'https://') : '',
        encryptedId,
        originalId,
        type: 'album',
      };
    }).filter(Boolean);
  }
  return [];
}

function extractCurrentTrack(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const raw = parsed.current || parsed.track || parsed.song || (parsed.data && (parsed.data.current || parsed.data.track || parsed.data.song || parsed.data));
  if (!raw || typeof raw !== 'object') return null;
  const t = normalizeTrack(raw);
  if (t) return t;
  const name = String(raw.title || raw.name || raw.songName || '').trim();
  if (!name) return null;
  return {
    name,
    artists: formatArtists(raw.artists || raw.artist),
    album: '',
    encryptedId: '',
    originalId: '',
    visible: true,
    url: '',
  };
}

function buildPlaySongArgs(track) {
  const args = ['play', '--song'];
  if (track.encryptedId) args.push('--encrypted-id', track.encryptedId);
  if (track.originalId) args.push('--original-id', track.originalId);
  args.push('--output', 'json');
  return args;
}

function buildPlayPlaylistArgs(pl) {
  const args = ['play', '--playlist'];
  if (pl.encryptedId) args.push('--encrypted-id', pl.encryptedId);
  if (pl.originalId) args.push('--original-id', pl.originalId);
  args.push('--output', 'json');
  return args;
}

function formatTrackLabel(track) {
  return track.artists ? `《${track.name}》— ${track.artists}` : `《${track.name}》`;
}

function createNcmBridge({
  execCli,
  timeoutMs = 15000,
  cliEntry = '',
  preferWinClient = false,
  openExternal = defaultOpenExternal,
  controlWinMedia = controlWindowsCloudMusic,
} = {}) {
  const run = typeof execCli === 'function'
    ? execCli
    : createDefaultExecCli({ timeoutMs, cliEntry });

  async function tryWinOrpheus(type, originalId) {
    if (!preferWinClient || !originalId) return false;
    const url = buildOrpheusUrl(type, originalId);
    if (!url) return false;
    try { await openExternal(url); return true; } catch { return false; }
  }

  let cachedCommands = null;
  let cachedCommandsAt = 0;

  async function invoke(args, opts = {}) {
    const raw = await run(args, { timeoutMs: opts.timeoutMs || timeoutMs });
    const res = raw && typeof raw === 'object'
      ? {
          code: typeof raw.code === 'number' ? raw.code : 0,
          stdout: String(raw.stdout || ''),
          stderr: String(raw.stderr || ''),
          error: raw.error || null,
          notInstalled: Boolean(raw.notInstalled),
        }
      : { code: 1, stdout: '', stderr: String(raw || ''), error: null, notInstalled: false };
    const parsed = parseCliJson(res.stdout);
    const setup = res.notInstalled ? null : detectSetupError(res, parsed);
    const rateLimited = !res.notInstalled && isRateLimited(res, parsed);
    const failed = res.notInstalled || Boolean(setup) || rateLimited || res.code !== 0 || (parsed && parsed.success === false);
    const errMsg = stripAnsi(
      (parsed && (parsed.message || parsed.error || parsed.msg))
      || res.stderr
      || (res.error && res.error.message)
      || res.stdout
    ).trim();
    return { res, parsed, setup, rateLimited, failed, errMsg };
  }

  function guardResult(r) {
    if (r.res.notInstalled) return { ok: false, needSetup: 'install', msg: NOT_INSTALLED_MSG };
    if (r.setup) return { ok: false, needSetup: r.setup.needSetup, msg: r.setup.msg };
    if (r.rateLimited) return { ok: false, rateLimited: true, msg: RATE_LIMIT_MSG };
    return null;
  }

  async function discoverCommands() {
    if (cachedCommands && Date.now() - cachedCommandsAt < 5 * 60 * 1000) return cachedCommands;
    const r = await invoke(['commands']);
    if (r.failed) return [];
    const found = new Set();
    const text = stripAnsi(r.res.stdout);
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:ncm-cli\s+)?([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)\b/i.exec(line);
      if (m) found.add(m[1].trim().toLowerCase());
    }
    if (r.parsed) {
      const walk = (node, prefix = '') => {
        if (!node) return;
        if (Array.isArray(node)) {
          for (const item of node) walk(item, prefix);
        } else if (typeof node === 'string') {
          found.add((prefix ? `${prefix} ${node}` : node).trim().toLowerCase());
        } else if (typeof node === 'object') {
          const name = String(node.name || node.command || '').trim().toLowerCase();
          const cur = name ? (prefix ? `${prefix} ${name}` : name) : prefix;
          if (cur) found.add(cur);
          if (Array.isArray(node.subcommands)) walk(node.subcommands, cur);
          if (Array.isArray(node.commands)) walk(node.commands, cur);
        }
      };
      walk(r.parsed.data || r.parsed.commands || r.parsed);
    }
    cachedCommands = [...found];
    cachedCommandsAt = Date.now();
    return cachedCommands;
  }

  async function status() {
    const r = await invoke(['login', '--check', '--output', 'json']);
    if (r.res.notInstalled) {
      return { ok: false, installed: false, configured: false, loggedIn: false, needSetup: 'install', msg: NOT_INSTALLED_MSG };
    }
    if (r.setup) {
      return {
        ok: false,
        installed: true,
        configured: r.setup.needSetup !== 'configure',
        loggedIn: false,
        needSetup: r.setup.needSetup,
        msg: r.setup.msg,
      };
    }
    if (r.rateLimited) {
      return { ok: false, installed: true, configured: true, loggedIn: true, rateLimited: true, msg: RATE_LIMIT_MSG };
    }
    const loggedIn = Boolean(
      (r.parsed && (r.parsed.success === true || r.parsed.loggedIn === true || r.parsed.isLogin === true))
      || (r.res.code === 0 && !r.parsed && /已登录|logged\s*in/i.test(r.res.stdout))
    );
    if (!loggedIn) {
      return { ok: false, installed: true, configured: true, loggedIn: false, needSetup: 'login', msg: SETUP_MSG };
    }
    const st = preferWinClient ? { parsed: null } : await invoke(['state', '--output', 'json']);
    return {
      ok: true,
      installed: true,
      configured: true,
      loggedIn: true,
      state: st.parsed || null,
      track: extractCurrentTrack(st.parsed),
      msg: '网易云 CLI 已登录就绪〜',
    };
  }

  async function playQuery(keyword) {
    const cleanKw = String(keyword || '').trim().slice(0, 100);
    if (!cleanKw) {
      return { ok: false, msg: '想听哪首歌呀 Darling？告诉我歌名或歌手就行〜' };
    }
    const searchRes = await invoke([
      'search', 'song',
      '--keyword', cleanKw,
      '--userInput', `搜索并播放 ${cleanKw}`,
      '--output', 'json',
    ]);
    const blocked = guardResult(searchRes);
    if (blocked) return blocked;
    if (searchRes.failed) {
      return { ok: false, msg: `网易云搜索「${cleanKw}」失败：${searchRes.errMsg || '未知错误'}` };
    }

    const { all, playable } = extractTracks(searchRes.parsed, searchRes.res.stdout);
    const pool = preferWinClient ? (playable.length ? playable : all) : playable;
    if (!pool.length) {
      if (all.length) return { ok: false, msg: `搜到了「${cleanKw}」，但网易云暂时没有可播放版权曲目哦 Darling〜` };
      return { ok: false, msg: `网易云里没搜到「${cleanKw}」相关歌曲呢 Darling〜` };
    }
    const kwLow = cleanKw.toLowerCase();
    const artistHits = pool.filter((t) => String(t.artist || t.artists || '').toLowerCase().includes(kwLow));
    const ranked = (preferWinClient && artistHits.length >= 2) ? artistHits : pool;
    const track = ranked[0];
    if (await tryWinOrpheus('song', track.originalId)) {
      const restIds = ranked.slice(1, 8).map((t) => t.originalId).filter(Boolean);
      if (restIds.length) {
        const qUrl = buildOrpheusQueueNextUrl(restIds);
        setTimeout(() => { try { openExternal(qUrl); } catch {} }, 550);
      }
      const tail = restIds.length ? `，并已把其余 ${restIds.length} 首加入下一首队列` : '';
      return { ok: true, track, queuedCount: restIds.length, backend: 'win-client', msg: `正在网易云桌面端为你播放${formatTrackLabel(track)}${tail}〜` };
    }
    const playRes = await invoke(buildPlaySongArgs(track));
    const playBlocked = guardResult(playRes);
    if (playBlocked) return { ...playBlocked, track };
    if (playRes.failed) return { ok: false, track, msg: `播放${formatTrackLabel(track)}失败：${playRes.errMsg || '请检查本地 mpv/播放器配置'}` };
    return { ok: true, track, msg: `正在为你播放${formatTrackLabel(track)}〜` };
  }

  async function playDaily() {
    const cmds = await discoverCommands();
    const candidates = [];
    const dynDaily = cmds.find((c) => /recommend\s+daily|daily/i.test(c));
    if (dynDaily) candidates.push(dynDaily.split(/\s+/));
    candidates.push(['recommend', 'daily'], ['daily']);

    let dailyRes = null;
    const tried = new Set();
    for (const parts of candidates) {
      const key = parts.join(' ');
      if (tried.has(key)) continue;
      tried.add(key);
      const r = await invoke([...parts, '--userInput', '获取并播放每日推荐歌曲', '--output', 'json']);
      const blocked = guardResult(r);
      if (blocked) return blocked;
      dailyRes = r;
      if (!r.failed) break;
      if (!isUnknownCommand(r.res, r.parsed)) break;
    }

    if (!dailyRes || dailyRes.failed) {
      if (dailyRes && isUnknownCommand(dailyRes.res, dailyRes.parsed)) {
        return {
          ok: false,
          unsupported: true,
          msg: '当前 ncm-cli 未注册每日推荐动态命令，请检查登录状态或更新 @music163/ncm-cli 哦 Darling〜',
        };
      }
      return { ok: false, msg: `获取每日推荐失败：${(dailyRes && dailyRes.errMsg) || '未知错误'}` };
    }

    const { all: dailyAll, playable: dailyPlayable } = extractTracks(dailyRes.parsed, dailyRes.res.stdout);
    const dailyList = preferWinClient ? (dailyPlayable.length ? dailyPlayable : dailyAll) : dailyPlayable;
    if (!dailyList.length) {
      const pls = extractPlaylists(dailyRes.parsed);
      if (pls.length) {
        const plRes = await invoke(buildPlayPlaylistArgs(pls[0]));
        const plBlocked = guardResult(plRes);
        if (plBlocked) return plBlocked;
        if (plRes.failed) return { ok: false, msg: `播放每日推荐失败：${plRes.errMsg || '未知错误'}` };
        return { ok: true, playlist: pls[0], msg: '已为 Darling 开启今天的每日推荐〜' };
      }
      return { ok: false, msg: '今天的每日推荐里暂时没有可播放歌曲呢 Darling〜' };
    }
    const first = dailyList[0];
    if (await tryWinOrpheus('song', first.originalId)) {
      const restIds = dailyList.slice(1, 30).map((t) => t.originalId).filter(Boolean);
      if (restIds.length) { const qUrl = buildOrpheusQueueNextUrl(restIds); setTimeout(() => { try { openExternal(qUrl); } catch {} }, 550); }
      return { ok: true, track: first, queuedCount: restIds.length, totalFound: dailyList.length, backend: 'win-client', msg: `已为 Darling 在网易云桌面端开启每日推荐连播，第一首是${formatTrackLabel(first)}〜` };
    }
    const playRes = await invoke(buildPlaySongArgs(first));
    const playBlocked = guardResult(playRes);
    if (playBlocked) return { ...playBlocked, track: first };
    if (playRes.failed) return { ok: false, track: first, msg: `播放每日推荐失败：${playRes.errMsg || '请检查本地 mpv/播放器配置'}` };
    let queuedCount = 0;
    for (const nextTrack of dailyList.slice(1, 5)) {
      const qArgs = ['queue', 'add'];
      if (nextTrack.encryptedId) qArgs.push('--encrypted-id', nextTrack.encryptedId);
      if (nextTrack.originalId) qArgs.push('--original-id', nextTrack.originalId);
      qArgs.push('--output', 'json');
      const qRes = await invoke(qArgs);
      if (!qRes.failed) queuedCount += 1;
    }
    return { ok: true, track: first, queuedCount, totalFound: dailyList.length, msg: `已为 Darling 开启今天的每日推荐，第一首是${formatTrackLabel(first)}〜` };
  }

  async function playPlaylist(query) {
    const cleanQuery = String(query || '').trim().slice(0, 100);
    const wantLiked = !cleanQuery || LIKED_PLAYLIST_RE.test(cleanQuery);
    const pickMatch = (list) => {
      if (!list.length) return null;
      if (wantLiked) return list.find((p) => p.specialType === 5) || list.find((p) => /我喜欢的音乐|红心|喜欢/i.test(p.name)) || list[0];
      const lower = cleanQuery.toLowerCase();
      return list.find((p) => p.name.toLowerCase() === lower) || list.find((p) => p.name.toLowerCase().includes(lower)) || null;
    };

    let target = null;
    if (preferWinClient) {
      if (wantLiked) {
        const fav = await invoke(['user', 'favorite', '--output', 'json']);
        const blocked = guardResult(fav);
        if (blocked) return blocked;
        if (!fav.failed) target = pickMatch(extractPlaylists(fav.parsed));
      } else {
        const [cr, co, pub] = await Promise.all([
          invoke(['playlist', 'created', '--limit', '50', '--output', 'json']),
          invoke(['playlist', 'collected', '--limit', '50', '--output', 'json']),
          invoke(['search', 'playlist', '--keyword', cleanQuery, '--userInput', `搜索歌单 ${cleanQuery}`, '--output', 'json']),
        ]);
        const blocked = guardResult(pub) || guardResult(cr);
        if (blocked) return blocked;
        const mine = [...(cr.failed ? [] : extractPlaylists(cr.parsed)), ...(co.failed ? [] : extractPlaylists(co.parsed))];
        target = pickMatch(mine);
        if (!target && !pub.failed) {
          const found = extractPlaylists(pub.parsed);
          target = pickMatch(found) || found[0] || null;
        }
      }
    } else {
      const cmds = await discoverCommands();
      const listCandidates = [];
      const dynPl = cmds.find((c) => /^playlist\s+(list|collected|mine|user)$/i.test(c));
      if (dynPl) listCandidates.push(dynPl.split(/\s+/));
      listCandidates.push(['playlist', 'list'], ['playlist', 'collected']);
      let playlists = [];
      const tried = new Set();
      for (const parts of listCandidates) {
        const key = parts.join(' ');
        if (tried.has(key)) continue;
        tried.add(key);
        const r = await invoke([...parts, '--userInput', `查找歌单 ${cleanQuery || '我喜欢的音乐'}`, '--output', 'json']);
        const blocked = guardResult(r);
        if (blocked) return blocked;
        if (!r.failed) { playlists = extractPlaylists(r.parsed); if (playlists.length) break; }
        else if (!isUnknownCommand(r.res, r.parsed)) break;
      }
      target = pickMatch(playlists);
      if (!target && !wantLiked) {
        const sRes = await invoke(['search', 'playlist', '--keyword', cleanQuery, '--userInput', `搜索歌单 ${cleanQuery}`, '--output', 'json']);
        const blocked = guardResult(sRes);
        if (blocked) return blocked;
        if (!sRes.failed) { const found = extractPlaylists(sRes.parsed); target = pickMatch(found) || found[0] || null; }
      }
    }
    if (!target) return { ok: false, msg: `没找到匹配「${cleanQuery || '我喜欢的音乐'}」的歌单呢 Darling〜` };
    if (await tryWinOrpheus('playlist', target.originalId)) {
      return { ok: true, playlist: target, backend: 'win-client', msg: `已为 Darling 在网易云桌面端播放歌单《${target.name}》〜` };
    }
    const playRes = await invoke(buildPlayPlaylistArgs(target));
    const playBlocked = guardResult(playRes);
    if (playBlocked) return { ...playBlocked, playlist: target };
    if (playRes.failed) return { ok: false, playlist: target, msg: `播放歌单《${target.name}》失败：${playRes.errMsg || '请检查本地 mpv/播放器配置'}` };
    return { ok: true, playlist: target, msg: `已为 Darling 播放歌单《${target.name}》〜` };
  }

  async function likeCurrent() {
    const st = await invoke(['state', '--output', 'json']);
    const blocked = guardResult(st);
    if (blocked) return blocked;
    const track = extractCurrentTrack(st.parsed);

    const cmds = await discoverCommands();
    const dynLike = cmds.find((c) => /^(song\s+like|like|track\s+like)$/i.test(c));
    if (dynLike && track && (track.encryptedId || track.originalId)) {
      const args = [...dynLike.split(/\s+/)];
      if (track.encryptedId) args.push('--encrypted-id', track.encryptedId);
      if (track.originalId) args.push('--original-id', track.originalId);
      args.push('--userInput', `收藏当前播放歌曲 ${track.name}`, '--output', 'json');
      const likeRes = await invoke(args);
      const likeBlocked = guardResult(likeRes);
      if (likeBlocked) return likeBlocked;
      if (!likeRes.failed) {
        return { ok: true, track, msg: `已经把${formatTrackLabel(track)}加入红心收藏啦 Darling〜` };
      }
    }

    return {
      ok: false,
      unsupported: true,
      track: track || null,
      msg: LIKE_UNSUPPORTED_MSG,
    };
  }

  async function control(cmd) {
    const clean = String(cmd || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(CONTROL_CMDS, clean)) {
      return { ok: false, msg: `不支持的网易云播控指令：${clean || '空'}` };
    }
    if (preferWinClient) {
      const wr = await controlWinMedia(clean);
      if (wr.ok) return { ok: true, cmd: clean, backend: 'win-client', msg: CONTROL_CMDS[clean] };
      return { ok: false, cmd: clean, backend: 'win-client', msg: wr.msg || '网易云桌面端播控失败' };
    }
    const r = await invoke([clean, '--output', 'json']);
    const blocked = guardResult(r);
    if (blocked) return blocked;
    if (r.failed) {
      return { ok: false, cmd: clean, msg: `网易云播控（${clean}）失败：${r.errMsg || '当前可能未在播放'}` };
    }
    return {
      ok: true,
      cmd: clean,
      data: r.parsed || null,
      msg: CONTROL_CMDS[clean],
    };
  }

  async function executeAction(action) {
    if (!action || typeof action !== 'object') {
      return { ok: false, msg: '无效的网易云操作指令' };
    }
    const type = String(action.type || '').trim();
    switch (type) {
      case 'ncm_play_query':
        return playQuery(action.query || action.value || '');
      case 'ncm_daily':
        return playDaily();
      case 'ncm_playlist':
        return playPlaylist(action.query || action.value || '');
      case 'ncm_like_current':
        return likeCurrent();
      case 'ncm_pause':
        return control('pause');
      case 'ncm_resume':
        return control('resume');
      case 'ncm_next':
        return control('next');
      case 'ncm_prev':
        return control('prev');
      default:
        return { ok: false, msg: `不支持的网易云操作：${type}` };
    }
  }

  return {
    status,
    playQuery,
    playDaily,
    playPlaylist,
    likeCurrent,
    control,
    executeAction,
  };
}

module.exports = {
  SETUP_MSG,
  NOT_INSTALLED_MSG,
  LIKE_UNSUPPORTED_MSG,
  parseCliJson,
  detectSetupError,
  extractTracks,
  extractPlaylists,
  extractAlbums,
  resolveNcmCliEntry,
  createNcmBridge,
};
