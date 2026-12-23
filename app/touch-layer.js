'use strict';
const path = require('node:path');

// Only the input surface gets a binary region. Keep the pet's alpha intact.
module.exports = function createTouchLayer(parent, BrowserWindow) {
  const layer = new BrowserWindow({
    parent, ...parent.getBounds(), show: false, focusable: false,
    transparent: true, frame: false, thickFrame: false, resizable: false,
    hasShadow: false, skipTaskbar: true,
    webPreferences: { preload: path.join(__dirname, 'touch-preload.js') },
  });
  let ready = false;
  let shaped = false;
  function sync() {
    if (!layer.isDestroyed() && !parent.isDestroyed()) layer.setBounds(parent.getBounds());
  }
  function show() {
    if (ready && shaped && parent.isVisible() && !layer.isVisible()) layer.showInactive();
  }
  const listeners = { move: sync, resize: sync, show, hide: () => layer.hide() };
  for (const [event, fn] of Object.entries(listeners)) parent.on(event, fn);
  layer.once('closed', () => {
    for (const [event, fn] of Object.entries(listeners)) parent.removeListener(event, fn);
  });
  layer.webContents.once('did-finish-load', () => { ready = true; show(); });
  // One alpha step keeps the surface hittable on Windows.
  layer.loadURL('data:text/html,' + encodeURIComponent(
    '<!doctype html><style>html{background:rgba(0,0,0,0.004);touch-action:none;user-select:none}</style>'));
  return {
    owns: sender => !layer.isDestroyed() && sender === layer.webContents,
    update(rects) {
      layer.setShape(rects.map(([x, y, width, height]) => ({
        x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height),
      })));
      shaped = true;
      show();
    },
    hide() { shaped = false; layer.hide(); },
    destroy() { layer.destroy(); },
  };
};
