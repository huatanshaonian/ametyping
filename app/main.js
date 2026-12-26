// Windose desktop pet — main process orchestrator (pure JS, no native keyboard hook).
'use strict';

// Guard against EPIPE when launched from a detached shell / closed stdio pipe on Windows
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) return;
    });
  }
}

const { app, BrowserWindow, Tray, Menu, nativeImage, screen, ipcMain, shell, dialog, protocol, net, powerMonitor, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const { execFile } = require('child_process');
const bridge = require('./bridge');
const { createMorning } = require('./morning');
const { createMailNotice } = require('./mail-notice');
const { createQuotaNotice } = require('./quota-notice');
const { adoptRunning } = require('./session-adopt');
const { CLAUDE_EXE, TERM_HOSTS } = require('./session-locate');
const { update } = require('./update');
const { createPanelAndGestures } = require('./main-gestures');
const { createSessionRuntime } = require('./main-sessions');
const { createDemoRunner } = require('./main-demo');
const { createBgmWindow } = require('./bgm-window');
const { createTodoWindow } = require('./todo-window');
const { createSystemContext } = require('./system-context');
const { createNcmBridge } = require('./ncm-bridge');
const { createNcmPanelApi } = require('./ncm-panel-api');
const packLoader = require('./pet/pack-loader');
const { syncPackFromNas } = require('./pet/pack-sync');

// Must register custom scheme before app is ready for streaming <video> Range support.
packLoader.registerScheme(protocol);

const VX = 0;
const SCALES = { '小 (75%)': 0.75, '中 (100%)': 1.0, '大 (125%)': 1.25, '特大 (150%)': 1.5 };
const BAR_MODES = [
  ['full', '完整酒吧场景（酒柜 + 计分板 + 吧台）'],
  ['counter', '透明背景 + 吧台（不遮挡桌面）'],
  ['none', '纯人物透明（无吧台）'],
];
const ASPECTS = {
  '16:9': { ratio: 16 / 9, label: '16:9 宽屏（完整酒吧推荐）' },
  '1:1': { ratio: 1, label: '1:1 方形（透明陪伴推荐）' },
  '4:3': { ratio: 4 / 3, label: '4:3' },
};
let win = null, tray = null;
if (process.env.AME_PROFILE) app.setPath('userData', process.env.AME_PROFILE);
const PORT = +process.env.AME_PORT || 3940;
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

const settings = {
  scale: 1.0, petScaleV2: true, x: null, y: null, panelX: null, panelY: null, bubbleFilter: 'all', clickThrough: false, alwaysOnTop: true, debug: false,
  panelMode: 'popup', remoteControl: false,
  dashboardUrl: 'https://win98.huatan.org',
  petSound: true, petBarSfx: true, petVoice: true, petMuted: false, petAutoVoiceVol: 0.65, petAutoVoiceFreq: 'normal', personaMode: 'auto', packId: 'femme-soule', barMode: 'full', aspect: '16:9', drunk: 0,
  bgmVolume: 0.35, bgmLoopMode: 'list', bgmTrackId: '', bgmSourceId: '', soundtrackDir: packLoader.DEFAULT_SOUNDTRACK_DIR,
  albumFrame: true,
  quotaBubble: true, shade: '',
  ttsEndpoint: '', voiceHotkey: true, voiceAccelerator: 'Ctrl+Shift+Space',
};
try { Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, ''))); } catch {}

const save = () => {
  if (process.env.AME_DEMO || process.env.AME_DEMO_PANEL || process.env.AME_DEMO_PCHAN) return;
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings)); } catch {}
};

// Migrate legacy scale (e.g. old 0.36 on 1060x1190 art) to V2 canvas (320x320, 1.0 default)
if (!settings.petScaleV2 || !(Number(settings.scale) >= 0.6)) {
  settings.scale = 1.0;
  settings.petScaleV2 = true;
  save();
}
settings.drunk = Math.max(0, Math.min(100, Math.round(Number(settings.drunk) || 0)));
// Keep 1:1 transparent counter hosted on the fixed 16:9 transparent canvas so bell reveal never calls setBounds (zero flicker)
if (settings.barMode === 'counter' && settings.aspect === '1:1' && !process.env.AME_DEMO) {
  const prevW = Math.round(360 * settings.scale);
  const nextW = Math.round(640 * settings.scale);
  if (typeof settings.x === 'number') settings.x = Math.round(settings.x - (nextW - prevW) / 2);
  settings.aspect = '16:9';
  save();
}

let activeManifest = packLoader.loadPackManifest(settings.packId);
const baseCanvas = () => (activeManifest && activeManifest.canvas) || { width: 360, height: 360, padTopRatio: 0.12, padSideRatio: 0.10 };
// The scene height is fixed by the pack; the width follows the chosen crop (1:1 / 4:3 / 16:9).
const artH = () => baseCanvas().height;
const artW = () => Math.round(artH() * (ASPECTS[settings.aspect] || ASPECTS['1:1']).ratio);

function winSize() {
  return { width: Math.round(artW() * settings.scale), height: Math.round(artH() * settings.scale) };
}

const cfg = () => ({
  scale: settings.scale,
  debug: !!settings.debug,
  breakNag: settings.breakNag !== false,
  touchMode: !!settings.touchMode,
  petSound: settings.petSound !== false,
  petBarSfx: settings.petBarSfx !== false,
  petVoice: settings.petVoice !== false,
  petMuted: !!settings.petMuted,
  petAutoVoiceVol: typeof settings.petAutoVoiceVol === 'number' && Number.isFinite(settings.petAutoVoiceVol)
    ? Math.max(0, Math.min(1, settings.petAutoVoiceVol))
    : 0.65,
  petAutoVoiceFreq: ['off', 'low', 'normal', 'high'].includes(settings.petAutoVoiceFreq)
    ? settings.petAutoVoiceFreq
    : 'normal',
  alwaysOnTop: settings.alwaysOnTop !== false,
  personaMode: ['normal', 'auto', 'yami'].includes(settings.personaMode) ? settings.personaMode : 'auto',
  packId: settings.packId || 'femme-soule',
  barMode: settings.barMode || 'full',
  aspect: ASPECTS[settings.aspect] ? settings.aspect : '16:9',
  drunk: settings.drunk || 0,
  bgmVolume: typeof settings.bgmVolume === 'number' ? settings.bgmVolume : 0.35,
  bgmLoopMode: settings.bgmLoopMode || 'list',
  bgmTrackId: settings.bgmTrackId || '',
  bgmSourceId: settings.bgmSourceId || '',
  albumFrame: settings.albumFrame !== false,
  ttsEndpoint: typeof settings.ttsEndpoint === 'string' ? settings.ttsEndpoint : '',
  canvasW: artW(),
  canvasH: artH(),
});

let runtime = null;
let morning = null, mailNotice = null, quotaNotice = null, bgmWindow = null, todoWindow = null;

const ui = createPanelAndGestures({
  app,
  BrowserWindow,
  ipcMain,
  screen,
  settings,
  save,
  ART_W: artW,
  winSize,
  setScale: (s, commit, anchor) => setScale(s, commit, anchor),
  buildMenu: () => buildMenu(),
  bridge,
  getWin: () => win,
  getSessions: () => (runtime ? runtime.sessions : new Map()),
  getRestorableCount: () => (runtime ? runtime.restorableSummary() : { primary: 0, total: 0 }),
  onPushBubble: (id) => runtime && runtime.pushBubble(id),
});

runtime = createSessionRuntime({
  app,
  ipcMain,
  screen,
  port: PORT,
  settings,
  save,
  bridge,
  getWin: () => win,
  getBubbleWin: ui.getBubbleWin,
  chatMode: ui.chatMode,
  folded: ui.folded,
  placeBubble: ui.placeBubble,
  hideBubble: ui.hideBubble,
  sendPanel: ui.sendPanel,
  keepAmeOnTop: () => { ui.keepAmeOnTop(); raiseNotices(); },
  morning: () => morning,
  mailNotice: () => mailNotice,
  quotaNotice: () => quotaNotice,
  queryMeshRoles: (machine) => callLocalBridge('/mesh/rpc', { op: 'session_roles', machine }, 10000),
  onRestoreChanged: () => buildMenu(),
});

morning = createMorning({
  app, BrowserWindow, ipcMain, screen,
  anchor: () => (win && !win.isDestroyed() ? win.getBounds() : null),
  enabled: () => settings.morningBubble !== false,
  dashboardUrl: () => settings.dashboardUrl,
  openExternal: (u) => shell.openExternal(u),
});
mailNotice = createMailNotice({
  BrowserWindow, ipcMain, screen,
  anchor: () => (win && !win.isDestroyed() ? win.getBounds() : null),
  enabled: () => settings.mailBubble !== false,
  dashboardUrl: () => settings.dashboardUrl,
  openExternal: (u) => shell.openExternal(u),
});
quotaNotice = createQuotaNotice({
  app, BrowserWindow, ipcMain, screen,
  anchor: () => (win && !win.isDestroyed() ? win.getBounds() : null),
  dashboardUrl: () => settings.dashboardUrl,
  openExternal: (u) => shell.openExternal(u),
});
bgmWindow = createBgmWindow({
  screen,
  ipcMain,
  getPetWin: () => win,
  settings,
  save,
  onPetMuteToggle: () => {
    settings.petMuted = !settings.petMuted;
    save();
    buildMenu();
    if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
  },
  onAlbumFrameToggle: () => {
    settings.albumFrame = settings.albumFrame === false;
    save();
    if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
  },
});
todoWindow = createTodoWindow({
  screen,
  ipcMain,
  getPetWin: () => win,
  settings,
  onOpenWeb: (hash) => openWebHash(hash || '#todo'),
  onPlanCompleted: (text) => {
    const label = text ? `「${text.slice(0, 18)}${text.length > 18 ? '…' : ''}」` : '一条重要计划';
    pushPetBubble(`✦ 刚勾掉${label}呢，今晚的酒更甜了♪`, 4600);
  },
});

const touchOn = () => !!settings.touchMode && !settings.clickThrough;
let touchLayer = null;
let mouseHit = false;
function applyClickThrough() {
  if (!win || win.isDestroyed()) return;
  if (!touchOn() && touchLayer) {
    touchLayer.destroy();
    touchLayer = null;
    win.webContents.send('touch-input', 'pointercancel', {});
  }
  win.setIgnoreMouseEvents(touchOn() || !!settings.clickThrough || !mouseHit, { forward: true });
}

ipcMain.on('hit', (e, v) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  mouseHit = !!v;
  if (!settings.clickThrough && !touchOn()) applyClickThrough();
});
ipcMain.on('touch-input', (e, type, data) => {
  if (touchOn() && touchLayer?.owns(e.sender)) win.webContents.send('touch-input', type, data);
});
ipcMain.on('shape', (e, rects) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const ok = touchOn() && Array.isArray(rects) && rects.length <= 800 && rects.every((r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite));
  if (!ok || !rects.length) {
    touchLayer?.hide();
    return;
  }
  if (!touchLayer) touchLayer = require('./touch-layer')(win, BrowserWindow);
  touchLayer.update(rects);
});

ipcMain.handle('pet-pack-info', (_e, requestedPackId) => {
  const pid = typeof requestedPackId === 'string' && requestedPackId ? requestedPackId : settings.packId;
  const manifest = packLoader.loadPackManifest(pid);
  if (pid === settings.packId) activeManifest = manifest;
  const soundtrack = packLoader.loadSoundtrack(settings.soundtrackDir || packLoader.DEFAULT_SOUNDTRACK_DIR);
  return { packId: pid, manifest, soundtrack, available: packLoader.listPacks() };
});

ipcMain.on('pet-drunk', (e, v) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const next = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  if (settings.drunk !== next) {
    settings.drunk = next;
    save();
  }
});

ipcMain.on('pet-mute', (e, v) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const next = !!v;
  if (!!settings.petMuted !== next) {
    settings.petMuted = next;
    save();
    buildMenu();
    if (bgmWindow) bgmWindow.pushToPanel();
  }
});

const DEFAULT_LOCAL_TTS = 'http://127.0.0.1:9880/tts';

function callLocalBridge(reqPath, payload, timeoutMs = 95000) {
  return new Promise((resolve) => {
    const meshPort = +process.env.AME_MESH_BRIDGE_PORT || 3941;
    const tokFile = path.join(os.homedir(), '.ametyping', `mesh-token-${meshPort}`);
    let info = null;
    try { info = JSON.parse(fs.readFileSync(tokFile, 'utf8')); } catch {}
    if (!info || !info.token) {
      return resolve({ ok: false, msg: '未检测到本机 AmeTyping Agent（请先启动 Agent 以连接 NAS Clippy）' });
    }
    const raw = Buffer.from(JSON.stringify(payload || {}), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port: +info.port || meshPort,
      path: reqPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': raw.length,
        'x-ame-mesh': info.token,
      },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf || '{}')); }
        catch { resolve({ ok: false, msg: '本地 Agent 返回非 JSON 响应' }); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} resolve({ ok: false, msg: 'Clippy 语音响应超时' }); });
    req.on('error', (e) => resolve({ ok: false, msg: `无法连接本机 Agent：${(e && e.message) || 'error'}` }));
    req.end(raw);
  });
}

function postLocalTtsControl(subPath) {
  return new Promise((resolve) => {
    const ep = (settings.ttsEndpoint || DEFAULT_LOCAL_TTS).trim();
    let u;
    try { u = new URL(ep); } catch { return resolve({ ok: false, msg: '无效的 ttsEndpoint' }); }
    const req = http.request({
      hostname: u.hostname,
      port: +u.port || 80,
      path: subPath,
      method: 'POST',
      timeout: 5000,
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(buf || '{"ok":true}')); }
        catch { resolve({ ok: res.statusCode >= 200 && res.statusCode < 300 }); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch {} resolve({ ok: false, msg: '本地语音服务未响应' }); });
    req.on('error', () => resolve({ ok: false, msg: '本地语音服务未启动' }));
    req.end();
  });
}

function syncVoiceHotkey() {
  try { globalShortcut.unregisterAll(); } catch {}
  if (settings.voiceHotkey === false) return;
  const accel = (typeof settings.voiceAccelerator === 'string' && settings.voiceAccelerator.trim()) || 'Ctrl+Shift+Space';
  try {
    globalShortcut.register(accel, () => {
      if (win && !win.isDestroyed()) win.webContents.send('pet-voice-toggle');
    });
  } catch {}
}

let systemContext = null;
const isWin = process.platform === 'win32';
const openOrpheusExternal = (url) => shell.openExternal(url);
const scheduleMediaRefresh = () => {
  if (systemContext) setTimeout(() => { try { systemContext.pollOnce(); } catch {} }, 1400);
  if (isWin) setTimeout(() => { try { ncmPanelApi.status({ fast: false }); } catch {} }, 1600);
};
const ncmBridge = createNcmBridge({
  preferWinClient: isWin,
  openExternal: openOrpheusExternal,
});
let lastMediaArtSig = '';
const coverDataCache = new Map(); // url -> dataUrl
async function fetchCoverAsDataUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  const thumb = clean.includes('?') ? clean : `${clean}?param=240y240`;
  if (coverDataCache.has(thumb)) return coverDataCache.get(thumb);
  try {
    const res = await net.fetch(thumb);
    if (!res.ok) return '';
    const ct = res.headers.get('content-type') || 'image/jpeg';
    const ab = await res.arrayBuffer();
    if (!ab || ab.byteLength < 64 || ab.byteLength > 512 * 1024) return '';
    const dataUrl = `data:${ct.split(';')[0]};base64,${Buffer.from(ab).toString('base64')}`;
    coverDataCache.set(thumb, dataUrl);
    if (coverDataCache.size > 32) coverDataCache.delete(coverDataCache.keys().next().value);
    return dataUrl;
  } catch { return ''; }
}

async function pushMediaArtToPet(st) {
  if (!win || win.isDestroyed() || !st || !st.ok) return;
  const tr = st.track || null;
  const rawCover = tr ? String(tr.coverUrl || '') : '';
  const sig = `${Boolean(tr && tr.title)}|${Boolean(st.playing)}|${tr ? tr.title : ''}|${rawCover}`;
  if (sig === lastMediaArtSig) return;
  lastMediaArtSig = sig;
  const coverDataUrl = rawCover ? await fetchCoverAsDataUrl(rawCover) : '';
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('pet-media-art', {
      isNcm: Boolean(tr && tr.title),
      playing: Boolean(st.playing),
      title: tr ? String(tr.title || '') : '',
      artist: tr ? String(tr.artist || '') : '',
      coverUrl: coverDataUrl,
    });
  } catch {}
}

const ncmPanelApi = createNcmPanelApi({
  ncmBridge,
  cacheFile: path.join(app.getPath('userData'), 'ncm-cache.json'),
  preferWinClient: isWin,
  openExternal: openOrpheusExternal,
  getCachedMedia: () => (systemContext ? systemContext.getLatest().media : null),
  onPlaybackAction: scheduleMediaRefresh,
  onStatusUpdate: pushMediaArtToPet,
});

ipcMain.handle('pet-voice-send', (_e, payload) => callLocalBridge('/clippy/voice', payload));
ipcMain.handle('pet-todos-call', (_e, payload) => callLocalBridge('/pet/todos', payload, 25000));
ipcMain.handle('pet-tts-unload', () => postLocalTtsControl('/unload'));
ipcMain.handle('pet-ncm-action', async (_e, action) => {
  if (isWin && action && typeof action === 'object') {
    if (action.type === 'ncm_like_current') {
      const st = await ncmPanelApi.status();
      if (st && st.ok && st.track && st.track.title) return ncmPanelApi.likeTrack(st.track, false);
      return { ok: false, msg: '当前没有检测到网易云桌面端正在播放的歌曲呢 Darling〜' };
    }
    if (action.type === 'ncm_toggle_play') return ncmPanelApi.control('toggle');
    if (action.type === 'ncm_volume') return ncmPanelApi.control('volume', action.value);
    if (action.type === 'ncm_mode') return ncmPanelApi.control('mode', action.value || action.mode);
    if (action.type === 'ncm_seek') return ncmPanelApi.control('seek', action.value);
    if (action.type === 'ncm_clear_queue') return ncmPanelApi.control('clearQueue');
  }
  const r = await ncmBridge.executeAction(action);
  if (isWin && r && r.ok) {
    if (r.track && r.track.coverUrl) {
      pushMediaArtToPet({ ok: true, playing: true, track: { title: r.track.name || r.track.title || '', artist: r.track.artist || r.track.artists || '', coverUrl: r.track.coverUrl } });
    }
    scheduleMediaRefresh();
  }
  return r;
});
ipcMain.handle('ncm-ui-call', (_e, req) => ncmPanelApi.dispatch(req));
ipcMain.on('open-web-hash', (_e, h) => openWebHash(typeof h === 'string' ? h : ''));

function applyAlwaysOnTop(bringFront = false) {
  const on = settings.alwaysOnTop !== false;
  if (win && !win.isDestroyed()) {
    win.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal', 0);
    if (bringFront) {
      win.showInactive();
      win.moveTop();
    }
  }
  // Rabbit panel always sits one relative level above the pet when visible
  const bw = ui.getBubbleWin();
  if (bw && !bw.isDestroyed()) {
    bw.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal', on ? 1 : 0);
    if (bw.isVisible()) bw.moveTop();
  }
  if (bgmWindow) bgmWindow.applyZOrder();
  if (todoWindow) todoWindow.applyZOrder();
  raiseNotices();
}

// 日报 / 邮件 / 额度 bubbles overlap the pet window. On Windows relativeLevel is ignored, so any re-assert of the pet's
// (or panel's) topmost puts the bar background over them; lift the visible ones again afterwards.
function raiseNotices() {
  for (const n of [morning, mailNotice, quotaNotice]) {
    try { if (n && n.raise) n.raise(); } catch {}
  }
}

function bringPetToFront() {
  if (!win || win.isDestroyed()) return;
  win.showInactive();
  if (settings.alwaysOnTop !== false) win.setAlwaysOnTop(true, 'screen-saver', 0);
  win.moveTop();
  const bw = ui.getBubbleWin();
  if (bw && !bw.isDestroyed() && bw.isVisible()) {
    if (settings.alwaysOnTop !== false) bw.setAlwaysOnTop(true, 'screen-saver', 1);
    bw.moveTop();
  }
  if (bgmWindow && bgmWindow.isVisible()) bgmWindow.applyZOrder();
  if (todoWindow && todoWindow.isVisible()) todoWindow.applyZOrder();
  raiseNotices();
}

ipcMain.on('pet-always-on-top', (e, v) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const next = !!v;
  if ((settings.alwaysOnTop !== false) !== next) {
    settings.alwaysOnTop = next;
    save();
    applyAlwaysOnTop(next);
    buildMenu();
  }
});

ipcMain.on('pet-persona', (e, mode) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const next = ['normal', 'auto', 'yami'].includes(mode) ? mode : 'auto';
  if (settings.personaMode !== next) {
    settings.personaMode = next;
    save();
    buildMenu();
  }
});

function applyStagePreset(aspect, barMode) {
  // Keep physical window at 16:9 for both golden presets (full bar & 1:1 transparent counter)
  // so toggling between them never calls win.setBounds or rebuilds the Windows DWM SwapChain (zero flicker).
  const targetAspect = (aspect === '1:1' && barMode === 'counter') ? '16:9' : aspect;
  const aspectChanged = settings.aspect !== targetAspect;
  settings.aspect = targetAspect;
  settings.barMode = barMode;
  if (aspectChanged) {
    setScale(settings.scale, true, 'center');
  } else {
    save();
    buildMenu();
    if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
  }
}

ipcMain.on('pet-toggle-stage', (e) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  if (settings.barMode === 'full') applyStagePreset('1:1', 'counter');
  else applyStagePreset('16:9', 'full');
});

ipcMain.on('pet-set-stage', (e, aspect, barMode) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const b = ['full', 'counter', 'none'].includes(barMode) ? barMode : 'full';
  const a = ASPECTS[aspect] ? aspect : '16:9';
  applyStagePreset(a, b);
});

function setPack(nextPackId) {
  settings.packId = nextPackId || 'builtin';
  activeManifest = packLoader.loadPackManifest(settings.packId);
  save();
  if (win && !win.isDestroyed()) {
    setScale(settings.scale, false);
    win.webContents.send('config', cfg());
  }
  buildMenu();
}

// anchor 'corner': keep top-left (resize grip); 'right': keep bottom-right (toggling 16:9 <-> 1:1);
// otherwise keep bottom-center so the bar stays anchored on the taskbar.
function setScale(s, commit = true, anchor = 'center') {
  settings.scale = Math.max(0.55, Math.min(1.8, Number(s) || 1.0));
  if (!win || win.isDestroyed()) return;
  const { width, height } = winSize();
  const b = win.getBounds();
  const nextX = anchor === 'corner' ? b.x : (anchor === 'right' ? b.x + (b.width - width) : b.x + Math.round((b.width - width) / 2));
  const nextY = anchor === 'corner' ? b.y : b.y + (b.height - height);
  const c = ui.clampToScreen(nextX, nextY, width, height);
  win.setBounds({ x: c.x, y: c.y, width, height });
  win.webContents.send('config', cfg());
  if (commit) { save(); buildMenu(); }
}
ipcMain.on('set-scale', (_e, s, commit) => { if (win) setScale(s, commit); });

function openWebHash(hash = '') {
  const u = String(settings.dashboardUrl || '').trim();
  if (!/^https:\/\/\S+$/.test(u)) return;
  const cleanHash = typeof hash === 'string' && hash ? (hash.startsWith('#') ? hash : '#' + hash) : '';
  if (cleanHash && !/^#[A-Za-z0-9_=?&.|/%:-]{1,200}$/.test(cleanHash)) return;
  const base = u.replace(/#.*$/, '');
  shell.openExternal(cleanHash ? base.replace(/\/?$/, '/') + cleanHash : base);
}
function openDashboard() { openWebHash(''); }
ipcMain.on('open-dashboard', (e) => { if (win && e.sender === win.webContents) openDashboard(); });
ipcMain.on('bubble-open-web', (e, hash) => {
  const bw = ui.getBubbleWin();
  if (bw && !bw.isDestroyed() && e.sender === bw.webContents) openWebHash(typeof hash === 'string' ? hash : '');
});

function createWindow() {
  mouseHit = false;
  touchLayer = null;
  const { width, height } = winSize();
  const wa = screen.getPrimaryDisplay().workArea;
  const c0 = ui.clampToScreen(settings.x ?? wa.x + wa.width - width - 24, settings.y ?? wa.y + wa.height - height, width, height);
  win = new BrowserWindow({
    width, height, x: c0.x, y: c0.y,
    transparent: true, frame: false, resizable: false, thickFrame: false,
    hasShadow: false, skipTaskbar: true, alwaysOnTop: settings.alwaysOnTop !== false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  applyAlwaysOnTop(false);
  win.loadFile('index.html');
  win.webContents.on('console-message', (_e, level, message, line, source) => {
    if (level < 2) return;
    try {
      const f = path.join(app.getPath('userData'), 'renderer.log');
      if (fs.existsSync(f) && fs.statSync(f).size > 200000) fs.unlinkSync(f);
      fs.appendFileSync(f, `${new Date().toISOString()} ${message} (${path.basename(source || '')}:${line})\n`);
    } catch {}
  });
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('config', cfg());
    ui.sendPanel();
  });
  win.on('move', () => {
    if (!Number.isFinite(settings.panelX) || !Number.isFinite(settings.panelY)) ui.placeBubble();
  });
  win.on('resize', () => {
    if (!Number.isFinite(settings.panelX) || !Number.isFinite(settings.panelY)) ui.placeBubble();
  });
  win.on('focus', () => { ui.keepAmeOnTop(); raiseNotices(); });
  win.on('blur', () => ui.endGesture());
  win.on('moved', () => { const [px, py] = win.getPosition(); settings.x = px; settings.y = py; save(); });
  applyClickThrough();
}

function pushPetBubble(text, ms = 12000) {
  if (!win || win.isDestroyed() || !text) return;
  try { win.webContents.send('pet-action', { type: 'bubble', text, ms }); } catch {}
}

let packSyncing = false;
async function triggerPackSync(packId = 'femme-soule', { force = false, notify = false } = {}) {
  if (packSyncing) return { ok: false, msg: '素材包正在同步中' };
  const pid = (typeof packId === 'string' && packId && packId !== 'builtin') ? packId : 'femme-soule';
  packSyncing = true;
  if (tray) buildMenu();
  const baseTip = 'Windose 桌宠 · Femme Soule（左键单击唤到最前）';
  if (tray) tray.setToolTip(`Windose 桌宠 · 正在从 NAS 同步 ${pid} 素材包…`);
  pushPetBubble('📦 正在连接 NAS 检查素材包…', 15000);
  let res;
  try {
    res = await syncPackFromNas(pid, {
      packsDir: packLoader.defaultPacksDir(),
      dashboardUrl: settings.dashboardUrl || '',
      force,
      onProgress: (p) => {
        const mbDone = p.received ? (p.received / 1048576).toFixed(1) : '0.0';
        const mbTot = p.total ? (p.total / 1048576).toFixed(1) : '';
        const label = p.stage === 'extracting'
          ? '📦 下载完成，正在解压素材包…'
          : `📦 正在从 NAS 下载素材包… ${p.pct || 0}%${mbTot ? `（${mbDone}/${mbTot} MB）` : ''}`;
        pushPetBubble(label, 25000);
        if (tray) tray.setToolTip(`Windose 桌宠 · ${label}`);
      },
    });
  } catch (e) {
    res = { ok: false, msg: String((e && e.message) || e) };
  }
  packSyncing = false;
  if (tray) {
    tray.setToolTip(baseTip);
    buildMenu();
  }
  if (res && res.ok && res.updated) {
    setPack(pid);
    if (tray && activeManifest && (activeManifest.trayIcon || activeManifest.mascotIcon)) {
      const absIcon = packLoader.resolvePackFile(packLoader.defaultPacksDir(), pid, activeManifest.trayIcon || activeManifest.mascotIcon);
      if (absIcon && fs.existsSync(absIcon)) tray.setImage(nativeImage.createFromPath(absIcon));
    }
    pushPetBubble('✨ 素材包同步完成，已载入最新梵熏儿♪', 5000);
  } else if (res && res.ok && !res.updated) {
    pushPetBubble('✨ 本地素材包已是最新版本♪', 4000);
  } else if (res && !res.skipped) {
    pushPetBubble(`⚠️ ${res.msg || '素材包拉取失败'}`, 6000);
  }
  if (notify) {
    dialog.showMessageBox({
      type: res && res.ok ? 'info' : 'warning',
      title: 'Windose 桌宠 · 素材包同步',
      message: (res && res.msg) || '同步结束',
      detail: res && res.ok ? `目录：${res.packDir || packLoader.defaultPacksDir()}${res.via ? `\n来源：${res.via}` : ''}` : '',
      buttons: ['好'],
    });
  }
  return res;
}

let powerDialogOpen = false;
async function runPowerActionDialog() {
  if (powerDialogOpen || !runtime) return { ok: false, busy: true };
  powerDialogOpen = true;
  try {
    await Promise.race([
      runtime.refreshMeshRoles().catch(() => {}),
      new Promise((r) => setTimeout(r, 800)),
    ]);
    const items = runtime.snapshotPreview();
    const primary = items.filter((x) => x.roleCategory !== 'worker');
    const workers = items.length - primary.length;
    const lines = primary.slice(0, 12).map((x) => {
      const tag = x.roleCategory === 'master' ? '[Master] ' : '';
      const label = x.title || x.project || x.provider || x.id;
      return `• ${tag}${label}（${x.provider}）`;
    });
    if (primary.length > 12) lines.push(`…等共 ${primary.length} 个主控与独立会话`);
    if (workers > 0) lines.push(`\n（另 ${workers} 个 AmeMesh Worker 会话将按需由主控自动拉起）`);
    const detail = primary.length
      ? `即将锁定保存以下 ${primary.length} 个会话，下次开机可从小兔子一键恢复：\n\n${lines.join('\n')}`
      : (workers > 0
        ? `当前有 ${workers} 个 AmeMesh Worker 会话（无独立/主控会话），仍会一并写入快照。`
        : '当前没有活跃的终端 Agent 会话，确认后将直接执行关机或重启。');

    const parent = win && !win.isDestroyed() ? win : undefined;
    const { response } = await dialog.showMessageBox(parent, {
      type: 'question',
      title: 'Windose 桌宠 · 封存对话并关机 / 重启',
      message: primary.length
        ? `确定锁定当前 ${primary.length} 个 Agent 会话并执行关机或重启吗？`
        : '确定执行关机或重启吗？',
      detail,
      buttons: ['取消', '锁定并关机', '锁定并重启'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response !== 1 && response !== 2) return { ok: false, cancelled: true };

    const isReboot = response === 2;
    const locked = runtime.freezeSnapshotNow();
    const actionLabel = isReboot ? '重启' : '关机';
    pushPetBubble(`🌹 已封存 ${locked.length} 个对话，即将${actionLabel}，晚安 Darling♪`, 4000);

    const args = isWin
      ? [isReboot ? '/r' : '/s', '/t', '3', '/c', `AmeTyping 已锁定 ${locked.length} 个 AI 会话快照，3 秒后${actionLabel}`]
      : [isReboot ? '-r' : '-h', 'now'];
    const exe = isWin ? 'shutdown.exe' : 'shutdown';
    return await new Promise((resolve) => {
      execFile(exe, args, { windowsHide: true }, (err) => {
        if (err) {
          runtime.unfreezeSnapshot();
          dialog.showMessageBox(parent, {
            type: 'warning',
            title: 'Windose 桌宠 · 关机失败',
            message: `未能执行${actionLabel}命令（已解除快照锁定）`,
            detail: String(err.message || err),
            buttons: ['好'],
          }).catch(() => {});
          return resolve({ ok: false, msg: String(err.message || err) });
        }
        resolve({ ok: true, action: isReboot ? 'reboot' : 'shutdown', locked: locked.length });
      });
    });
  } finally {
    powerDialogOpen = false;
  }
}
ipcMain.handle('pet-power-action', () => runPowerActionDialog());

let updating = false;
async function runUpdate() {
  if (updating) return;
  updating = true; buildMenu(); tray.setToolTip('Windose 桌宠 · 正在更新…');
  let r;
  try { r = await update(path.resolve(__dirname, '..')); } catch (e) { r = { ok: false, msg: '更新出错', detail: String((e && e.message) || e) }; }
  updating = false; buildMenu(); tray.setToolTip('Windose 桌宠 · Femme Soule');
  if (!r.ok || !r.changed) {
    return void dialog.showMessageBox({ type: r.ok ? 'info' : 'warning', title: 'Windose 桌宠 · 检查更新', message: r.msg, detail: r.detail || '', buttons: ['好'] });
  }
  await dialog.showMessageBox({ type: 'info', title: 'Windose 桌宠 · 检查更新', message: r.msg + '，现在重启桌宠', detail: (r.detail ? r.detail + '\n\n' : '') + '（正在等你确认的权限卡片会回到终端里问）', buttons: ['重启'] });
  app.relaunch();
  app.exit(0);
}

function buildMenuTemplate() {
  const packs = packLoader.listPacks();
  const packItems = [
    ...packs.map((p) => ({
      label: `${p.name}（本地包 · ${p.animCount} 动作）`,
      type: 'radio',
      checked: settings.packId === p.id,
      click: () => setPack(p.id),
    })),
    {
      label: '内置占位（无版权矢量默认皮）',
      type: 'radio',
      checked: settings.packId === 'builtin' || !packs.some((p) => p.id === settings.packId),
      click: () => setPack('builtin'),
    },
    { type: 'separator' },
    {
      label: packSyncing ? '📦 正在从 NAS 同步素材包…' : '📦 从 NAS 拉取 / 更新素材包',
      enabled: !packSyncing,
      click: () => triggerPackSync(settings.packId === 'builtin' ? 'femme-soule' : settings.packId, { force: true, notify: true }),
    },
  ];

  const restItems = runtime ? runtime.restorableList().filter((x) => x.cwdExists) : [];
  const restPrimary = restItems.filter((x) => x.roleCategory !== 'worker');
  const restoreMenuItem = restItems.length ? [
    {
      label: `🔄 恢复关机前的会话（${restPrimary.length || restItems.length} 个）`,
      submenu: [
        ...(restPrimary.length ? [{
          label: `一键恢复全部主控 + 独立会话（${restPrimary.length} 个）`,
          click: () => {
            runtime.restoreAll({ includeWorkers: false }).then((r) => {
              if (r && r.msg) pushPetBubble(`🔄 ${r.msg}`, 5000);
            }).catch(() => {});
          },
        }] : []),
        {
          label: '打开对话面板按需选择…',
          click: () => ui.expandPanel(),
        },
        { type: 'separator' },
        ...restItems.slice(0, 12).map((item) => ({
          label: `${item.roleCategory === 'master' ? '[Master] ' : item.roleCategory === 'worker' ? '[Worker] ' : ''}${item.label}（${item.provider}）`,
          click: () => {
            runtime.restoreOne(item.id).then((r) => {
              if (r && r.msg) pushPetBubble(`${r.ok ? '🔄' : '⚠️'} ${r.msg}`, 4500);
            }).catch(() => {});
          },
        })),
        { type: 'separator' },
        {
          label: '忽略上次快照（不再提示）',
          click: () => { runtime.dismissRestorable(); },
        },
      ],
    },
    { type: 'separator' },
  ] : [];

  return [
    ...restoreMenuItem,
    { label: '🌐 打开 Windose 桌面', click: () => openWebHash('') },
    { label: '💬 打开 AI 看板', click: () => openWebHash('#dashboard') },
    { label: '📊 查看 AI 额度', click: () => openWebHash('#magpie') },
    { type: 'separator' },

    {
      label: '面板模式',
      submenu: [
        ['popup', '弹出进度（有动静时弹出）'],
        ['chat', '常驻对话（完整对话 + 回复）'],
        ['pchan', '兔子玩偶（收成右下角小兔，有动静它会跳，点它看面板）'],
        ['off', '关闭（不弹出面板）'],
      ].map(([v, l]) => ({
        label: l, type: 'radio', checked: settings.panelMode === v, click: () => ui.setPanelMode(v),
      })),
    },
    { label: '🎵 留声机 · 酒吧原声音乐', click: () => { if (bgmWindow) bgmWindow.toggle(); } },
    { label: '📖 重要计划 · 桌面浮窗', click: () => { if (todoWindow) todoWindow.toggle(); } },
    {
      label: '🎙️ 梵梵语音联动（× Clippy）',
      submenu: [
        {
          label: `开始 / 结束对梵梵说话（${settings.voiceAccelerator || 'Ctrl+Shift+Space'}）`,
          click: () => { if (win && !win.isDestroyed()) win.webContents.send('pet-voice-toggle'); },
        },
        {
          label: `启用全局语音热键（${settings.voiceAccelerator || 'Ctrl+Shift+Space'}）`,
          type: 'checkbox',
          checked: settings.voiceHotkey !== false,
          click: (m) => { settings.voiceHotkey = m.checked; save(); syncVoiceHotkey(); buildMenu(); },
        },
        { type: 'separator' },
        {
          label: '连接本机语音服务（127.0.0.1:9880）',
          type: 'checkbox',
          checked: Boolean(settings.ttsEndpoint && settings.ttsEndpoint.trim()),
          click: (m) => {
            settings.ttsEndpoint = m.checked ? DEFAULT_LOCAL_TTS : '';
            save();
            buildMenu();
            if (win) win.webContents.send('config', cfg());
          },
        },
        {
          label: '立即释放本机语音显存（打游戏前）',
          click: () => { postLocalTtsControl('/unload').catch(() => {}); },
        },
        { type: 'separator' },
        { label: '🐰 打开网页端 Clippy 兔子', click: () => openWebHash('#research') },
      ],
    },
    {
      label: '提醒与音效',
      submenu: [
        {
          label: '全部静音（桌宠语音与互动音效）', type: 'checkbox', checked: !!settings.petMuted,
          click: (m) => { settings.petMuted = m.checked; save(); buildMenu(); if (bgmWindow) bgmWindow.pushToPanel(); if (win) win.webContents.send('config', cfg()); },
        },
        {
          label: '吧台互动音效（摇铃、硬币、倒酒、抽牌）', type: 'checkbox', checked: settings.petBarSfx !== false,
          click: (m) => { settings.petBarSfx = m.checked; save(); if (win) win.webContents.send('config', cfg()); },
        },
        {
          label: 'AI 通知提示音（面板与任务提示，开网页可关）', type: 'checkbox', checked: settings.petSound !== false,
          click: (m) => { settings.petSound = m.checked; save(); runtime.pushBubble(null); if (win) win.webContents.send('config', cfg()); },
        },
        {
          label: '角色语音（Voice）', type: 'checkbox', checked: settings.petVoice !== false,
          click: (m) => { settings.petVoice = m.checked; save(); if (win) win.webContents.send('config', cfg()); },
        },
        {
          label: `自言自语音量（${Math.round((typeof settings.petAutoVoiceVol === 'number' ? settings.petAutoVoiceVol : 0.65) * 100)}%）`,
          submenu: [
            [1.0, '100%（与主语音同大）'],
            [0.85, '85%（清晰）'],
            [0.65, '65%（适中 · 默认）'],
            [0.40, '40%（轻声）'],
            [0.20, '20%（极轻）'],
            [0.0, '0%（仅气泡字幕，不出声）'],
          ].map(([v, label]) => ({
            label,
            type: 'radio',
            checked: Math.abs((typeof settings.petAutoVoiceVol === 'number' ? settings.petAutoVoiceVol : 0.65) - v) < 0.03,
            click: () => {
              settings.petAutoVoiceVol = v;
              save();
              buildMenu();
              if (win && !win.isDestroyed()) {
                win.webContents.send('config', cfg());
                if (v > 0) win.webContents.send('pet-action', { type: 'sound-test', event: 'murmur' });
              }
            },
          })),
        },
        {
          label: `自言自语频率（${({ off: '关闭', low: '低', normal: '中', high: '高' })[settings.petAutoVoiceFreq || 'normal'] || '中'}）`,
          submenu: [
            ['off', '关闭（不主动自言自语）'],
            ['low', '低（安静陪伴 · 约 3–5 分钟）'],
            ['normal', '中（默认 · 约 1–2 分钟）'],
            ['high', '高（话痨模式 · 约 30–50 秒）'],
          ].map(([v, label]) => ({
            label,
            type: 'radio',
            checked: (settings.petAutoVoiceFreq || 'normal') === v,
            click: () => {
              settings.petAutoVoiceFreq = v;
              save();
              buildMenu();
              if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
            },
          })),
        },
        { type: 'separator' },
        {
          label: '早安日报（每天活跃时播报昨日摘要）', type: 'checkbox', checked: settings.morningBubble !== false,
          click: (m) => { settings.morningBubble = m.checked; save(); if (!m.checked) morning.hide(); },
        },
        {
          label: '邮件提醒气泡（要办的通知、推荐文献）', type: 'checkbox', checked: settings.mailBubble !== false,
          click: (m) => { settings.mailBubble = m.checked; save(); if (!m.checked) mailNotice.hide(); },
        },
        {
          label: '额度预警气泡（低余量与到期消化提醒）', type: 'checkbox', checked: settings.quotaBubble !== false,
          click: (m) => { settings.quotaBubble = m.checked; save(); if (!m.checked && quotaNotice && quotaNotice.hide) quotaNotice.hide(); },
        },
        {
          label: '久坐休息提醒', type: 'checkbox', checked: settings.breakNag !== false,
          click: (m) => { settings.breakNag = m.checked; save(); if (win) win.webContents.send('config', cfg()); },
        },
      ],
    },
    { type: 'separator' },

    {
      label: '外观与形态',
      submenu: [
        {
          label: '🎭 16:9 完整酒吧（沉浸观赏）',
          type: 'radio',
          checked: settings.barMode === 'full',
          click: () => applyStagePreset('16:9', 'full'),
        },
        {
          label: '🌙 1:1 透明吧台（轻量陪伴）',
          type: 'radio',
          checked: settings.barMode === 'counter',
          click: () => applyStagePreset('1:1', 'counter'),
        },
        { type: 'separator' },
        {
          label: '人格与氛围（也可点吧台钥匙切换）',
          submenu: [
            ['normal', '白银之钥 · 正常元气'],
            ['auto', '黄金之钥 · 自动（深夜/高醉/拒审切 Level 4）'],
            ['yami', '女神碎片 · Level 4 暗影病娇'],
          ].map(([v, label]) => ({
            label,
            type: 'radio',
            checked: (settings.personaMode || 'auto') === v,
            click: () => {
              settings.personaMode = v;
              save();
              buildMenu();
              if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
            },
          })),
        },
        { type: 'separator' },
        { label: '皮肤包切换', submenu: packItems },
        {
          label: '吧台场景（自定义）',
          submenu: BAR_MODES.map(([v, label]) => ({
            label,
            type: 'radio',
            checked: (settings.barMode || 'full') === v,
            click: () => {
              settings.barMode = v;
              save();
              buildMenu();
              if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
            },
          })),
        },
        {
          label: '画面比例（自定义）',
          submenu: Object.entries(ASPECTS).map(([v, a]) => ({
            label: a.label,
            type: 'radio',
            checked: (settings.aspect || '16:9') === v,
            click: () => { settings.aspect = v; setScale(settings.scale, true); },
          })),
        },
        {
          label: '大小（也可拖右下角边缘）',
          submenu: Object.entries(SCALES).map(([k, v]) => ({
            label: k, type: 'radio', checked: Math.abs(settings.scale - v) < 0.02, click: () => setScale(v),
          })),
        },
      ],
    },
    {
      label: '始终浮在顶层（也可点吧台蜡烛切换）', type: 'checkbox', checked: settings.alwaysOnTop !== false,
      click: (m) => {
        settings.alwaysOnTop = m.checked;
        save();
        applyAlwaysOnTop(m.checked);
        buildMenu();
        if (win && !win.isDestroyed()) win.webContents.send('config', cfg());
      },
    },
    {
      label: '鼠标穿透', type: 'checkbox', checked: !!settings.clickThrough,
      click: (m) => { settings.clickThrough = m.checked; save(); applyClickThrough(); },
    },
    {
      label: '触屏模式（手指直接拖/点）', type: 'checkbox', checked: !!settings.touchMode,
      click: (m) => { settings.touchMode = m.checked; save(); applyClickThrough(); if (win) win.webContents.send('config', cfg()); },
    },
    {
      label: '回到右下角',
      click: () => {
        if (!win || win.isDestroyed()) return;
        const wa = screen.getPrimaryDisplay().workArea, { width, height } = winSize();
        win.setPosition(wa.x + wa.width - width - 24, wa.y + wa.height - height);
        bringPetToFront();
      },
    },
    { type: 'separator' },

    {
      label: '允许远程控制（看板回复 / 审批）', type: 'checkbox', checked: !!settings.remoteControl,
      click: (m) => { settings.remoteControl = m.checked; save(); },
    },
    {
      label: '开机自动启动', type: 'checkbox',
      checked: app.getLoginItemSettings({ path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath }).openAtLogin,
      enabled: app.isPackaged,
      click: (m) => app.setLoginItemSettings({ openAtLogin: m.checked, path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath }),
    },
    {
      label: '调试信息', type: 'checkbox', checked: !!settings.debug,
      click: (m) => { settings.debug = m.checked; save(); if (win) win.webContents.send('config', cfg()); },
    },
    {
      label: packSyncing ? '📦 正在从 NAS 同步素材包…' : '📦 从 NAS 拉取 / 更新素材包',
      enabled: !packSyncing,
      click: () => triggerPackSync(settings.packId === 'builtin' ? 'femme-soule' : settings.packId, { force: false, notify: true }),
    },
    { label: updating ? '正在更新…' : '检查更新（拉取最新代码并重启）', enabled: !app.isPackaged && !updating, click: runUpdate },
    { label: '🌹 锁定 Agent 并关机 / 重启…', click: () => { runPowerActionDialog().catch(() => {}); } },
    { label: '退出', click: () => app.quit() },
  ];
}

function buildMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

ipcMain.on('pet-context-menu', (e) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: win });
});

const runDemo = createDemoRunner({
  app,
  screen,
  ipcMain,
  getWin: () => win,
  getBubbleWin: ui.getBubbleWin,
  morning: () => morning,
  mailNotice: () => mailNotice,
  quotaNotice: () => quotaNotice,
  settings,
  cfg,
  VX,
  setScale,
  setPanelMode: ui.setPanelMode,
  onClaudeEvent: runtime.onClaudeEvent,
  folded: ui.folded,
  save,
});

if (!process.env.AME_DEMO && !app.requestSingleInstanceLock()) app.quit();

app.whenReady().then(() => {
  packLoader.registerProtocol(protocol, net, packLoader.defaultPacksDir(), () => settings.soundtrackDir || packLoader.DEFAULT_SOUNDTRACK_DIR);
  createWindow();
  const bubbleWin = ui.createBubble();

  // Prefer local pack tray/mascot pixel icon if available; fallback cleanly to bundled tray.png
  let trayIconPath = path.join(__dirname, 'assets', 'tray.png');
  const iconRel = activeManifest && (activeManifest.trayIcon || activeManifest.mascotIcon);
  if (iconRel) {
    const absIcon = packLoader.resolvePackFile(packLoader.defaultPacksDir(), settings.packId, iconRel);
    if (absIcon && fs.existsSync(absIcon)) trayIconPath = absIcon;
  }
  const trayImg = nativeImage.createFromPath(trayIconPath);
  if (win && !win.isDestroyed() && typeof win.setIcon === 'function') {
    try { win.setIcon(trayImg); } catch {}
  }
  tray = new Tray(trayImg);
  tray.setToolTip('Windose 桌宠 · Femme Soule（左键单击唤到最前）');
  tray.on('click', () => bringPetToFront());
  buildMenu();
  syncVoiceHotkey();
  if (!process.env.AME_DEMO && settings.packId && settings.packId !== 'builtin' && !activeManifest) {
    triggerPackSync(settings.packId, { force: false, notify: false }).catch(() => {});
  }

  // Keep screen-saver topmost Z-order alive on Windows after Win+D / display changes / resume (only when enabled)
  screen.on('display-metrics-changed', () => { if (settings.alwaysOnTop !== false) applyAlwaysOnTop(false); });
  powerMonitor.on('resume', () => { if (settings.alwaysOnTop !== false) applyAlwaysOnTop(false); });
  powerMonitor.on('shutdown', () => { if (runtime) runtime.freezeSnapshot(); });
  setInterval(() => {
    if (settings.alwaysOnTop !== false && win && !win.isDestroyed()) {
      win.setAlwaysOnTop(true, 'screen-saver', 0);
      const bw = ui.getBubbleWin();
      if (bw && !bw.isDestroyed() && bw.isVisible()) {
        bw.setAlwaysOnTop(true, 'screen-saver', 1);
        bw.moveTop();
      }
      if (bgmWindow && bgmWindow.isVisible()) bgmWindow.applyZOrder();
      if (todoWindow && todoWindow.isVisible()) todoWindow.applyZOrder();
    }
    raiseNotices();
  }, 6000);

  if (ui.chatMode()) {
    bridge.start();
    bubbleWin.webContents.once('did-finish-load', () => {
      runtime.pushBubble(null);
      ui.placeBubble();
      bubbleWin.showInactive();
    });
  }

  if (process.env.AME_DEMO) return runDemo(process.env.AME_DEMO);

  setTimeout(() => adoptRunning({
    sessions: runtime.sessions,
    bridge,
    home: app.getPath('home'),
    isClaude: (n) => CLAUDE_EXE.test(n),
    isTerminal: (n) => TERM_HOSTS.test(n),
    onChange: () => { runtime.pushBubble(null); buildMenu(); },
  }).then(() => {
    runtime.pushBubble(null);
    buildMenu();
    return runtime.refreshMeshRoles();
  }).catch((e) => console.error('adopt:', e.message)), 1500);

  // Foreground window activity classifier (with unknown-app LLM cache) + Windows SMTC media monitor
  systemContext = createSystemContext({
    cacheFile: path.join(app.getPath('userData'), 'activity-rules.json'),
    classifyUnknown: (info) => callLocalBridge('/clippy/voice', { op: 'classify_activity', classify: info }, 15000),
    pollIntervalMs: 12000,
    dwellMs: 20000,
  });
  systemContext.start();
  if (isWin) setTimeout(() => { ncmPanelApi.status({ fast: false }).catch(() => {}); }, 1800);

  // Replace uiohook-napi keydown trigger with native Electron powerMonitor idle polling (every 2s)
  let lastBgNcmSig = '';
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      const idleSec = powerMonitor.getSystemIdleTime();
      const ctxSnap = systemContext ? systemContext.getLatest() : null;
      const act = ctxSnap ? {
        category: ctxSnap.category || 'neutral',
        label: ctxSnap.label || ctxSnap.processName || '',
        mediaPlaying: Boolean(ctxSnap.media && ctxSnap.media.playing),
      } : null;
      win.webContents.send('idle-sec', idleSec, act);
      if (isWin && ctxSnap && ctxSnap.media && /cloudmusic|netease/i.test(String(ctxSnap.media.app || '')) && ctxSnap.media.title) {
        const sig = `${ctxSnap.media.playing}|${ctxSnap.media.title}|${ctxSnap.media.artist || ''}`;
        if (sig !== lastBgNcmSig) {
          lastBgNcmSig = sig;
          ncmPanelApi.status({ fast: true }).catch(() => {});
        }
      }
      if (idleSec < 3) {
        morning.onKey();
        mailNotice.onKey();
      }
    } catch {}
  }, 2000);
});

// Cursor position for subtle parallax, in logical canvas units relative to the window
setInterval(() => {
  if (!win || win.isDestroyed()) return;
  const p = screen.getCursorScreenPoint(), b = win.getBounds();
  win.webContents.send('mouse', { x: (p.x - b.x) / settings.scale + VX, y: (p.y - b.y) / settings.scale });
}, 50);

app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch {} if (systemContext) systemContext.stop(); bridge.stop(); });
app.on('window-all-closed', () => app.quit());
