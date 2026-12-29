'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Preload isolado e estritamente somente-leitura para a janela "Casa dos Canais" (Fatia Casa-1).
 * Compartilha o mesmo LivePipelineReadAdapter do processo main via IPC — nunca expõe token, URL ou fetch.
 */
contextBridge.exposeInMainWorld('museCasa', Object.freeze({
  getSnapshot: () => ipcRenderer.invoke('casa:get-snapshot'),
  subscribe: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('casa:update', listener);
    return () => ipcRenderer.removeListener('casa:update', listener);
  },
  close: () => ipcRenderer.invoke('casa:close')
}));
