'use strict';

const path = require('path');
const { BrowserWindow } = require('electron');

const PANEL_W = 528;
const PANEL_H = 442;

function createTodoWindow({ screen, ipcMain, getPetWin, settings, onOpenWeb, onPlanCompleted }) {
  let todoWin = null;
  let dragOff = null;

  function placeNearPet() {
    if (!todoWin || todoWin.isDestroyed()) return;
    const petWin = getPetWin();
    if (!petWin || petWin.isDestroyed()) return;
    const pb = petWin.getBounds();
    const wa = screen.getDisplayMatching(pb).workArea;
    // Anchor above the left wing (plan book side) when in 16:9 full bar, or centered above counter in 1:1
    const isFull = settings.barMode === 'full';
    const anchorX = isFull
      ? pb.x + Math.round(pb.width * 0.04)
      : pb.x + Math.round((pb.width - PANEL_W) / 2);
    const x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - PANEL_W - 8, anchorX));
    let y = pb.y - PANEL_H - 8;
    if (y < wa.y + 8) y = Math.min(wa.y + wa.height - PANEL_H - 8, pb.y + 24);
    todoWin.setBounds({ x, y, width: PANEL_W, height: PANEL_H });
  }

  function applyZOrder() {
    if (!todoWin || todoWin.isDestroyed()) return;
    if (settings.alwaysOnTop !== false) {
      todoWin.setAlwaysOnTop(true, 'screen-saver', 1);
      if (todoWin.isVisible()) todoWin.moveTop();
    } else {
      todoWin.setAlwaysOnTop(false);
    }
  }

  function ensureWindow() {
    if (todoWin && !todoWin.isDestroyed()) return todoWin;
    todoWin = new BrowserWindow({
      width: PANEL_W,
      height: PANEL_H,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: settings.alwaysOnTop !== false,
      webPreferences: {
        preload: path.join(__dirname, 'todo-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    todoWin.loadFile(path.join(__dirname, 'todo-panel.html'));
    todoWin.on('closed', () => { todoWin = null; });
    return todoWin;
  }

  function show() {
    const w = ensureWindow();
    placeNearPet();
    applyZOrder();
    w.show();
    w.focus();
    try { w.webContents.send('todo-panel-shown'); } catch {}
  }

  function hide() {
    if (todoWin && !todoWin.isDestroyed()) todoWin.hide();
  }

  function toggle() {
    if (todoWin && !todoWin.isDestroyed() && todoWin.isVisible()) {
      hide();
      return false;
    }
    show();
    return true;
  }

  function isVisible() {
    return Boolean(todoWin && !todoWin.isDestroyed() && todoWin.isVisible());
  }

  ipcMain.on('todo-toggle-panel', () => toggle());
  ipcMain.on('todo-close', () => hide());
  ipcMain.on('todo-open-web', (_e, hash) => {
    if (onOpenWeb) onOpenWeb(typeof hash === 'string' && hash ? hash : '#todo');
  });
  ipcMain.on('todo-notify-done', (_e, text) => {
    if (onPlanCompleted) onPlanCompleted(typeof text === 'string' ? text : '');
  });

  ipcMain.on('todo-drag-start', () => {
    if (!todoWin || todoWin.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const b = todoWin.getBounds();
    dragOff = { dx: p.x - b.x, dy: p.y - b.y };
  });
  ipcMain.on('todo-drag-move', () => {
    if (!dragOff || !todoWin || todoWin.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    todoWin.setPosition(p.x - dragOff.dx, p.y - dragOff.dy);
  });
  ipcMain.on('todo-drag-end', () => { dragOff = null; });

  return {
    show,
    hide,
    toggle,
    isVisible,
    applyZOrder,
    getWindow: () => todoWin,
  };
}

module.exports = { createTodoWindow };
