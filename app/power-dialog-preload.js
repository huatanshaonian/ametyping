'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('powerDlg', {
  onData: (fn) => ipcRenderer.on('power-data', (_e, d) => fn(d)),
  execute: (action) => ipcRenderer.invoke('power-execute', action),
  close: () => ipcRenderer.send('power-close'),
  dragStart: () => ipcRenderer.send('power-drag-start'),
  dragMove: () => ipcRenderer.send('power-drag-move'),
  dragEnd: () => ipcRenderer.send('power-drag-end'),
});
