'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pet', {
  onKey: (fn) => ipcRenderer.on('key', (_e, k) => fn(k)),
  onConfig: (fn) => ipcRenderer.on('config', (_e, c) => fn(c)),
  dragBy: (dx, dy) => ipcRenderer.send('drag-by', dx, dy),
  setScale: (s, commit) => ipcRenderer.send('set-scale', s, commit),
  onMouse: (fn) => ipcRenderer.on('mouse', (_e, m) => fn(m)),
  setHit: (v) => ipcRenderer.send('hit', v),
  setShape: (rects) => ipcRenderer.send('shape', rects),
  // x, y: where the finger is in the window, for a gesture made by touch (none: the mouse, read by the main process)
  gesture: (kind, x, y) => ipcRenderer.send('gesture', kind, x, y),
  gestureAt: (x, y) => ipcRenderer.send('gesture-at', x, y),
  endGesture: () => ipcRenderer.send('gesture', 'end'),
  openDashboard: () => ipcRenderer.send('open-dashboard'),
  openContextMenu: () => ipcRenderer.send('pet-context-menu'),
  onClaude: (fn) => ipcRenderer.on('claude', (_e, t) => fn(t)),
  onPanel: (fn) => ipcRenderer.on('panel', (_e, s) => fn(s)),
  panelExpand: (sessionId) => ipcRenderer.send('panel-expand', sessionId),
  onWinMove: (fn) => ipcRenderer.on('winmove', (_e, dx, dy) => fn(dx, dy)),
  // New pet-pack & interactive bar endpoints
  getPackInfo: (packId) => ipcRenderer.invoke('pet-pack-info', packId),
  setDrunk: (v) => ipcRenderer.send('pet-drunk', v),
  setMuted: (v) => ipcRenderer.send('pet-mute', v),
  setAlwaysOnTop: (v) => ipcRenderer.send('pet-always-on-top', v),
  toggleStageMode: () => ipcRenderer.send('pet-toggle-stage'),
  setStagePreset: (aspect, barMode) => ipcRenderer.send('pet-set-stage', aspect, barMode),
  setPersonaMode: (mode) => ipcRenderer.send('pet-persona', mode),
  toggleBgmPanel: () => ipcRenderer.send('bgm-toggle-panel'),
  toggleTodoPanel: () => ipcRenderer.send('todo-toggle-panel'),
  requestPowerAction: () => ipcRenderer.invoke('pet-power-action'),
  reportBgmState: (st) => ipcRenderer.send('bgm-state-report', st),
  onBgmCmd: (fn) => ipcRenderer.on('bgm-cmd', (_e, msg) => fn(msg)),
  onIdleSec: (fn) => ipcRenderer.on('idle-sec', (_e, sec, act) => fn(sec, act)),
  onPetAction: (fn) => ipcRenderer.on('pet-action', (_e, a) => fn(a)),
  // Femme voice facade <-> NAS Clippy bridge & local TTS control
  sendVoiceToClippy: (payload) => ipcRenderer.invoke('pet-voice-send', payload),
  ncmAction: (action) => ipcRenderer.invoke('pet-ncm-action', action),
  unloadLocalTts: () => ipcRenderer.invoke('pet-tts-unload'),
  openWebHash: (hash) => ipcRenderer.send('open-web-hash', hash),
  onVoiceToggle: (fn) => ipcRenderer.on('pet-voice-toggle', () => fn()),
  onReminder: (fn) => ipcRenderer.on('pet-reminder', (_e, r) => fn(r)),
  onMediaArt: (fn) => ipcRenderer.on('pet-media-art', (_e, m) => fn(m)),
});

ipcRenderer.on('touch-input', (_event, type, data) => {
  const EventClass = type === 'dblclick' ? MouseEvent : PointerEvent;
  document.getElementById('c')?.dispatchEvent(new EventClass(type, data));
});
