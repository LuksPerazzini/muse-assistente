const { safeStorage } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_CLIPBOARD_ITEMS = 50;

class MuseStorage {
  constructor(userDataDir) {
    this.dir = path.join(userDataDir, 'assistant-data');
    fs.mkdirSync(this.dir, { recursive: true });
    this.clipPath = path.join(this.dir, 'clipboard.json');
    this.docsPath = path.join(this.dir, 'docs.json');
    this.tasksPath = path.join(this.dir, 'tasks.json');
    this.remindersPath = path.join(this.dir, 'reminders.json');
    this.contactsPath = path.join(this.dir, 'contacts.json');
    this.draftsPath = path.join(this.dir, 'email-drafts.json');
    this.vaultPath = path.join(this.dir, 'vault.enc');
    this.vaultMetaPath = path.join(this.dir, 'vault-meta.json');
    this.geminiKeyPath = path.join(this.dir, 'gemini-key.enc');
    this.profilePath = path.join(this.dir, 'profile.json');
    this.supabaseConfigPath = path.join(this.dir, 'supabase-config.json');
    this.tombstonesPath = path.join(this.dir, 'tombstones.json');
    this.errorLogPath = path.join(this.dir, 'muse-errors.log');

    this.corruptedFiles = new Set();
    this.storageWarnings = [];
    this.lastStorageError = '';
    this.vaultCorrupted = false;
    this.dpapiProtectedPaths = new Set([
      this.clipPath,
      this.draftsPath,
      this.contactsPath,
      this.tasksPath,
      this.remindersPath,
      this.profilePath
    ]);

    this.tombstones = this._readJson(this.tombstonesPath, { tasks: {}, contacts: {}, emailDrafts: {}, reminders: {} });
    this._pruneTombstones();
    this.clipboardItems = this._readJson(this.clipPath, []);
    this.docs = this._readJson(this.docsPath, []);
    this.tasks = this._readJson(this.tasksPath, []);
    this.reminders = this._readJson(this.remindersPath, []);
    this.contacts = this._readJson(this.contactsPath, []);
    this.emailDrafts = this._readJson(this.draftsPath, []);
    this.profile = this._readJson(this.profilePath, { name: '' });
    this.supabaseConfig = this._readJson(this.supabaseConfigPath, { url: '', publishableKey: '' });
    this.vaultUnlocked = false;
    this.vaultEntries = [];
    this._vaultKey = null;
    this.vaultLockTimer = null;
  }

  _logError(context, err) {
    try {
      const code = err && err.code ? String(err.code) : 'ERR';
      const msg = err && err.message ? String(err.message).replace(/[\r\n]+/g, ' ').slice(0, 160) : String(err || 'unknown').slice(0, 160);
      const line = `[${new Date().toISOString()}] [${context}] ${code}: ${msg}\n`;
      if (fs.existsSync(this.errorLogPath)) {
        const st = fs.statSync(this.errorLogPath);
        if (st.size > 200 * 1024) {
          fs.writeFileSync(this.errorLogPath, line, 'utf8');
          return;
        }
      }
      fs.appendFileSync(this.errorLogPath, line, 'utf8');
    } catch {}
  }

  _quarantineFile(filePath, reason = 'corrupt') {
    try {
      if (!fs.existsSync(filePath)) return '';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const qPath = `${filePath}.${reason}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
      fs.copyFileSync(filePath, qPath);
      return qPath;
    } catch (err) {
      this._logError('quarantine', err);
      return '';
    }
  }

  _writeFileAtomic(filePath, data, { backup = true } = {}) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (backup && fs.existsSync(filePath)) {
      try {
        const st = fs.statSync(filePath);
        if (st.size > 0) {
          fs.copyFileSync(filePath, `${filePath}.bak`);
        }
      } catch (err) {
        this._logError('backup', err);
      }
    }
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    let fd = null;
    try {
      fd = fs.openSync(tmpPath, 'w', 0o600);
      if (Buffer.isBuffer(data)) {
        fs.writeFileSync(fd, data);
      } else {
        fs.writeFileSync(fd, String(data), 'utf8');
      }
      try { fs.fsyncSync(fd); } catch {}
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpPath, filePath);
      return true;
    } catch (err) {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      this.lastStorageError = `Falha ao salvar ${path.basename(filePath)}.`;
      this._logError(`write:${path.basename(filePath)}`, err);
      return false;
    }
  }

  _tryParseJsonFile(filePath, fallback) {
    const rawBuf = fs.readFileSync(filePath);
    let raw;
    if (rawBuf.subarray(0, 7).toString('utf8') === 'DPAPI1:') {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('DPAPI indisponível para decifrar dados locais.');
      }
      raw = safeStorage.decryptString(rawBuf.subarray(7));
    } else {
      raw = rawBuf.toString('utf8');
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(fallback)) {
      if (!Array.isArray(parsed)) throw new Error('Expected JSON array');
      return parsed;
    }
    if (fallback && typeof fallback === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
      throw new Error('Expected JSON object');
    }
    return parsed;
  }

  _readJson(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      return this._tryParseJsonFile(filePath, fallback);
    } catch (err) {
      const qPath = this._quarantineFile(filePath, 'corrupt');
      this._logError(`read:${path.basename(filePath)}`, err);
      const bakPath = `${filePath}.bak`;
      if (fs.existsSync(bakPath)) {
        try {
          const recovered = this._tryParseJsonFile(bakPath, fallback);
          this.storageWarnings.push(`Arquivo ${path.basename(filePath)} corrompido; restaurado do backup local (.bak).`);
          return recovered;
        } catch (bakErr) {
          this._logError(`read-bak:${path.basename(filePath)}`, bakErr);
        }
      }
      this.corruptedFiles.add(filePath);
      this.storageWarnings.push(
        `Arquivo ${path.basename(filePath)} está corrompido e foi preservado${qPath ? ` (${path.basename(qPath)})` : ''}. Novos salvamentos nesse arquivo foram bloqueados para evitar perda de dados.`
      );
      return fallback;
    }
  }

  _writeJson(filePath, data) {
    if (this.corruptedFiles.has(filePath)) {
      this.lastStorageError = `Salvamento bloqueado em ${path.basename(filePath)} porque o arquivo original estava corrompido e foi preservado.`;
      this._logError(`write-blocked:${path.basename(filePath)}`, new Error('corrupted_file_protected'));
      return false;
    }
    const jsonStr = JSON.stringify(data, null, 2);
    if (this.dpapiProtectedPaths && this.dpapiProtectedPaths.has(filePath) && safeStorage.isEncryptionAvailable()) {
      try {
        // Backup reversível antes da primeira migração de JSON plano para DPAPI1
        if (fs.existsSync(filePath)) {
          const existingHeader = fs.readFileSync(filePath).subarray(0, 7).toString('utf8');
          const preMigBak = `${filePath}.pre-dpapi.bak`;
          if (existingHeader !== 'DPAPI1:' && !fs.existsSync(preMigBak)) {
            try { fs.copyFileSync(filePath, preMigBak); } catch {}
          }
        }
        const encBuf = Buffer.concat([Buffer.from('DPAPI1:'), safeStorage.encryptString(jsonStr)]);
        return this._writeFileAtomic(filePath, encBuf, { backup: true });
      } catch (err) {
        this._logError(`dpapi-write:${path.basename(filePath)}`, err);
      }
    }
    return this._writeFileAtomic(filePath, jsonStr, { backup: true });
  }

  _recordTombstone(collection, id) {
    if (!id || typeof id !== 'string') return;
    if (!this.tombstones || typeof this.tombstones !== 'object') {
      this.tombstones = { tasks: {}, contacts: {}, emailDrafts: {}, reminders: {} };
    }
    if (!this.tombstones[collection]) this.tombstones[collection] = {};
    this.tombstones[collection][id] = Date.now();
    this._writeJson(this.tombstonesPath, this.tombstones);
  }

  _pruneTombstones() {
    if (!this.tombstones || typeof this.tombstones !== 'object') {
      this.tombstones = { tasks: {}, contacts: {}, emailDrafts: {}, reminders: {} };
      return;
    }
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const key of ['tasks', 'contacts', 'emailDrafts', 'reminders']) {
      if (!this.tombstones[key] || typeof this.tombstones[key] !== 'object') {
        this.tombstones[key] = {};
        continue;
      }
      for (const [id, ts] of Object.entries(this.tombstones[key])) {
        if (!Number.isFinite(Number(ts)) || Number(ts) < cutoff) {
          delete this.tombstones[key][id];
        }
      }
    }
  }

  _mergeRemoteCollection(localList, remoteList, collectionKey, normalizeFn) {
    const localMap = new Map();
    for (const item of localList) {
      if (item && item.id) localMap.set(item.id, item);
    }
    const tombstones = (this.tombstones && this.tombstones[collectionKey]) || {};
    const mergedMap = new Map(localMap);

    for (const raw of remoteList) {
      if (!raw || typeof raw !== 'object') continue;
      const id = typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : '';
      const existing = id ? localMap.get(id) : null;

      // Nunca sobrescreve um dado local válido com placeholder de erro de decifragem
      if (raw._decryptFailed) {
        if (existing) continue;
        continue;
      }

      const normalized = normalizeFn(raw);
      if (!normalized) continue;

      const deletedAt = tombstones[normalized.id] || 0;
      const remoteUpdated = Number(normalized.updatedAt || normalized.createdAt || 0);
      if (deletedAt && deletedAt >= remoteUpdated) {
        continue;
      }

      if (existing) {
        const localUpdated = Number(existing.updatedAt || existing.createdAt || 0);
        if (localUpdated > remoteUpdated) {
          // Edição local offline é mais recente — preserva local
          mergedMap.set(existing.id, existing);
        } else {
          mergedMap.set(normalized.id, normalized);
        }
      } else {
        mergedMap.set(normalized.id, normalized);
      }
    }

    return Array.from(mergedMap.values());
  }

  getStorageHealth() {
    return {
      ok: this.corruptedFiles.size === 0 && !this.vaultCorrupted,
      corruptedFiles: Array.from(this.corruptedFiles).map((p) => path.basename(p)),
      vaultCorrupted: this.vaultCorrupted,
      warnings: [...this.storageWarnings],
      lastError: this.lastStorageError
    };
  }

  // ==================== HISTÓRICO CTRL+C ====================

  getClipboard() {
    return this.clipboardItems;
  }

  addClipboardText(rawText) {
    if (typeof rawText !== 'string') return false;
    const text = rawText.trim();
    if (!text) return false;
    const clipped = text.slice(0, 8000);

    const existingIdx = this.clipboardItems.findIndex((item) => item.text === clipped);
    if (existingIdx !== -1) {
      const existing = this.clipboardItems[existingIdx];
      existing.updatedAt = Date.now();
      this.clipboardItems.splice(existingIdx, 1);
      this.clipboardItems.unshift(existing);
    } else {
      this.clipboardItems.unshift({
        id: crypto.randomUUID(),
        text: clipped,
        pinned: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
    }

    // Mantém todos os fixados + até MAX_CLIPBOARD_ITEMS não fixados
    const pinned = this.clipboardItems.filter((i) => i.pinned);
    const regular = this.clipboardItems.filter((i) => !i.pinned).slice(0, MAX_CLIPBOARD_ITEMS);
    this.clipboardItems = [...pinned, ...regular].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

    this._writeJson(this.clipPath, this.clipboardItems);
    return true;
  }

  togglePinClipboard(id) {
    const item = this.clipboardItems.find((i) => i.id === id);
    if (!item) return this.clipboardItems;
    item.pinned = !item.pinned;
    this.clipboardItems.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    this._writeJson(this.clipPath, this.clipboardItems);
    return this.clipboardItems;
  }

  deleteClipboard(id) {
    this.clipboardItems = this.clipboardItems.filter((i) => i.id !== id);
    this._writeJson(this.clipPath, this.clipboardItems);
    return this.clipboardItems;
  }

  clearUnpinnedClipboard() {
    this.clipboardItems = this.clipboardItems.filter((i) => i.pinned);
    this._writeJson(this.clipPath, this.clipboardItems);
    return this.clipboardItems;
  }

  // ==================== HUB DE DOCUMENTOS ====================

  getDocs() {
    return this.docs;
  }

  addDoc(filePath, tag = '') {
    if (!filePath || typeof filePath !== 'string') return this.docs;
    const trimmed = filePath.trim();
    if (!trimmed || trimmed.includes('\0') || /^(\\\\|\/\/)/.test(trimmed)) return this.docs;
    const normalized = path.resolve(trimmed);
    if (!fs.existsSync(normalized)) return this.docs;

    let isDir = false;
    try {
      isDir = fs.statSync(normalized).isDirectory();
    } catch {}

    const name = path.basename(normalized) || normalized;
    const existing = this.docs.find((d) => d.path.toLowerCase() === normalized.toLowerCase());
    if (existing) {
      existing.updatedAt = Date.now();
      if (tag && !existing.tag) existing.tag = tag;
    } else {
      this.docs.unshift({
        id: crypto.randomUUID(),
        name,
        path: normalized,
        isDir,
        tag: (tag || (isDir ? 'Pasta' : path.extname(name).replace('.', '').toUpperCase() || 'Arquivo')).slice(0, 24),
        pinned: false,
        addedAt: Date.now(),
        updatedAt: Date.now()
      });
    }

    this._sortDocs();
    this._writeJson(this.docsPath, this.docs);
    return this.docs;
  }

  togglePinDoc(id) {
    const doc = this.docs.find((d) => d.id === id);
    if (!doc) return this.docs;
    doc.pinned = !doc.pinned;
    this._sortDocs();
    this._writeJson(this.docsPath, this.docs);
    return this.docs;
  }

  setDocCloudInfo(id, cloudFileId) {
    const doc = this.docs.find((d) => d.id === id);
    if (!doc) return this.docs;
    doc.cloudFileId = cloudFileId || '';
    doc.cloudUploadedAt = cloudFileId ? Date.now() : 0;
    this._writeJson(this.docsPath, this.docs);
    return this.docs;
  }

  getDocById(id) {
    return this.docs.find((d) => d.id === id) || null;
  }

  deleteDoc(id) {
    this.docs = this.docs.filter((d) => d.id !== id);
    this._writeJson(this.docsPath, this.docs);
    return this.docs;
  }

  _sortDocs() {
    this.docs.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  // ==================== TO-DO LIST INTELIGENTE ====================

  _normalizePriority(p) {
    const val = String(p || '').toLowerCase().trim();
    if (val === 'high' || val === 'alta' || val === 'urgente') return 'high';
    if (val === 'low' || val === 'baixa') return 'low';
    return 'medium';
  }

  _sortTasks() {
    const rank = { high: 0, medium: 1, low: 2 };
    this.tasks.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      const ra = rank[a.priority] ?? 1;
      const rb = rank[b.priority] ?? 1;
      if (ra !== rb) return ra - rb;
      return b.updatedAt - a.updatedAt;
    });
  }

  getTasks() {
    return this.tasks;
  }

  replaceTasksFromRemote(remoteTasks) {
    if (!Array.isArray(remoteTasks)) return this.tasks;
    this.tasks = this._mergeRemoteCollection(this.tasks, remoteTasks, 'tasks', (t) => {
      if (typeof t.title !== 'string' || !t.title.trim()) return null;
      return {
        id: typeof t.id === 'string' && t.id ? t.id.slice(0, 80) : crypto.randomUUID(),
        title: String(t.title).trim().slice(0, 200),
        priority: this._normalizePriority(t.priority),
        due: typeof t.due === 'string' ? t.due.trim().slice(0, 64) : '',
        done: Boolean(t.done),
        createdAt: Number.isFinite(Number(t.createdAt)) ? Number(t.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(t.updatedAt)) ? Number(t.updatedAt) : Date.now()
      };
    });
    this._sortTasks();
    this._writeJson(this.tasksPath, this.tasks);
    return this.tasks;
  }

  addTask({ title, priority = 'medium', due = '', commandId = '' }) {
    const cleanCommandId = String(commandId || '').trim().slice(0, 80);
    const maxLen = cleanCommandId ? 650 : 140;
    const cleanTitle = String(title || '').trim().slice(0, maxLen);
    if (!cleanTitle) return this.tasks;
    const cleanPriority = this._normalizePriority(priority);
    const cleanDue = String(due || '').trim().slice(0, 32);

    // Deduplicação idempotente por commandId (mesmo se a tarefa já foi concluída)
    if (cleanCommandId) {
      const existingByCmd = this.tasks.find((t) => t.commandId && t.commandId === cleanCommandId);
      if (existingByCmd) {
        return this.tasks;
      }
    }

    const existing = this.tasks.find(
      (t) => !t.done && t.title.toLowerCase() === cleanTitle.toLowerCase()
    );
    if (existing) {
      existing.priority = cleanPriority;
      if (cleanDue) existing.due = cleanDue;
      if (cleanCommandId && !existing.commandId) existing.commandId = cleanCommandId;
      existing.updatedAt = Date.now();
    } else {
      const rec = {
        id: crypto.randomUUID(),
        title: cleanTitle,
        priority: cleanPriority,
        due: cleanDue,
        done: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      if (cleanCommandId) rec.commandId = cleanCommandId;
      this.tasks.unshift(rec);
    }

    this._sortTasks();
    this._writeJson(this.tasksPath, this.tasks);
    return this.tasks;
  }

  toggleTask(id) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return { tasks: this.tasks, completedNow: false };
    task.done = !task.done;
    task.updatedAt = Date.now();
    this._sortTasks();
    this._writeJson(this.tasksPath, this.tasks);
    return { tasks: this.tasks, completedNow: task.done };
  }

  deleteTask(id) {
    this._recordTombstone('tasks', id);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this._writeJson(this.tasksPath, this.tasks);
    return this.tasks;
  }

  clearDoneTasks() {
    for (const t of this.tasks) {
      if (t.done && t.id) this._recordTombstone('tasks', t.id);
    }
    this.tasks = this.tasks.filter((t) => !t.done);
    this._writeJson(this.tasksPath, this.tasks);
    return this.tasks;
  }

  _findTaskByMatch(match) {
    const q = String(match || '').trim().toLowerCase();
    if (!q) return null;
    return (
      this.tasks.find((t) => t.id === match) ||
      this.tasks.find((t) => t.title.toLowerCase() === q) ||
      this.tasks.find((t) => t.title.toLowerCase().includes(q)) ||
      this.tasks.find((t) => q.includes(t.title.toLowerCase()))
    );
  }

  applyTaskActions(actions) {
    if (!Array.isArray(actions) || actions.length === 0) {
      return { tasks: this.tasks, changedCount: 0, completedAny: false };
    }
    let changedCount = 0;
    let completedAny = false;

    for (const act of actions) {
      if (!act || typeof act !== 'object') continue;
      const op = String(act.op || '').toLowerCase();

      if (op === 'add' && act.title) {
        this.addTask({ title: act.title, priority: act.priority, due: act.due });
        changedCount++;
      } else if (op === 'complete' && act.match) {
        const t = this._findTaskByMatch(act.match);
        if (t && !t.done) {
          t.done = true;
          t.updatedAt = Date.now();
          changedCount++;
          completedAny = true;
        }
      } else if (op === 'uncomplete' && act.match) {
        const t = this._findTaskByMatch(act.match);
        if (t && t.done) {
          t.done = false;
          t.updatedAt = Date.now();
          changedCount++;
        }
      } else if (op === 'delete' && act.match) {
        const t = this._findTaskByMatch(act.match);
        if (t) {
          this.tasks = this.tasks.filter((item) => item.id !== t.id);
          changedCount++;
        }
      } else if (op === 'set_priority' && act.match) {
        const t = this._findTaskByMatch(act.match);
        if (t) {
          t.priority = this._normalizePriority(act.priority);
          if (act.due !== undefined) t.due = String(act.due || '').trim().slice(0, 32);
          t.updatedAt = Date.now();
          changedCount++;
        }
      } else if (op === 'clear_done') {
        const before = this.tasks.length;
        this.tasks = this.tasks.filter((item) => !item.done);
        if (this.tasks.length !== before) changedCount++;
      }
    }

    if (changedCount > 0) {
      this._sortTasks();
      this._writeJson(this.tasksPath, this.tasks);
    }

    return { tasks: this.tasks, changedCount, completedAny };
  }

  // ==================== CONTATOS & RASCUNHOS DE E-MAIL ====================

  getContacts() {
    return this.contacts;
  }

  replaceContactsFromRemote(remoteContacts) {
    if (!Array.isArray(remoteContacts)) return this.contacts;
    this.contacts = this._mergeRemoteCollection(this.contacts, remoteContacts, 'contacts', (c) => {
      if (typeof c.email !== 'string' || !c.email.trim()) return null;
      return {
        id: typeof c.id === 'string' && c.id ? c.id.slice(0, 80) : crypto.randomUUID(),
        name: String(c.name || c.email).trim().slice(0, 120),
        email: String(c.email).trim().slice(0, 240),
        roleNote: typeof c.roleNote === 'string' ? c.roleNote.trim().slice(0, 120) : '',
        createdAt: Number.isFinite(Number(c.createdAt)) ? Number(c.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(c.updatedAt)) ? Number(c.updatedAt) : Date.now()
      };
    });
    this.contacts.sort((a, b) => a.name.localeCompare(b.name));
    this._writeJson(this.contactsPath, this.contacts);
    return this.contacts;
  }

  addContact({ name, email, roleNote = '' }) {
    const cleanName = String(name || '').trim().slice(0, 120);
    const cleanEmail = String(email || '').trim().slice(0, 240);
    if (!cleanName || !cleanEmail) return { contacts: this.contacts, contact: null };
    let contact = this.contacts.find((c) => c.email.toLowerCase() === cleanEmail.toLowerCase());
    if (contact) {
      contact.name = cleanName;
      contact.roleNote = String(roleNote || '').trim().slice(0, 120);
      contact.updatedAt = Date.now();
    } else {
      contact = {
        id: crypto.randomUUID(),
        name: cleanName,
        email: cleanEmail,
        roleNote: String(roleNote || '').trim().slice(0, 120),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      this.contacts.push(contact);
    }
    this.contacts.sort((a, b) => a.name.localeCompare(b.name));
    this._writeJson(this.contactsPath, this.contacts);
    return { contacts: this.contacts, contact };
  }

  deleteContact(id) {
    this._recordTombstone('contacts', id);
    this.contacts = this.contacts.filter((c) => c.id !== id);
    this._writeJson(this.contactsPath, this.contacts);
    return this.contacts;
  }

  findContactEmail(nameOrEmail) {
    const q = String(nameOrEmail || '').trim();
    if (!q) return '';
    if (q.includes('@')) return q;
    const lower = q.toLowerCase();
    const match =
      this.contacts.find((c) => c.name.toLowerCase() === lower) ||
      this.contacts.find((c) => c.name.toLowerCase().includes(lower)) ||
      this.contacts.find((c) => lower.includes(c.name.toLowerCase()));
    return match ? match.email : '';
  }

  getEmailDrafts() {
    return this.emailDrafts;
  }

  replaceEmailDraftsFromRemote(remoteDrafts) {
    if (!Array.isArray(remoteDrafts)) return this.emailDrafts;
    this.emailDrafts = this._mergeRemoteCollection(this.emailDrafts, remoteDrafts, 'emailDrafts', (d) => {
      if (typeof d.subject !== 'string') return null;
      return {
        id: typeof d.id === 'string' && d.id ? d.id.slice(0, 80) : crypto.randomUUID(),
        toEmail: typeof d.toEmail === 'string' ? d.toEmail.trim().slice(0, 240) : '',
        toName: typeof d.toName === 'string' ? d.toName.trim().slice(0, 120) : '',
        subject: String(d.subject || '').trim().slice(0, 300),
        body: String(d.body || '').trim().slice(0, 20000),
        status: ['draft', 'sent', 'cancelled'].includes(d.status) ? d.status : 'draft',
        source: typeof d.source === 'string' ? d.source.slice(0, 32) : 'cloud',
        createdAt: Number.isFinite(Number(d.createdAt)) ? Number(d.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(d.updatedAt)) ? Number(d.updatedAt) : Date.now()
      };
    });
    this.emailDrafts.sort((a, b) => b.createdAt - a.createdAt);
    this._writeJson(this.draftsPath, this.emailDrafts);
    return this.emailDrafts;
  }

  addEmailDraft({ toEmail = '', toName = '', subject = '', body = '', source = 'electron' }) {
    const cleanSubject = String(subject || '').trim().slice(0, 300);
    const cleanBody = String(body || '').trim().slice(0, 20000);
    if (!cleanSubject || !cleanBody) return { drafts: this.emailDrafts, draft: null };

    const resolvedEmail = this.findContactEmail(toEmail || toName) || String(toEmail || '').trim().slice(0, 240);
    const draft = {
      id: crypto.randomUUID(),
      toEmail: resolvedEmail,
      toName: String(toName || '').trim().slice(0, 120),
      subject: cleanSubject,
      body: cleanBody,
      status: 'draft',
      source,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.emailDrafts.unshift(draft);
    this._writeJson(this.draftsPath, this.emailDrafts);
    return { drafts: this.emailDrafts, draft };
  }

  updateEmailDraft(id, patch = {}) {
    const d = this.emailDrafts.find((item) => item.id === id);
    if (!d) return { drafts: this.emailDrafts, draft: null };
    if (typeof patch.toEmail === 'string') d.toEmail = patch.toEmail.trim().slice(0, 240);
    if (typeof patch.toName === 'string') d.toName = patch.toName.trim().slice(0, 120);
    if (typeof patch.subject === 'string' && patch.subject.trim()) d.subject = patch.subject.trim().slice(0, 300);
    if (typeof patch.body === 'string' && patch.body.trim()) d.body = patch.body.trim().slice(0, 20000);
    if (['draft', 'sent', 'cancelled'].includes(patch.status)) d.status = patch.status;
    if (typeof patch.openedInOutlook === 'boolean') d.openedInOutlook = patch.openedInOutlook;
    d.updatedAt = Date.now();
    this._writeJson(this.draftsPath, this.emailDrafts);
    return { drafts: this.emailDrafts, draft: d };
  }

  deleteEmailDraft(id) {
    this._recordTombstone('emailDrafts', id);
    this.emailDrafts = this.emailDrafts.filter((d) => d.id !== id);
    this._writeJson(this.draftsPath, this.emailDrafts);
    return this.emailDrafts;
  }

  // ==================== LEMBRETES COM HORÁRIO ====================

  getReminders() {
    return this.reminders;
  }

  replaceRemindersFromRemote(remoteReminders) {
    if (!Array.isArray(remoteReminders)) return this.reminders;
    this.reminders = this._mergeRemoteCollection(this.reminders, remoteReminders, 'reminders', (r) => {
      if (typeof r.title !== 'string' || !r.title.trim()) return null;
      return {
        id: typeof r.id === 'string' && r.id ? r.id.slice(0, 80) : crypto.randomUUID(),
        title: String(r.title).trim().slice(0, 200),
        remindAt: Number.isFinite(Number(r.remindAt)) ? Number(r.remindAt) : Date.now(),
        fired: Boolean(r.fired),
        createdAt: Number.isFinite(Number(r.createdAt)) ? Number(r.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(r.updatedAt)) ? Number(r.updatedAt) : Number(r.createdAt) || Date.now()
      };
    });
    this._sortReminders();
    this._writeJson(this.remindersPath, this.reminders);
    return this.reminders;
  }

  _sortReminders() {
    this.reminders.sort((a, b) => {
      if (a.fired !== b.fired) return a.fired ? 1 : -1;
      return a.remindAt - b.remindAt;
    });
  }

  addReminder({ title, remindAt, inMinutes, atTime }) {
    const cleanTitle = String(title || '').trim().slice(0, 140);
    if (!cleanTitle) return { reminders: this.reminders, reminder: null };

    let targetTs = Number(remindAt) || 0;
    if (!targetTs && Number(inMinutes) > 0) {
      targetTs = Date.now() + Math.round(Number(inMinutes) * 60_000);
    }
    if (!targetTs && typeof atTime === 'string' && /^\d{1,2}:\d{2}$/.test(atTime.trim())) {
      const [hh, mm] = atTime.trim().split(':').map(Number);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        const d = new Date();
        d.setHours(hh, mm, 0, 0);
        if (d.getTime() <= Date.now()) {
          d.setDate(d.getDate() + 1);
        }
        targetTs = d.getTime();
      }
    }
    if (!targetTs || targetTs <= Date.now() - 60_000) {
      targetTs = Date.now() + 15 * 60_000;
    }

    const reminder = {
      id: crypto.randomUUID(),
      title: cleanTitle,
      remindAt: targetTs,
      fired: false,
      createdAt: Date.now()
    };
    this.reminders.push(reminder);
    this._sortReminders();
    this._writeJson(this.remindersPath, this.reminders);
    return { reminders: this.reminders, reminder };
  }

  deleteReminder(id) {
    this._recordTombstone('reminders', id);
    this.reminders = this.reminders.filter((r) => r.id !== id);
    this._writeJson(this.remindersPath, this.reminders);
    return this.reminders;
  }

  clearFiredReminders() {
    for (const r of this.reminders) {
      if (r.fired && r.id) this._recordTombstone('reminders', r.id);
    }
    this.reminders = this.reminders.filter((r) => !r.fired);
    this._writeJson(this.remindersPath, this.reminders);
    return this.reminders;
  }

  popDueReminders(now = Date.now()) {
    const due = [];
    let changed = false;
    for (const r of this.reminders) {
      if (!r.fired && r.remindAt <= now) {
        r.fired = true;
        due.push(r);
        changed = true;
      }
    }
    if (changed) {
      this._sortReminders();
      this._writeJson(this.remindersPath, this.reminders);
    }
    return due;
  }

  // ==================== COFRE DE SENHAS (AES-256-GCM derivado do PIN) ====================

  _hashPin(pin, salt, cost = 32768) {
    const N = Number(cost) || 16384;
    return crypto.scryptSync(String(pin), salt, 32, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
  }

  _deriveVaultKey(pin, encSalt, cost = 32768) {
    const N = Number(cost) || 32768;
    return crypto.scryptSync(String(pin), `muse-vault-enc:${encSalt}`, 32, { N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  }

  hasVaultPin() {
    const meta = this._readJson(this.vaultMetaPath, null);
    return Boolean(meta && meta.salt && meta.hash);
  }

  getVaultStatus() {
    return {
      configured: this.hasVaultPin(),
      unlocked: this.vaultUnlocked,
      encryptionAvailable: true,
      count: this.vaultUnlocked ? this.vaultEntries.length : null
    };
  }

  _generateRecoveryCode() {
    const raw = crypto.randomBytes(16).toString('hex').toUpperCase();
    return `MUSE-${raw.slice(0, 8)}-${raw.slice(8, 16)}-${raw.slice(16, 24)}-${raw.slice(24, 32)}`;
  }

  _wrapVaultKeyWithRecovery(vaultKey, recoveryCode, recoverySalt, cost = 32768) {
    const recKey = crypto.scryptSync(
      String(recoveryCode).trim().toUpperCase(),
      `muse-vault-rec:${recoverySalt}`,
      32,
      { N: cost, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
    );
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', recKey, iv);
    const enc = Buffer.concat([cipher.update(vaultKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    try { recKey.fill(0); } catch {}
    return `${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
  }

  _unwrapVaultKeyWithRecovery(wrapped, recoveryCode, recoverySalt, cost = 32768) {
    const parts = String(wrapped || '').split(':');
    if (parts.length !== 3) throw new Error('Invalid recovery payload');
    const recKey = crypto.scryptSync(
      String(recoveryCode).trim().toUpperCase(),
      `muse-vault-rec:${recoverySalt}`,
      32,
      { N: cost, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
    );
    try {
      const iv = Buffer.from(parts[0], 'base64');
      const tag = Buffer.from(parts[1], 'base64');
      const enc = Buffer.from(parts[2], 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', recKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]);
    } finally {
      try { recKey.fill(0); } catch {}
    }
  }

  setupVaultPin(pin) {
    if (this.hasVaultPin()) {
      return { ok: false, error: 'O cofre já possui uma senha configurada. Use a troca de senha.' };
    }
    const clean = String(pin || '').trim();
    if (clean.length < 8) {
      return { ok: false, error: 'Use uma senha ou frase-senha de pelo menos 8 caracteres.' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const encSalt = crypto.randomBytes(16).toString('hex');
    const recoverySalt = crypto.randomBytes(16).toString('hex');
    const cost = 32768;
    const hash = this._hashPin(clean, salt, cost);
    const recoveryCode = this._generateRecoveryCode();
    const recoveryHash = this._hashPin(recoveryCode, recoverySalt, cost);
    const vaultKey = this._deriveVaultKey(clean, encSalt, cost);
    const recoveryWrappedKey = this._wrapVaultKeyWithRecovery(vaultKey, recoveryCode, recoverySalt, cost);

    this._writeJson(this.vaultMetaPath, {
      version: 2,
      salt,
      encSalt,
      recoverySalt,
      recoveryHash,
      recoveryWrappedKey,
      cost,
      hash,
      failedAttempts: 0,
      lockedUntil: 0,
      createdAt: Date.now()
    });
    this._vaultKey = vaultKey;
    this.vaultUnlocked = true;
    this.vaultEntries = [];
    this._saveVaultEncrypted();
    this._resetAutoLock();
    return { ok: true, status: this.getVaultStatus(), recoveryCode };
  }

  changeVaultPin(oldPin, newPin) {
    const meta = this._readJson(this.vaultMetaPath, null);
    if (!meta || !meta.salt || !meta.hash) {
      return { ok: false, error: 'Cofre ainda não configurado.' };
    }
    const cleanNew = String(newPin || '').trim();
    if (cleanNew.length < 8) {
      return { ok: false, error: 'A nova senha precisa ter pelo menos 8 caracteres.' };
    }
    const unlockCheck = this.unlockVault(oldPin);
    if (!unlockCheck.ok) {
      return unlockCheck;
    }

    const prevVaultRaw = fs.existsSync(this.vaultPath) ? fs.readFileSync(this.vaultPath) : null;
    const prevMeta = this._readJson(this.vaultMetaPath, null);
    const prevKey = this._vaultKey ? Buffer.from(this._vaultKey) : null;

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newEncSalt = crypto.randomBytes(16).toString('hex');
    const newRecoverySalt = crypto.randomBytes(16).toString('hex');
    const newCost = 32768;
    const newHash = this._hashPin(cleanNew, newSalt, newCost);
    const newKey = this._deriveVaultKey(cleanNew, newEncSalt, newCost);
    const recoveryCode = this._generateRecoveryCode();
    const recoveryHash = this._hashPin(recoveryCode, newRecoverySalt, newCost);
    const recoveryWrappedKey = this._wrapVaultKeyWithRecovery(newKey, recoveryCode, newRecoverySalt, newCost);

    try {
      this._vaultKey = newKey;
      this._saveVaultEncrypted();
      // Verifica leitura de volta com a nova chave antes de gravar o novo meta
      const verify = this._loadVaultDecrypted(newKey);
      if (!verify.ok || verify.entries.length !== this.vaultEntries.length) {
        throw new Error('Verificação pós-recifragem falhou.');
      }
      const metaSaved = this._writeJson(this.vaultMetaPath, {
        version: 2,
        salt: newSalt,
        encSalt: newEncSalt,
        recoverySalt: newRecoverySalt,
        recoveryHash,
        recoveryWrappedKey,
        cost: newCost,
        hash: newHash,
        failedAttempts: 0,
        lockedUntil: 0,
        createdAt: (prevMeta && prevMeta.createdAt) || Date.now(),
        updatedAt: Date.now()
      });
      if (!metaSaved) throw new Error('Falha ao atualizar metadados do cofre.');
      if (prevKey) { try { prevKey.fill(0); } catch {} }
      this._resetAutoLock();
      return { ok: true, status: this.getVaultStatus(), recoveryCode };
    } catch (err) {
      this._logError('vault-change-pin', err);
      // Rollback completo
      if (prevVaultRaw) {
        try { this._writeFileAtomic(this.vaultPath, prevVaultRaw, { backup: false }); } catch {}
      }
      if (prevMeta) {
        try { this._writeJson(this.vaultMetaPath, prevMeta); } catch {}
      }
      this._vaultKey = prevKey;
      try { newKey.fill(0); } catch {}
      return { ok: false, error: 'Falha ao trocar a senha do cofre. A senha anterior foi mantida.' };
    }
  }

  recoverVaultWithCode(recoveryCode, newPin) {
    const meta = this._readJson(this.vaultMetaPath, null);
    if (!meta || !meta.recoveryHash || !meta.recoverySalt || !meta.recoveryWrappedKey) {
      return { ok: false, error: 'Este cofre não possui código de recuperação configurado.' };
    }
    const cleanNew = String(newPin || '').trim();
    if (cleanNew.length < 8) {
      return { ok: false, error: 'A nova senha precisa ter pelo menos 8 caracteres.' };
    }
    const cleanCode = String(recoveryCode || '').trim().toUpperCase();
    const cost = meta.cost || 32768;
    const computed = this._hashPin(cleanCode, meta.recoverySalt, cost);
    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(meta.recoveryHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, error: 'Código de recuperação inválido.' };
    }

    let recoveredKey;
    try {
      recoveredKey = this._unwrapVaultKeyWithRecovery(meta.recoveryWrappedKey, cleanCode, meta.recoverySalt, cost);
    } catch {
      return { ok: false, error: 'Não foi possível validar o código de recuperação.' };
    }

    const loaded = this._loadVaultDecrypted(recoveredKey);
    try { recoveredKey.fill(0); } catch {}
    if (!loaded.ok) {
      return { ok: false, error: 'Arquivo do cofre corrompido; recuperação abortada.' };
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newEncSalt = crypto.randomBytes(16).toString('hex');
    const newRecoverySalt = crypto.randomBytes(16).toString('hex');
    const newHash = this._hashPin(cleanNew, newSalt, 32768);
    const newKey = this._deriveVaultKey(cleanNew, newEncSalt, 32768);
    const nextRecoveryCode = this._generateRecoveryCode();
    const nextRecoveryHash = this._hashPin(nextRecoveryCode, newRecoverySalt, 32768);
    const nextWrappedKey = this._wrapVaultKeyWithRecovery(newKey, nextRecoveryCode, newRecoverySalt, 32768);

    this.vaultEntries = loaded.entries;
    this.vaultCorrupted = false;
    this._vaultKey = newKey;
    this._saveVaultEncrypted();
    this._writeJson(this.vaultMetaPath, {
      version: 2,
      salt: newSalt,
      encSalt: newEncSalt,
      recoverySalt: newRecoverySalt,
      recoveryHash: nextRecoveryHash,
      recoveryWrappedKey: nextWrappedKey,
      cost: 32768,
      hash: newHash,
      failedAttempts: 0,
      lockedUntil: 0,
      createdAt: meta.createdAt || Date.now(),
      updatedAt: Date.now()
    });
    this.vaultUnlocked = true;
    this._resetAutoLock();
    return { ok: true, status: this.getVaultStatus(), entries: this.getVaultEntriesMasked(), recoveryCode: nextRecoveryCode };
  }

  unlockVault(pin) {
    const meta = this._readJson(this.vaultMetaPath, null);
    if (!meta || !meta.salt || !meta.hash) {
      return { ok: false, error: 'Cofre ainda não configurado.' };
    }
    const now = Date.now();
    if (meta.lockedUntil && now < meta.lockedUntil) {
      const waitSec = Math.ceil((meta.lockedUntil - now) / 1000);
      return { ok: false, error: `Muitas tentativas inválidas. Aguarde ${waitSec}s.` };
    }
    const cleanPin = String(pin || '').trim();
    const currentCost = meta.cost || 16384;
    const computed = this._hashPin(cleanPin, meta.salt, currentCost);
    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(meta.hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      const attempts = (Number(meta.failedAttempts) || 0) + 1;
      let lockedUntil = 0;
      if (attempts >= 5) {
        const penaltySec = Math.min(900, 30 * Math.pow(2, attempts - 5));
        lockedUntil = now + penaltySec * 1000;
      }
      this._writeJson(this.vaultMetaPath, { ...meta, failedAttempts: attempts, lockedUntil });
      if (lockedUntil) {
        const waitSec = Math.ceil((lockedUntil - now) / 1000);
        return { ok: false, error: `PIN incorreto. Cofre bloqueado por ${waitSec}s.` };
      }
      return { ok: false, error: 'PIN incorreto.' };
    }

    // Sucesso: zera tentativas e migra cofre legado (V1) para V2 (chave derivada do PIN)
    const needsUpgrade = !meta.version || meta.version < 2 || !meta.encSalt;
    if (needsUpgrade) {
      const legacyLoad = this._loadVaultDecrypted(null);
      if (!legacyLoad.ok) {
        this.vaultCorrupted = true;
        this.vaultUnlocked = false;
        this.vaultEntries = [];
        return {
          ok: false,
          corrupted: true,
          error: 'O arquivo do cofre está corrompido. Uma cópia de quarentena foi preservada e nenhum dado foi sobrescrito.'
        };
      }
      const encSalt = crypto.randomBytes(16).toString('hex');
      const newCost = 32768;
      const newHash = this._hashPin(cleanPin, meta.salt, newCost);
      this._vaultKey = this._deriveVaultKey(cleanPin, encSalt, newCost);
      this.vaultEntries = legacyLoad.entries;
      this.vaultCorrupted = false;
      this._saveVaultEncrypted();
      this._writeJson(this.vaultMetaPath, {
        ...meta,
        version: 2,
        encSalt,
        cost: newCost,
        hash: newHash,
        failedAttempts: 0,
        lockedUntil: 0
      });
      this.vaultUnlocked = true;
    } else {
      const candidateKey = this._deriveVaultKey(cleanPin, meta.encSalt, currentCost);
      const loaded = this._loadVaultDecrypted(candidateKey);
      if (!loaded.ok) {
        try { candidateKey.fill(0); } catch {}
        this.vaultCorrupted = true;
        this.vaultUnlocked = false;
        this.vaultEntries = [];
        return {
          ok: false,
          corrupted: true,
          error: 'Falha ao decifrar o arquivo do cofre (possível corrupção). O arquivo original foi preservado em quarentena e não será sobrescrito.'
        };
      }
      if (meta.failedAttempts || meta.lockedUntil) {
        this._writeJson(this.vaultMetaPath, { ...meta, failedAttempts: 0, lockedUntil: 0 });
      }
      this._vaultKey = candidateKey;
      this.vaultEntries = loaded.entries;
      this.vaultCorrupted = false;
      this.vaultUnlocked = true;
      if (loaded.recoveredFromBackup) {
        this._saveVaultEncrypted();
      }
    }

    this._resetAutoLock();
    return { ok: true, status: this.getVaultStatus(), entries: this.getVaultEntriesMasked() };
  }

  lockVault() {
    this.vaultUnlocked = false;
    this.vaultEntries = [];
    if (this._vaultKey) {
      try { this._vaultKey.fill(0); } catch {}
      this._vaultKey = null;
    }
    if (this.vaultLockTimer) {
      clearTimeout(this.vaultLockTimer);
      this.vaultLockTimer = null;
    }
    return this.getVaultStatus();
  }

  _resetAutoLock() {
    if (this.vaultLockTimer) clearTimeout(this.vaultLockTimer);
    // Tranca automaticamente após 5 minutos sem uso
    this.vaultLockTimer = setTimeout(() => {
      this.lockVault();
    }, 5 * 60 * 1000);
  }

  _saveVaultEncrypted() {
    if (this.vaultCorrupted) {
      throw new Error('Cofre em estado de erro/quarentena: gravação bloqueada para evitar perda de dados.');
    }
    if (!this._vaultKey) {
      throw new Error('Cofre trancado: chave indisponível para gravação.');
    }
    const json = JSON.stringify(this.vaultEntries);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._vaultKey, iv);
    const enc = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ok = this._writeFileAtomic(this.vaultPath, Buffer.concat([Buffer.from('AES2'), iv, tag, enc]), { backup: true });
    if (!ok) {
      throw new Error('Falha ao gravar arquivo do cofre de forma atômica.');
    }
  }

  _tryDecryptVaultBuffer(raw, pinKey) {
    const header = raw.subarray(0, 4).toString('utf8');
    if (header === 'AES2') {
      if (!pinKey || raw.length < 32) throw new Error('Invalid AES2 payload');
      const iv = raw.subarray(4, 16);
      const tag = raw.subarray(16, 32);
      const data = raw.subarray(32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', pinKey, iv);
      decipher.setAuthTag(tag);
      const json = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) throw new Error('Invalid vault array');
      return parsed;
    }
    if (header === 'AES1') {
      const meta = this._readJson(this.vaultMetaPath, { salt: 'muse-fallback' });
      const key = crypto.scryptSync(meta.hash || 'muse', meta.salt, 32);
      const iv = raw.subarray(4, 16);
      const tag = raw.subarray(16, 32);
      const data = raw.subarray(32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const json = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) throw new Error('Invalid legacy vault array');
      return parsed;
    }
    if (safeStorage.isEncryptionAvailable()) {
      const json = safeStorage.decryptString(raw);
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) throw new Error('Invalid DPAPI vault array');
      return parsed;
    }
    throw new Error('Unsupported vault format');
  }

  _loadVaultDecrypted(pinKey = this._vaultKey) {
    if (!fs.existsSync(this.vaultPath)) return { ok: true, entries: [], recoveredFromBackup: false };
    try {
      const raw = fs.readFileSync(this.vaultPath);
      const entries = this._tryDecryptVaultBuffer(raw, pinKey);
      return { ok: true, entries, recoveredFromBackup: false };
    } catch (err) {
      this._quarantineFile(this.vaultPath, 'corrupt');
      this._logError('vault-decrypt', err);
      const bakPath = `${this.vaultPath}.bak`;
      if (fs.existsSync(bakPath)) {
        try {
          const bakRaw = fs.readFileSync(bakPath);
          const entries = this._tryDecryptVaultBuffer(bakRaw, pinKey);
          this.storageWarnings.push('Cofre corrompido detectado e recuperado automaticamente do backup (.bak).');
          return { ok: true, entries, recoveredFromBackup: true };
        } catch (bakErr) {
          this._logError('vault-decrypt-bak', bakErr);
        }
      }
      return { ok: false, entries: [], recoveredFromBackup: false };
    }
  }

  getVaultEntriesMasked() {
    if (!this.vaultUnlocked) return [];
    this._resetAutoLock();
    return this.vaultEntries.map(({ id, title, username, note, updatedAt }) => ({
      id,
      title,
      username,
      note,
      updatedAt
    }));
  }

  getVaultSecret(id) {
    if (!this.vaultUnlocked) return null;
    this._resetAutoLock();
    const entry = this.vaultEntries.find((e) => e.id === id);
    return entry ? entry.password : null;
  }

  saveVaultEntry({ id, title, username, password, note }) {
    if (!this.vaultUnlocked) return { ok: false, error: 'Cofre trancado.' };
    const cleanTitle = String(title || '').trim().slice(0, 80);
    const cleanUser = String(username || '').trim().slice(0, 120);
    const cleanPass = String(password || '');
    const cleanNote = String(note || '').trim().slice(0, 240);
    if (!cleanTitle || !cleanPass) {
      return { ok: false, error: 'Informe pelo menos o nome do serviço e a senha.' };
    }

    const existing = id ? this.vaultEntries.find((e) => e.id === id) : null;
    if (existing) {
      existing.title = cleanTitle;
      existing.username = cleanUser;
      existing.password = cleanPass;
      existing.note = cleanNote;
      existing.updatedAt = Date.now();
    } else {
      this.vaultEntries.unshift({
        id: crypto.randomUUID(),
        title: cleanTitle,
        username: cleanUser,
        password: cleanPass,
        note: cleanNote,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
    }

    this._saveVaultEncrypted();
    this._resetAutoLock();
    return { ok: true, entries: this.getVaultEntriesMasked() };
  }

  deleteVaultEntry(id) {
    if (!this.vaultUnlocked) return { ok: false, error: 'Cofre trancado.' };
    this.vaultEntries = this.vaultEntries.filter((e) => e.id !== id);
    this._saveVaultEncrypted();
    this._resetAutoLock();
    return { ok: true, entries: this.getVaultEntriesMasked() };
  }

  // ==================== CHAVE GEMINI API (DPAPI / safeStorage) ====================

  hasGeminiKey() {
    return Boolean(this.getGeminiKey());
  }

  setGeminiKey(rawKey) {
    const clean = String(rawKey || '').trim();
    if (!clean) {
      try { fs.unlinkSync(this.geminiKeyPath); } catch {}
      return { ok: true, hasKey: false };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'Criptografia do sistema operacional indisponível. Chave não salva em texto puro.' };
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const encrypted = safeStorage.encryptString(clean);
      fs.writeFileSync(this.geminiKeyPath, Buffer.concat([Buffer.from('DPAPI1:'), encrypted]));
      return { ok: true, hasKey: true };
    } catch {
      return { ok: false, error: 'Falha ao salvar a chave da API de forma segura.' };
    }
  }

  getGeminiKey() {
    if (!fs.existsSync(this.geminiKeyPath) || !safeStorage.isEncryptionAvailable()) return '';
    try {
      const raw = fs.readFileSync(this.geminiKeyPath);
      const payload = raw.subarray(0, 7).toString('utf8') === 'DPAPI1:' ? raw.subarray(7) : raw;
      return safeStorage.decryptString(payload).trim();
    } catch {
      return '';
    }
  }

  // ==================== PERFIL & CONFIG SUPABASE (MULTIUSUÁRIO) ====================

  getProfile() {
    return this.profile || { name: '' };
  }

  setProfile({ name } = {}) {
    const cleanName = String(name || '').trim().slice(0, 60);
    this.profile = { name: cleanName };
    this._writeJson(this.profilePath, this.profile);
    return this.profile;
  }

  getSupabaseConfig() {
    return this.supabaseConfig || { url: '', publishableKey: '' };
  }

  setSupabaseConfig({ url, publishableKey } = {}) {
    this.supabaseConfig = {
      url: String(url || '').trim().replace(/\/+$/, ''),
      publishableKey: String(publishableKey || '').trim()
    };
    this._writeJson(this.supabaseConfigPath, this.supabaseConfig);
    return this.supabaseConfig;
  }
}

module.exports = { MuseStorage };
