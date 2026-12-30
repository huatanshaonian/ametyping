'use strict';
// Bubble panel window, P-chan fold state, and main-process cursor/touch drag & resize controllers.

const fs = require('fs');
const path = require('path');

const BAR_WORKING = new Set(['message', 'thinking', 'reading', 'error']);

// Bar glass slot priority: actionable sessions always stay at the front (left-to-right),
// ties broken by most recent activity timestamp.
//   0: 等你确认 (asking / permission card)
//   1: 等你回复 (replyWaiting / non-asking waiting)
//   2: 进行中   (working)
//   3: 完成     (done)
//   4: 空闲     (idle / paused)
function slotPriority(s) {
  if (!s) return 9;
  if (s.state === 'waiting') {
    const isConfirm = Boolean(s.asking) || (Array.isArray(s.permissions) && s.permissions.length > 0);
    return isConfirm ? 0 : 1;
  }
  if (BAR_WORKING.has(s.state)) return 2;
  if (s.state === 'done') return 3;
  return 4;
}

function sortBarSlots(live) {
  return [...(live || [])].sort((a, b) => {
    const pa = slotPriority(a);
    const pb = slotPriority(b);
    if (pa !== pb) return pa - pb;
    return (b.last || 0) - (a.last || 0);
  });
}

function createPanelAndGestures({
  app,
  BrowserWindow,
  ipcMain,
  screen,
  settings,
  save,
  ART_W,
  winSize,
  setScale,
  buildMenu,
  bridge,
  getWin,
  getSessions,
  getSessionLabel = (s) => s.title || s.project || s.provider || 'AI',
  getRestorableCount = () => ({ primary: 0, total: 0 }),
  onPushBubble,
}) {
  const chatMode = () => settings.panelMode === 'chat';
  const pchanMode = () => settings.panelMode === 'pchan';
  const chatUi = () => chatMode() || pchanMode();
  const sizeKeys = () => (chatUi() ? ['chatW', 'chatH', 680, 460] : ['panelW', 'panelH', 600, 280]);

  if (settings.panelCollapsed) {
    if (settings.panelMode === 'popup') settings.panelMode = 'pchan';
    delete settings.panelCollapsed;
  }

  let bubW, bubH;
  function loadPanelSize() {
    const [kw, kh, dw, dh] = sizeKeys();
    bubW = settings[kw] || dw;
    bubH = settings[kh] || dh;
  }
  loadPanelSize();

  let panelPeek = false;
  let panelUnread = 0;
  let bubbleWin = null;
  const folded = () => pchanMode() && !panelPeek;
  const getBubbleWin = () => bubbleWin;

  function clampToScreen(x, y, w, h) {
    const d = screen.getDisplayMatching({ x, y, width: w, height: h }).workArea;
    // In transparent 1:1 mode on a fixed 16:9 transparent canvas, allow the invisible side wings to overhang
    // screen edges so the visible 1:1 counter can still snap flush to monitor edges.
    const wing = (settings.barMode !== 'full' && w > h) ? Math.round((w - h) / 2) : 0;
    return {
      x: Math.round(Math.max(d.x - wing, Math.min(d.x + d.width - w + wing, x))),
      y: Math.round(Math.max(d.y, Math.min(d.y + d.height - h, y))),
    };
  }

  function clampPanelBounds(x, y, w, h) {
    const cx = Math.round(x + w / 2);
    const cy = Math.round(y + 20);
    const wa = screen.getDisplayMatching({ x: cx, y: cy, width: 1, height: 1 }).workArea;
    const keepVisibleX = Math.min(140, Math.round(w * 0.4));
    const minX = wa.x - w + keepVisibleX;
    const maxX = wa.x + wa.width - keepVisibleX;
    const minY = wa.y;
    const maxY = Math.max(wa.y, wa.y + wa.height - 36);
    return {
      x: Math.round(Math.max(minX, Math.min(maxX, x))),
      y: Math.round(Math.max(minY, Math.min(maxY, y))),
    };
  }

  function hasCustomPanelPos() {
    return Number.isFinite(settings.panelX) && Number.isFinite(settings.panelY);
  }

  function defaultPanelPos() {
    const win = getWin();
    const b = win && !win.isDestroyed() ? win.getBounds() : null;
    const wa = b ? screen.getDisplayMatching(b).workArea : screen.getPrimaryDisplay().workArea;
    if (!b) {
      return clampPanelBounds(wa.x + wa.width - bubW - 24, wa.y + wa.height - bubH - 24, bubW, bubH);
    }
    const cx = Math.round(b.x + b.width / 2 - bubW / 2);
    // Prefer above the pet when there is room; otherwise clamp inside the work area beside/over it.
    const aboveY = b.y - bubH - 8;
    const y = aboveY >= wa.y ? aboveY : Math.max(wa.y, Math.min(wa.y + wa.height - bubH, b.y + b.height - bubH));
    const x = Math.max(wa.x, Math.min(wa.x + wa.width - bubW, cx));
    return { x: Math.round(x), y: Math.round(y) };
  }

  // Keep the expanded rabbit companion panel ABOVE the desktop pet so the pet never covers it.
  function keepAmeOnTop() {
    if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      const on = settings.alwaysOnTop !== false;
      bubbleWin.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal', on ? 1 : 0);
      bubbleWin.moveTop();
    }
  }

  function sendPanel() {
    const win = getWin();
    if (!win || win.isDestroyed()) return;
    const all = [...getSessions().values()];
    const live = all.filter((s) => s.state !== 'ended');
    const recent = sortBarSlots(live).slice(0, 3);
    const rest = getRestorableCount() || { primary: 0, total: 0 };
    win.webContents.send('panel', {
      collapsed: folded(),
      unread: live.length ? panelUnread : 0,
      waiting: live.some((s) => s.state === 'waiting'),
      n: live.length,
      restorable: Math.max(0, Number(rest.primary) || 0),
      restorableTotal: Math.max(0, Number(rest.total) || 0),
      slots: recent.map((s) => ({
        id: s.id,
        label: getSessionLabel(s) || s.title || s.project || s.provider || 'AI',
        state: s.state,
        asking: Boolean(s.asking),
        ...(s.replyWaiting && !s.asking ? { replyWaiting: true } : {}),
      })),
    });
  }

  function sendFolded() {
    if (bubbleWin && !bubbleWin.isDestroyed()) bubbleWin.webContents.send('bubble-collapsed', folded());
    sendPanel();
  }

  function placeBubble() {
    if (!bubbleWin || bubbleWin.isDestroyed()) return;
    const pos = hasCustomPanelPos()
      ? clampPanelBounds(settings.panelX, settings.panelY, bubW, bubH)
      : defaultPanelPos();
    if (hasCustomPanelPos()) {
      settings.panelX = pos.x;
      settings.panelY = pos.y;
    }
    bubbleWin.setBounds({ x: pos.x, y: pos.y, width: bubW, height: bubH });
    keepAmeOnTop();
  }

  function hideBubble() {
    if (bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) bubbleWin.hide();
    if (panelPeek) { panelPeek = false; sendFolded(); }
  }

  // sessionId: open the panel on this session (a click on its glass, or click on rabbit mascot)
  function expandPanel(sessionId) {
    if (!bubbleWin || bubbleWin.isDestroyed()) return;
    const rest = getRestorableCount() || { primary: 0, total: 0 };
    if (!getSessions().size && !rest.total && !chatUi()) return;
    // Clicking the rabbit while already expanded (without picking a specific glass) folds it cleanly back
    if (pchanMode() && panelPeek && !sessionId && bubbleWin.isVisible()) {
      hideBubble();
      return;
    }
    if (chatUi()) bridge.start();
    if (pchanMode()) { panelPeek = true; sendFolded(); }
    onPushBubble(typeof sessionId === 'string' && getSessions().has(sessionId) ? sessionId : null);
    placeBubble();
    bubbleWin.show();
    keepAmeOnTop();
  }

  function setPanelMode(v) {
    settings.panelMode = v;
    save();
    buildMenu();
    loadPanelSize();
    if (chatUi()) bridge.start();
    panelPeek = false;
    sendFolded();
    onPushBubble(null);
    if (!bubbleWin || bubbleWin.isDestroyed()) return;
    if (chatMode()) { placeBubble(); bubbleWin.showInactive(); }
    else if (v === 'off' || v === 'pchan') hideBubble();
    else if (bubbleWin.isVisible()) placeBubble();
  }

  function createBubble() {
    const on = settings.alwaysOnTop !== false;
    bubbleWin = new BrowserWindow({
      width: bubW, height: bubH, transparent: true, frame: false, resizable: false, thickFrame: false,
      hasShadow: false, skipTaskbar: true, alwaysOnTop: on, show: false,
      webPreferences: { preload: path.join(__dirname, 'bubble-preload.js'), backgroundThrottling: false },
    });
    bubbleWin.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal', on ? 1 : 0);
    bubbleWin.loadFile('bubble.html');
    bubbleWin.webContents.on('did-finish-load', () => { onPushBubble(null); sendFolded(); });
    bubbleWin.on('focus', keepAmeOnTop);
    bubbleWin.on('blur', () => endPanelResize());
    bubbleWin.webContents.on('console-message', (_e, level, message, line, source) => {
      if (level < 1) return;
      try {
        fs.appendFileSync(
          path.join(app.getPath('userData'), 'renderer.log'),
          `${new Date().toISOString()} [panel] ${message} (${path.basename(source || '')}:${line})\n`
        );
      } catch {}
    });
    return bubbleWin;
  }

  // ---- Bubble panel drag & resize (fully independent free positioning) ----
  let panelGest = null, panelTimer = null;
  function endPanelResize() {
    if (!panelGest) return;
    const wasDrag = panelGest.drag;
    clearInterval(panelTimer);
    panelGest = null;
    if (wasDrag) {
      if (bubbleWin && !bubbleWin.isDestroyed()) {
        const pb = bubbleWin.getBounds();
        settings.panelX = pb.x;
        settings.panelY = pb.y;
        save();
      }
      return;
    }
    const [kw, kh] = sizeKeys();
    settings[kw] = bubW; settings[kh] = bubH; save();
  }

  ipcMain.on('bubble-close', () => hideBubble());
  ipcMain.on('bubble-collapse', (_e, v) => {
    if (!v) expandPanel();
    else if (!pchanMode()) setPanelMode('pchan');
    else hideBubble();
  });
  ipcMain.on('panel-expand', (_e, sessionId) => expandPanel(sessionId));
  ipcMain.on('bubble-unread', (_e, n) => { panelUnread = n | 0; sendPanel(); });
  ipcMain.on('bubble-size', () => {});

  ipcMain.on('bubble-gesture', (_e, kind) => {
    if (!bubbleWin || bubbleWin.isDestroyed()) return;
    if (kind === 'resize-start') {
      const p = screen.getCursorScreenPoint();
      const pb = bubbleWin.getBounds();
      settings.panelX = pb.x;
      settings.panelY = pb.y;
      panelGest = { x0: p.x, y0: p.y, w0: bubW, h0: bubH };
      clearInterval(panelTimer);
      panelTimer = setInterval(() => {
        const c = screen.getCursorScreenPoint();
        const w = Math.max(380, Math.min(1400, panelGest.w0 + c.x - panelGest.x0));
        const h = Math.max(180, Math.min(1000, panelGest.h0 + c.y - panelGest.y0));
        if (w !== bubW || h !== bubH) { bubW = w; bubH = h; placeBubble(); }
      }, 16);
    } else if (kind === 'resize-end') {
      endPanelResize();
    } else if (kind === 'drag-start') {
      const p = screen.getCursorScreenPoint();
      const pb = bubbleWin.getBounds();
      panelGest = { drag: true, mx0: p.x, my0: p.y, x0: pb.x, y0: pb.y };
      clearInterval(panelTimer);
      panelTimer = setInterval(() => {
        if (!bubbleWin || bubbleWin.isDestroyed() || !panelGest) return;
        const c = screen.getCursorScreenPoint(), g = panelGest;
        const pos = clampPanelBounds(g.x0 + (c.x - g.mx0), g.y0 + (c.y - g.my0), bubW, bubH);
        settings.panelX = pos.x;
        settings.panelY = pos.y;
        bubbleWin.setBounds({ x: pos.x, y: pos.y, width: bubW, height: bubH });
      }, 8);
    } else if (kind === 'drag-end') {
      endPanelResize();
    }
  });

  // ---- Ame character window drag & resize (mouse cursor polling + touch coordinate forwarding) ----
  let gest = null, gestTimer = null;
  const fingerOnScreen = (x, y) => {
    const b = getWin().getBounds();
    return { x: b.x + x, y: b.y + y };
  };

  function stepGesture() {
    const win = getWin();
    if (!win || win.isDestroyed() || !gest) return;
    const p = gest.touch ? gest.at : screen.getCursorScreenPoint();
    if (gest.kind === 'drag') {
      const c = clampToScreen(p.x - gest.dx, p.y - gest.dy, gest.w, gest.h);
      if (c.x !== gest.lx || c.y !== gest.ly) {
        win.webContents.send('winmove', c.x - gest.lx, c.y - gest.ly);
        gest.lx = c.x; gest.ly = c.y;
        win.setBounds({ x: c.x, y: c.y, width: gest.w, height: gest.h });
      }
    } else {
      const baseW = typeof ART_W === 'function' ? ART_W() : ART_W;
      const s = Math.max(0.5, Math.min(2.0, (gest.w + p.x - gest.x0) / Math.max(120, baseW)));
      if (Math.abs(s - settings.scale) > 0.005) setScale(s, false, 'corner');
    }
  }

  function endGesture() {
    if (!gest) return;
    clearInterval(gestTimer);
    gestTimer = null;
    const kind = gest.kind;
    gest = null;
    const win = getWin();
    if (!win || win.isDestroyed()) return;
    if (kind === 'drag') {
      const [x, y] = win.getPosition();
      settings.x = x; settings.y = y; save();
    } else {
      setScale(settings.scale, true, 'corner');
    }
  }

  const isTouchGestureActive = () => Boolean(gest && gest.touch);

  ipcMain.on('gesture', (_e, kind, x, y) => {
    const win = getWin();
    if (!win || win.isDestroyed()) return;
    if (kind === 'drag-start' || kind === 'resize-start') {
      endGesture();
      const touch = Number.isFinite(x) && Number.isFinite(y);
      const p = touch ? fingerOnScreen(x, y) : screen.getCursorScreenPoint(), b = win.getBounds();
      const sz = winSize();
      gest = { kind: kind === 'drag-start' ? 'drag' : 'resize', dx: p.x - b.x, dy: p.y - b.y, x0: p.x, w: sz.width, h: sz.height, lx: b.x, ly: b.y, touch, at: p };
      gestTimer = setInterval(stepGesture, 8);
    } else if (kind === 'drag-end' || kind === 'resize-end' || kind === 'end') {
      endGesture();
    }
  });

  ipcMain.on('gesture-at', (_e, x, y) => {
    const win = getWin();
    if (win && !win.isDestroyed() && gest && gest.touch && Number.isFinite(x) && Number.isFinite(y)) {
      gest.at = fingerOnScreen(x, y);
      stepGesture();
    }
  });

  ipcMain.on('drag-by', (_e, dx, dy) => {
    const win = getWin();
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    const c = clampToScreen(b.x + dx, b.y + dy, b.width, b.height);
    win.setPosition(c.x, c.y);
  });

  return {
    chatMode,
    pchanMode,
    folded,
    getBubbleWin,
    clampToScreen,
    createBubble,
    placeBubble,
    hideBubble,
    expandPanel,
    setPanelMode,
    sendPanel,
    keepAmeOnTop,
    endGesture,
    endPanelResize,
    isTouchGestureActive,
  };
}

module.exports = { createPanelAndGestures, slotPriority, sortBarSlots };
