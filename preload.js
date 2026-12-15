const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('museFloating', {
  getInitial: () => ipcRenderer.invoke('muse:get-initial'),
  setState: (state, message) => ipcRenderer.invoke('muse:set-state', { state, message }),
  togglePin: () => ipcRenderer.invoke('muse:toggle-pin'),
  togglePomodoro: () => ipcRenderer.invoke('muse:toggle-pomodoro'),
  toggleDrawer: (tab) => ipcRenderer.invoke('muse:toggle-drawer', tab),
  hide: () => ipcRenderer.invoke('muse:hide'),
  dropFiles: (filePaths) => ipcRenderer.invoke('muse:drop-files', filePaths),
  dropText: (text) => ipcRenderer.invoke('muse:drop-text', text),
  getFilePath: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return file && file.path ? file.path : '';
    }
  },
  startDrag: () => ipcRenderer.send('muse:drag-start'),
  endDrag: () => ipcRenderer.send('muse:drag-end'),
  hoverEnter: () => ipcRenderer.send('muse:hover-enter'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('muse:set-ignore-mouse', Boolean(ignore)),
  onState: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:state', handler);
    return () => ipcRenderer.removeListener('muse:state', handler);
  },
  onPrefs: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:prefs', handler);
    return () => ipcRenderer.removeListener('muse:prefs', handler);
  },
  onDrag: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:drag', handler);
    return () => ipcRenderer.removeListener('muse:drag', handler);
  },
  onContext: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:context', handler);
    return () => ipcRenderer.removeListener('muse:context', handler);
  },
  onPomodoro: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:pomodoro', handler);
    return () => ipcRenderer.removeListener('muse:pomodoro', handler);
  },
  onFx: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:fx', handler);
    return () => ipcRenderer.removeListener('muse:fx', handler);
  },
  onVisibility: (callback) => {
    const handler = (_, visible) => callback(Boolean(visible));
    ipcRenderer.on('muse:visibility', handler);
    return () => ipcRenderer.removeListener('muse:visibility', handler);
  },
  onBadge: (callback) => {
    const handler = (_, badge) => callback(badge);
    ipcRenderer.on('muse:badge', handler);
    return () => ipcRenderer.removeListener('muse:badge', handler);
  },
  onSpeak: (callback) => {
    const handler = (_, payload) => callback(payload);
    ipcRenderer.on('muse:speak', handler);
    return () => ipcRenderer.removeListener('muse:speak', handler);
  },
  onSpeakStop: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('muse:speak-stop', handler);
    return () => ipcRenderer.removeListener('muse:speak-stop', handler);
  }
});
