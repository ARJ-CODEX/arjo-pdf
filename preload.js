'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('arjoPdf', {
  info: () => ipcRenderer.invoke('app:info'),
  pickFiles: () => ipcRenderer.invoke('pdf:pick'),
  inspect: (filePath) => ipcRenderer.invoke('pdf:inspect', { path: filePath }),
  run: (op, paths, options) => ipcRenderer.invoke('pdf:run', { op, paths, options }),
  extract: (filePath) => ipcRenderer.invoke('pdf:extract', { path: filePath }),
  saveText: (name, text, sourcePath) => ipcRenderer.invoke('pdf:save-text', { name, text, sourcePath }),
  textToPdf: (text, title, size) => ipcRenderer.invoke('pdf:text-to-pdf', { text, title, size }),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (settings) => ipcRenderer.invoke('settings:set', { settings }),
  pickFolder: () => ipcRenderer.invoke('settings:pick-folder'),
  getHistory: () => ipcRenderer.invoke('history:get'),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  openFile: (filePath) => ipcRenderer.invoke('file:open', { path: filePath }),
  revealFile: (filePath) => ipcRenderer.invoke('file:reveal', { path: filePath }),
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
});
