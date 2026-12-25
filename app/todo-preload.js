'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('todoApi', {
  call: (op, data) => ipcRenderer.invoke('pet-todos-call', { op, data }),
  onShown: (fn) => ipcRenderer.on('todo-panel-shown', () => fn()),
  openWeb: (hash) => ipcRenderer.send('todo-open-web', hash || '#todo'),
  notifyDone: (text) => ipcRenderer.send('todo-notify-done', text),
  close: () => ipcRenderer.send('todo-close'),
  dragStart: () => ipcRenderer.send('todo-drag-start'),
  dragMove: () => ipcRenderer.send('todo-drag-move'),
  dragEnd: () => ipcRenderer.send('todo-drag-end'),
});
