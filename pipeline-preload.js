'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Preload isolado e estritamente somente-leitura para a tela "Esteira dos canais".
 * Expõe apenas getSnapshot(), subscribe() e close() — nunca token, URL interna ou fetch genérico.
 */
contextBridge.exposeInMainWorld('musePipeline', Object.freeze({
  getSnapshot: () => ipcRenderer.invoke('pipeline:get-snapshot'),
  subscribe: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('pipeline:update', listener);
    return () => ipcRenderer.removeListener('pipeline:update', listener);
  },
  close: () => ipcRenderer.invoke('pipeline:close')
}));
