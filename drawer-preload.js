const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('museDrawer', {
  close: () => ipcRenderer.invoke('drawer:close'),
  getAll: () => ipcRenderer.invoke('drawer:get-all'),

  // Clipboard
  copyClip: (text) => ipcRenderer.invoke('drawer:copy-clip', text),
  pinClip: (id) => ipcRenderer.invoke('drawer:pin-clip', id),
  delClip: (id) => ipcRenderer.invoke('drawer:del-clip', id),
  clearClip: () => ipcRenderer.invoke('drawer:clear-clip'),

  // Documentos
  pickFiles: () => ipcRenderer.invoke('drawer:pick-files'),
  pickFolder: () => ipcRenderer.invoke('drawer:pick-folder'),
  addDocPaths: (paths) => ipcRenderer.invoke('drawer:add-doc-paths', paths),
  openDoc: (filePath) => ipcRenderer.invoke('drawer:open-doc', filePath),
  revealDoc: (filePath) => ipcRenderer.invoke('drawer:reveal-doc', filePath),
  copyDocPath: (filePath) => ipcRenderer.invoke('drawer:copy-doc-path', filePath),
  pinDoc: (id) => ipcRenderer.invoke('drawer:pin-doc', id),
  uploadDocCloud: (id) => ipcRenderer.invoke('drawer:upload-doc-cloud', id),
  delDoc: (id) => ipcRenderer.invoke('drawer:del-doc', id),
  getFilePath: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return file && file.path ? file.path : '';
    }
  },

  // Cofre de senhas
  vaultSetup: (pin) => ipcRenderer.invoke('drawer:vault-setup', pin),
  vaultUnlock: (pin) => ipcRenderer.invoke('drawer:vault-unlock', pin),
  vaultLock: () => ipcRenderer.invoke('drawer:vault-lock'),
  vaultChangePin: (oldPin, newPin) => ipcRenderer.invoke('drawer:vault-change-pin', { oldPin, newPin }),
  vaultRecover: (recoveryCode, newPin) => ipcRenderer.invoke('drawer:vault-recover', { recoveryCode, newPin }),
  vaultSave: (entry) => ipcRenderer.invoke('drawer:vault-save', entry),
  vaultDelete: (id) => ipcRenderer.invoke('drawer:vault-delete', id),
  vaultCopyUser: (user) => ipcRenderer.invoke('drawer:vault-copy-user', user),
  vaultCopySecret: (id) => ipcRenderer.invoke('drawer:vault-copy-secret', id),
  vaultRevealSecret: (id) => ipcRenderer.invoke('drawer:vault-reveal-secret', id),

  // Tarefas (To-Do) & Lembretes
  addTask: (payload) => ipcRenderer.invoke('drawer:add-task', payload),
  toggleTask: (id) => ipcRenderer.invoke('drawer:toggle-task', id),
  delTask: (id) => ipcRenderer.invoke('drawer:del-task', id),
  clearDoneTasks: () => ipcRenderer.invoke('drawer:clear-done-tasks'),
  delegateTask: (payload) => ipcRenderer.invoke('drawer:delegate-task', payload),
  respondDelegated: (id, status) => ipcRenderer.invoke('drawer:respond-delegated', { id, status }),
  addReminder: (payload) => ipcRenderer.invoke('drawer:add-reminder', payload),
  delReminder: (id) => ipcRenderer.invoke('drawer:del-reminder', id),
  clearFiredReminders: () => ipcRenderer.invoke('drawer:clear-fired-reminders'),

  // E-mail (Rascunhos, Contatos e Outlook / Microsoft 365)
  addContact: (payload) => ipcRenderer.invoke('drawer:add-contact', payload),
  delContact: (id) => ipcRenderer.invoke('drawer:del-contact', id),
  addEmailDraft: (payload) => ipcRenderer.invoke('drawer:add-draft', payload),
  updateEmailDraft: (id, patch) => ipcRenderer.invoke('drawer:update-draft', { id, patch }),
  delEmailDraft: (id) => ipcRenderer.invoke('drawer:del-draft', id),
  sendViaOutlook: (id, mode) => ipcRenderer.invoke('drawer:send-outlook', { id, mode }),
  openOutlookWeb: (id) => ipcRenderer.invoke('drawer:open-outlook-web', id),

  // Sync Nuvem (Supabase + WhatsApp Muse + E2EE QR Code)
  cloudSignIn: (creds) => ipcRenderer.invoke('drawer:cloud-signin', creds),
  cloudSignUp: (creds) => ipcRenderer.invoke('drawer:cloud-signup', creds),
  cloudGetPairing: (forceRotate) => ipcRenderer.invoke('drawer:cloud-pairing', Boolean(forceRotate)),
  cloudCopyCredential: () => ipcRenderer.invoke('drawer:cloud-copy-credential'),
  cloudSetPaired: (paired) => ipcRenderer.invoke('drawer:cloud-set-paired', Boolean(paired)),
  cloudSignOut: () => ipcRenderer.invoke('drawer:cloud-signout'),
  cloudSyncNow: () => ipcRenderer.invoke('drawer:cloud-sync-now'),

  // Assistente IA (Gemini Flash - Texto + Áudio) & Perfil
  aiStatus: () => ipcRenderer.invoke('drawer:ai-status'),
  aiSetKey: (key) => ipcRenderer.invoke('drawer:ai-set-key', key),
  setProfile: (profile) => ipcRenderer.invoke('drawer:set-profile', profile),
  aiAsk: (payload) => ipcRenderer.invoke('drawer:ai-ask', payload),
  aiCancel: () => ipcRenderer.invoke('drawer:ai-cancel'),
  aiConfirmTasks: (actions) => ipcRenderer.invoke('drawer:ai-confirm-tasks', actions),
  openExternal: (url) => ipcRenderer.invoke('drawer:open-external', url),

  // Hub de Comandos (Fase 1) e Conectores OAuth (Fase 2)
  hubOverview: () => ipcRenderer.invoke('drawer:hub-overview'),
  hubDecideApproval: (approvalId, decision) => ipcRenderer.invoke('drawer:hub-decide-approval', approvalId, decision),
  connectorsList: () => ipcRenderer.invoke('drawer:connectors-list'),
  connectorsReadSummary: (force) => ipcRenderer.invoke('drawer:connectors-read-summary', Boolean(force)),
  connectorsFrameworkState: () => ipcRenderer.invoke('drawer:connectors-framework-state'),
  connectorsPause: (provider, paused) => ipcRenderer.invoke('drawer:connectors-pause', provider, paused),
  connectorsConnect: (provider) => ipcRenderer.invoke('drawer:connectors-connect', provider),
  connectorsRevoke: (provider) => ipcRenderer.invoke('drawer:connectors-revoke', provider),

  // Memória do Ecossistema e Briefing Unificado (Fase 4)
  memoryList: () => ipcRenderer.invoke('drawer:memory-list'),
  memorySave: (payload) => ipcRenderer.invoke('drawer:memory-save', payload),
  memoryDelete: (id) => ipcRenderer.invoke('drawer:memory-delete', id),
  hubBriefing: () => ipcRenderer.invoke('drawer:hub-briefing'),

  // Voz do Muse (Gemini TTS + fallback Windows)
  voiceStatus: () => ipcRenderer.invoke('drawer:voice-status'),
  voiceToggle: (forced) => ipcRenderer.invoke('drawer:voice-toggle', forced),
  voiceSpeak: (text, reason) => ipcRenderer.invoke('drawer:voice-speak', text, reason),
  voiceStop: () => ipcRenderer.invoke('drawer:voice-stop'),
  voiceCommand: (payload) => ipcRenderer.invoke('drawer:voice-command', payload),

  // Eventos
  onRefresh: (cb) => ipcRenderer.on('drawer:refresh', (_, data) => cb(data)),
  onSwitchTab: (cb) => ipcRenderer.on('drawer:switch-tab', (_, tab) => cb(tab)),
  onClipboardUpdated: (cb) => ipcRenderer.on('drawer:clipboard-updated', (_, list) => cb(list)),
  onDocsUpdated: (cb) => ipcRenderer.on('drawer:docs-updated', (_, list) => cb(list)),
  onTasksUpdated: (cb) => ipcRenderer.on('drawer:tasks-updated', (_, list) => cb(list)),
  onDelegatedUpdated: (cb) => ipcRenderer.on('drawer:delegated-updated', (_, data) => cb(data)),
  onRemindersUpdated: (cb) => ipcRenderer.on('drawer:reminders-updated', (_, list) => cb(list)),
  onContactsUpdated: (cb) => ipcRenderer.on('drawer:contacts-updated', (_, list) => cb(list)),
  onDraftsUpdated: (cb) => ipcRenderer.on('drawer:drafts-updated', (_, list) => cb(list)),
  onRunBriefing: (cb) => ipcRenderer.on('drawer:run-briefing', () => cb())
});
