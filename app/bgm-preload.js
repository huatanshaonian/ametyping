'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bgmApi', {
  onState: (fn) => ipcRenderer.on('bgm-state', (_, s) => fn(s)),
  onShown: (fn) => ipcRenderer.on('bgm-panel-shown', () => fn()),
  cmd: (action, payload) => ipcRenderer.send('bgm-cmd', { action, payload }),
  togglePetMute: () => ipcRenderer.send('bgm-toggle-pet-mute'),
  toggleAlbumFrame: () => ipcRenderer.send('bgm-toggle-album-frame'),
  close: () => ipcRenderer.send('bgm-close'),
  dragStart: () => ipcRenderer.send('bgm-drag-start'),
  dragMove: () => ipcRenderer.send('bgm-drag-move'),
  dragEnd: () => ipcRenderer.send('bgm-drag-end'),
  ncmCall: (req) => ipcRenderer.invoke('ncm-ui-call', req),
});
