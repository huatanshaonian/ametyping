'use strict';

const path = require('path');
const { BrowserWindow } = require('electron');

const PANEL_W = 396;
const PANEL_H = 448;

function createBgmWindow({ screen, ipcMain, getPetWin, settings, save, onPetMuteToggle, onAlbumFrameToggle, onStateSync }) {
  let bgmWin = null;
  let lastState = null;
  let dragOff = null;

  function placeNearPet() {
    if (!bgmWin || bgmWin.isDestroyed()) return;
    const petWin = getPetWin();
    if (!petWin || petWin.isDestroyed()) return;
    const pb = petWin.getBounds();
    const wa = screen.getDisplayMatching(pb).workArea;
    // Anchor above the left wing (gramophone side) when in 16:9 full bar, or above counter center in 1:1
    const isFull = settings.barMode === 'full';
    const anchorX = isFull ? pb.x + Math.round(pb.width * 0.16) : pb.x + Math.round((pb.width - PANEL_W) / 2);
    const x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - PANEL_W - 8, anchorX));
    let y = pb.y - PANEL_H - 8;
    if (y < wa.y + 8) y = Math.min(wa.y + wa.height - PANEL_H - 8, pb.y + 24);
    bgmWin.setBounds({ x, y, width: PANEL_W, height: PANEL_H });
  }

  function applyZOrder() {
    if (!bgmWin || bgmWin.isDestroyed()) return;
    if (settings.alwaysOnTop !== false) {
      bgmWin.setAlwaysOnTop(true, 'screen-saver', 1);
      // moveTop() on Windows re-shows a hidden window (SetWindowPos), so a closed panel popped back on
      // display-metrics-changed / resume via applyAlwaysOnTop(). Only lift it while it is actually shown.
      if (bgmWin.isVisible()) bgmWin.moveTop();
    } else {
      bgmWin.setAlwaysOnTop(false);
    }
  }

  function pushToPanel() {
    if (!bgmWin || bgmWin.isDestroyed()) return;
    try {
      const base = lastState && typeof lastState === 'object' ? lastState : {};
      bgmWin.webContents.send('bgm-state', { ...base, petMuted: !!settings.petMuted, albumFrame: settings.albumFrame !== false });
    } catch {}
  }

  function ensureWindow() {
    if (bgmWin && !bgmWin.isDestroyed()) return bgmWin;
    bgmWin = new BrowserWindow({
      width: PANEL_W,
      height: PANEL_H,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: settings.alwaysOnTop !== false,
      webPreferences: {
        preload: path.join(__dirname, 'bgm-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    bgmWin.loadFile(path.join(__dirname, 'bgm-panel.html'));
    bgmWin.webContents.once('did-finish-load', () => pushToPanel());
    bgmWin.on('closed', () => { bgmWin = null; });
    return bgmWin;
  }

  function show() {
    const w = ensureWindow();
    placeNearPet();
    applyZOrder();
    w.show();
    pushToPanel();
    try { w.webContents.send('bgm-panel-shown'); } catch {}
  }

  function hide() {
    if (bgmWin && !bgmWin.isDestroyed()) bgmWin.hide();
  }

  function toggle() {
    if (bgmWin && !bgmWin.isDestroyed() && bgmWin.isVisible()) {
      hide();
      return false;
    }
    show();
    return true;
  }

  function isVisible() {
    return Boolean(bgmWin && !bgmWin.isDestroyed() && bgmWin.isVisible());
  }

  ipcMain.on('bgm-toggle-panel', () => toggle());
  ipcMain.on('bgm-close', () => hide());
  ipcMain.on('bgm-toggle-pet-mute', () => {
    if (onPetMuteToggle) onPetMuteToggle();
    pushToPanel();
  });
  ipcMain.on('bgm-toggle-album-frame', () => {
    if (onAlbumFrameToggle) onAlbumFrameToggle();
    pushToPanel();
  });

  ipcMain.on('bgm-cmd', (_e, msg) => {
    const petWin = getPetWin();
    if (!petWin || petWin.isDestroyed() || !msg || !msg.action) return;
    petWin.webContents.send('bgm-cmd', msg);
  });

  ipcMain.on('bgm-state-report', (_e, st) => {
    if (!st || typeof st !== 'object') return;
    lastState = st;
    // Persist user volume / loopMode / trackId lazily when changed
    let dirty = false;
    if (typeof st.volume === 'number' && Number.isFinite(st.volume) && Math.abs((settings.bgmVolume ?? 0.35) - st.volume) > 0.005) {
      settings.bgmVolume = Math.round(st.volume * 100) / 100;
      dirty = true;
    }
    if (typeof st.loopMode === 'string' && settings.bgmLoopMode !== st.loopMode) {
      settings.bgmLoopMode = st.loopMode;
      dirty = true;
    }
    if (st.track && st.track.id && settings.bgmTrackId !== st.track.id) {
      settings.bgmTrackId = st.track.id;
      dirty = true;
    }
    if (typeof st.sourceId === 'string' && st.sourceId && settings.bgmSourceId !== st.sourceId) {
      settings.bgmSourceId = st.sourceId;
      dirty = true;
    }
    if (dirty && save) save();
    if (onStateSync) onStateSync(st);
    pushToPanel();
  });

  ipcMain.on('bgm-drag-start', () => {
    if (!bgmWin || bgmWin.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const b = bgmWin.getBounds();
    dragOff = { dx: p.x - b.x, dy: p.y - b.y };
  });
  ipcMain.on('bgm-drag-move', () => {
    if (!dragOff || !bgmWin || bgmWin.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    bgmWin.setPosition(p.x - dragOff.dx, p.y - dragOff.dy);
  });
  ipcMain.on('bgm-drag-end', () => { dragOff = null; });

  return {
    show,
    hide,
    toggle,
    isVisible,
    applyZOrder,
    pushToPanel,
    getWindow: () => bgmWin,
  };
}

module.exports = { createBgmWindow };
