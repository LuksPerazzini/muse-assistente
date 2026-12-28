'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Preload isolado e estritamente somente-leitura para a tela "Esteira dos canais" (Fase 0).
 * Nenhuma operação de escrita, rede ou automação é exposta.
 */
contextBridge.exposeInMainWorld('musePipeline', Object.freeze({
  getSnapshot: () => ipcRenderer.invoke('pipeline:get-snapshot'),
  close: () => ipcRenderer.invoke('pipeline:close')
}));
