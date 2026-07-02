'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('asr', {
  listEngines: () => ipcRenderer.invoke('engines:list'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  selectEngine: (id) => ipcRenderer.invoke('engine:select', { id }),
  start: () => ipcRenderer.invoke('audio:start'),
  sendChunk: (float32) => ipcRenderer.send('audio:chunk', float32),
  interim: () => ipcRenderer.invoke('audio:interim'),
  stop: () => ipcRenderer.invoke('audio:stop'),
  onPartial: (cb) => ipcRenderer.on('result:partial', (_e, d) => cb(d)),
  onLog: (cb) => ipcRenderer.on('engine:log', (_e, m) => cb(m)),
  onReady: (cb) => ipcRenderer.on('ready', (_e, d) => cb(d)),
});
