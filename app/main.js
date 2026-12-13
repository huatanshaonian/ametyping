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

const { app, BrowserWindow, Tray, Menu, nativeImage, screen, ipcMain, shell, dialog, protocol, net, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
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
const packLoader = require('./pet/pack-loader');

// Must register custom scheme before app is ready for streaming <video> Range support.
packLoader.registerScheme(protocol);

const VX = 0;
const SCALES = { 小: 0.75, 中: 1.0, 大: 1.25 };
const BAR_DRINKS = [
  ['bottle_water', '纯净水（一键醒酒）'],
  ['bottle_hellmouth', '地狱之口（微醺 +16）'],
  ['bottle_hellquila', '地狱龙舌兰（+20）'],
  ['bottle_belphemead', '怠惰蜂蜜酒（+22）'],
  ['bottle_asmoretto', '色欲杏仁酒（+24）'],
  ['bottle_lucifabsinthe', '傲慢苦艾酒（+30）'],
  ['bottle_satavodka', '暴怒伏特加（+34）'],
  ['bottle_hellspiritus', '地狱生命之水（烈酒 +45）'],
];

let win = null, tray = null;
if (process.env.AME_PROFILE) app.setPath('userData', process.env.AME_PROFILE);
const PORT = +process.env.AME_PORT || 3940;
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

const settings = {
  scale: 1.0, petScaleV2: true, x: null, y: null, clickThrough: false, debug: false,
  panelMode: 'popup', remoteControl: false,
  dashboardUrl: 'https://win98.huatan.org',
  petSound: true, petVoice: true, packId: 'femme-soule', drunk: 0,
  quotaBubble: true, shade: '',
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

let activeManifest = packLoader.loadPackManifest(settings.packId);
const baseCanvas = () => (activeManifest && activeManifest.canvas) || { width: 320, height: 320, padTopRatio: 0.22, padSideRatio: 0.15 };
const artW = () => baseCanvas().width;
const artH = () => baseCanvas().height;

function winSize() {
  return { width: Math.round(artW() * settings.scale), height: Math.round(artH() * settings.scale) };
}

const cfg = () => ({
  scale: settings.scale,
  debug: !!settings.debug,
  breakNag: settings.breakNag !== false,
  touchMode: !!settings.touchMode,
  petSound: settings.petSound !== false,
  petVoice: settings.petVoice !== false,
  packId: settings.packId || 'femme-soule',
  drunk: settings.drunk || 0,
  canvasW: artW(),
  canvasH: artH(),
});

let runtime = null;
let morning = null, mailNotice = null, quotaNotice = null;

const ui = createPanelAndGestures({
  app,
  BrowserWindow,
  ipcMain,
  screen,
  settings,
  save,
  ART_W: artW,
  winSize,
  setScale: (s, commit) => setScale(s, commit),
  buildMenu: () => buildMenu(),
  bridge,
  getWin: () => win,
  getSessions: () => (runtime ? runtime.sessions : new Map()),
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
  keepAmeOnTop: ui.keepAmeOnTop,
  morning: () => morning,
  mailNotice: () => mailNotice,
  quotaNotice: () => quotaNotice,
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

const touchOn = () => !!settings.touchMode && !settings.clickThrough;
function applyClickThrough() {
  if (!win || win.isDestroyed()) return;
  if (touchOn()) win.setIgnoreMouseEvents(false);
  else { win.setShape([]); win.setIgnoreMouseEvents(true, { forward: true }); }
}

ipcMain.on('hit', (_e, v) => {
  if (win && !win.isDestroyed() && !settings.clickThrough && !touchOn()) win.setIgnoreMouseEvents(!v, { forward: true });
});
ipcMain.on('shape', (e, rects) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const ok = touchOn() && Array.isArray(rects) && rects.length <= 800 && rects.every((r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite));
  win.setShape(ok ? rects.map(([x, y, width, height]) => ({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })) : []);
});

ipcMain.handle('pet-pack-info', (_e, requestedPackId) => {
  const pid = typeof requestedPackId === 'string' && requestedPackId ? requestedPackId : settings.packId;
  const manifest = packLoader.loadPackManifest(pid);
  if (pid === settings.packId) activeManifest = manifest;
  return { packId: pid, manifest, available: packLoader.listPacks() };
});

ipcMain.on('pet-drunk', (e, v) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const next = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  if (settings.drunk !== next) {
    settings.drunk = next;
    save();
  }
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

function sendPetAction(action) {
  if (win && !win.isDestroyed()) win.webContents.send('pet-action', action);
}

function setScale(s, commit = true) {
  settings.scale = Math.max(0.5, Math.min(2.0, Number(s) || 1.0));
  if (!win || win.isDestroyed()) return;
  const { width, height } = winSize();
  const b = win.getBounds();
  const c = ui.clampToScreen(b.x, b.y, width, height);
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
  const { width, height } = winSize();
  const wa = screen.getPrimaryDisplay().workArea;
  const c0 = ui.clampToScreen(settings.x ?? wa.x + wa.width - width - 24, settings.y ?? wa.y + wa.height - height, width, height);
  win = new BrowserWindow({
    width, height, x: c0.x, y: c0.y,
    transparent: true, frame: false, resizable: false, thickFrame: false,
    hasShadow: false, skipTaskbar: true, alwaysOnTop: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'floating');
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
  win.on('move', () => ui.placeBubble());
  win.on('resize', () => ui.placeBubble());
  win.on('blur', () => ui.endGesture());
  win.on('moved', () => { const [px, py] = win.getPosition(); settings.x = px; settings.y = py; save(); });
  applyClickThrough();
}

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
  ];

  return [
    { label: '🌐 打开 Windose 桌面', click: () => openWebHash('') },
    { label: '💬 打开 AI 看板', click: () => openWebHash('#dashboard') },
    { label: '📊 查看 AI 额度', click: () => openWebHash('#magpie') },
    { type: 'separator' },

    {
      label: '🍸 吧台投喂',
      submenu: BAR_DRINKS.map(([id, label]) => ({
        label,
        click: () => sendPetAction({ type: 'drink', bottleId: id }),
      })),
    },
    { label: '🪙 抛硬币帮决定', click: () => sendPetAction({ type: 'coin-toss' }) },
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
    {
      label: '提醒与音效',
      submenu: [
        {
          label: '提示音与吧台音效（SE）', type: 'checkbox', checked: settings.petSound !== false,
          click: (m) => { settings.petSound = m.checked; save(); runtime.pushBubble(null); if (win) win.webContents.send('config', cfg()); },
        },
        {
          label: '角色语音（Voice）', type: 'checkbox', checked: settings.petVoice !== false,
          click: (m) => { settings.petVoice = m.checked; save(); if (win) win.webContents.send('config', cfg()); },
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
      label: '外观与皮肤包',
      submenu: [
        { label: '皮肤包切换', submenu: packItems },
        {
          label: '大小',
          submenu: Object.entries(SCALES).map(([k, v]) => ({
            label: k, type: 'radio', checked: Math.abs(settings.scale - v) < 1e-3, click: () => setScale(v),
          })),
        },
      ],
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
    { label: updating ? '正在更新…' : '检查更新（拉取最新代码并重启）', enabled: !app.isPackaged && !updating, click: runUpdate },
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
  packLoader.registerProtocol(protocol, net);
  createWindow();
  const bubbleWin = ui.createBubble();

  // Prefer local pack mascot pixel icon if available; fallback cleanly to bundled tray.png
  let trayIconPath = path.join(__dirname, 'assets', 'tray.png');
  if (activeManifest && activeManifest.mascotIcon) {
    const absIcon = packLoader.resolvePackFile(packLoader.defaultPacksDir(), settings.packId, activeManifest.mascotIcon);
    if (absIcon && fs.existsSync(absIcon)) trayIconPath = absIcon;
  }
  tray = new Tray(nativeImage.createFromPath(trayIconPath));
  tray.setToolTip('Windose 桌宠 · Femme Soule');
  buildMenu();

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
    onChange: () => runtime.pushBubble(null),
  }).catch((e) => console.error('adopt:', e.message)), 1500);

  // Replace uiohook-napi keydown trigger with native Electron powerMonitor idle polling (every 2s)
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      if (powerMonitor.getSystemIdleTime() < 3) {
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

app.on('will-quit', () => { bridge.stop(); });
app.on('window-all-closed', () => app.quit());
