'use strict';
// Matte-gothic confirmation dialog anchored near the rose glass dome:
// locks active terminal agent snapshot and triggers Windows shutdown or reboot.

const path = require('path');
const { BrowserWindow } = require('electron');

const PANEL_W = 420;
const PANEL_H = 398;

function createPowerDialog({ screen, ipcMain, getPetWin, settings, onExecute }) {
  let dlgWin = null;
  let dragOff = null;
  let lastPayload = null;

  function placeNearRose() {
    if (!dlgWin || dlgWin.isDestroyed()) return;
    const petWin = getPetWin();
    if (!petWin || petWin.isDestroyed()) return;
    const pb = petWin.getBounds();
    const wa = screen.getDisplayMatching(pb).workArea;
    const isFull = settings.barMode === 'full';
    // Anchor near right wing (rose glass dome) in 16:9 full bar, or centered above pet in 1:1
    const anchorX = isFull
      ? pb.x + pb.width - PANEL_W - 14
      : pb.x + Math.round((pb.width - PANEL_W) / 2);
    const x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - PANEL_W - 8, anchorX));
    let y = pb.y - PANEL_H - 8;
    if (y < wa.y + 8) y = Math.min(wa.y + wa.height - PANEL_H - 8, pb.y + 24);
    dlgWin.setBounds({ x: Math.round(x), y: Math.round(y), width: PANEL_W, height: PANEL_H });
  }

  function applyZOrder() {
    if (!dlgWin || dlgWin.isDestroyed()) return;
    if (settings.alwaysOnTop !== false) {
      dlgWin.setAlwaysOnTop(true, 'screen-saver', 2);
      if (dlgWin.isVisible()) dlgWin.moveTop();
    } else {
      dlgWin.setAlwaysOnTop(false);
    }
  }

  function sendData(payload) {
    if (!dlgWin || dlgWin.isDestroyed()) return;
    try { dlgWin.webContents.send('power-data', payload); } catch {}
  }

  function ensureWindow() {
    if (dlgWin && !dlgWin.isDestroyed()) return dlgWin;
    dlgWin = new BrowserWindow({
      width: PANEL_W,
      height: PANEL_H,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: settings.alwaysOnTop !== false,
      webPreferences: {
        preload: path.join(__dirname, 'power-dialog-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    dlgWin.loadFile(path.join(__dirname, 'power-dialog.html'));
    dlgWin.webContents.on('did-finish-load', () => {
      if (lastPayload) sendData(lastPayload);
    });
    dlgWin.on('closed', () => { dlgWin = null; });
    return dlgWin;
  }

  function show(payload) {
    lastPayload = { ...payload, shade: settings.shade || '' };
    const w = ensureWindow();
    placeNearRose();
    applyZOrder();
    sendData(lastPayload);
    w.show();
    w.focus();
  }

  function hide() {
    if (dlgWin && !dlgWin.isDestroyed()) dlgWin.hide();
  }

  function isVisible() {
    return Boolean(dlgWin && !dlgWin.isDestroyed() && dlgWin.isVisible());
  }

  ipcMain.on('power-close', () => hide());
  ipcMain.handle('power-execute', async (_e, action) => {
    if (action !== 'shutdown' && action !== 'reboot') return { ok: false, msg: '无效操作' };
    if (typeof onExecute !== 'function') return { ok: false, msg: '未绑定执行器' };
    const r = await onExecute(action);
    if (r && r.ok) setTimeout(() => hide(), 900);
    return r || { ok: false, msg: '执行失败' };
  });

  ipcMain.on('power-drag-start', () => {
    if (!dlgWin || dlgWin.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const b = dlgWin.getBounds();
    dragOff = { dx: p.x - b.x, dy: p.y - b.y };
  });
  ipcMain.on('power-drag-move', () => {
    if (!dragOff || !dlgWin || dlgWin.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    dlgWin.setPosition(p.x - dragOff.dx, p.y - dragOff.dy);
  });
  ipcMain.on('power-drag-end', () => { dragOff = null; });

  return {
    show,
    hide,
    isVisible,
    applyZOrder,
    getWindow: () => dlgWin,
  };
}

module.exports = { createPowerDialog, PANEL_W, PANEL_H };
