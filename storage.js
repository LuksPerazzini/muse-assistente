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
    this.vaultLockTimer = null;
  }

  _readJson(filePath, fallback) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(fallback) ? (Array.isArray(parsed) ? parsed : fallback) : parsed;
    } catch {
      return fallback;
    }
  }

  _writeJson(filePath, data) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch {}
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
    const normalized = path.resolve(filePath);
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
    this.tasks = remoteTasks;
    this._sortTasks();
    this._writeJson(this.tasksPath, this.tasks);
    return this.tasks;
  }

  addTask({ title, priority = 'medium', due = '' }) {
    const cleanTitle = String(title || '').trim().slice(0, 140);
    if (!cleanTitle) return this.tasks;
    const cleanPriority = this._normalizePriority(priority);
    const cleanDue = String(due || '').trim().slice(0, 32);

    const existing = this.tasks.find(
      (t) => !t.done && t.title.toLowerCase() === cleanTitle.toLowerCase()
    );
    if (existing) {
      existing.priority = cleanPriority;
      if (cleanDue) existing.due = cleanDue;
      existing.updatedAt = Date.now();
    } else {
      this.tasks.unshift({
        id: crypto.randomUUID(),
        title: cleanTitle,
        priority: cleanPriority,
        due: cleanDue,
        done: false,
        createdAt: Date.now(),
        updatedAt: Date.now()
      });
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
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this._writeJson(this.tasksPath, this.tasks);
    return this.tasks;
  }

  clearDoneTasks() {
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
    this.contacts = remoteContacts;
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
    this.emailDrafts = remoteDrafts;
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
    d.updatedAt = Date.now();
    this._writeJson(this.draftsPath, this.emailDrafts);
    return { drafts: this.emailDrafts, draft: d };
  }

  deleteEmailDraft(id) {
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
    this.reminders = remoteReminders;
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
    this.reminders = this.reminders.filter((r) => r.id !== id);
    this._writeJson(this.remindersPath, this.reminders);
    return this.reminders;
  }

  clearFiredReminders() {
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

  // ==================== COFRE DE SENHAS (DPAPI / safeStorage) ====================

  _hashPin(pin, salt) {
    return crypto.scryptSync(String(pin), salt, 32).toString('hex');
  }

  hasVaultPin() {
    const meta = this._readJson(this.vaultMetaPath, null);
    return Boolean(meta && meta.salt && meta.hash);
  }

  getVaultStatus() {
    return {
      configured: this.hasVaultPin(),
      unlocked: this.vaultUnlocked,
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
      count: this.vaultUnlocked ? this.vaultEntries.length : null
    };
  }

  setupVaultPin(pin) {
    const clean = String(pin || '').trim();
    if (clean.length < 4) {
      return { ok: false, error: 'Use pelo menos 4 caracteres no PIN.' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = this._hashPin(clean, salt);
    this._writeJson(this.vaultMetaPath, { salt, hash, createdAt: Date.now() });
    this.vaultUnlocked = true;
    this.vaultEntries = [];
    this._saveVaultEncrypted();
    this._resetAutoLock();
    return { ok: true, status: this.getVaultStatus() };
  }

  unlockVault(pin) {
    const meta = this._readJson(this.vaultMetaPath, null);
    if (!meta || !meta.salt || !meta.hash) {
      return { ok: false, error: 'Cofre ainda não configurado.' };
    }
    const computed = this._hashPin(String(pin || '').trim(), meta.salt);
    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(meta.hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, error: 'PIN incorreto.' };
    }
    this.vaultEntries = this._loadVaultDecrypted();
    this.vaultUnlocked = true;
    this._resetAutoLock();
    return { ok: true, status: this.getVaultStatus(), entries: this.getVaultEntriesMasked() };
  }

  lockVault() {
    this.vaultUnlocked = false;
    this.vaultEntries = [];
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
    const json = JSON.stringify(this.vaultEntries);
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(json);
      fs.writeFileSync(this.vaultPath, encrypted);
    } else {
      // Fallback raro se DPAPI indisponível: AES-256-GCM derivado do meta
      const meta = this._readJson(this.vaultMetaPath, { salt: 'muse-fallback' });
      const key = crypto.scryptSync(meta.hash || 'muse', meta.salt, 32);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      fs.writeFileSync(this.vaultPath, Buffer.concat([Buffer.from('AES1'), iv, tag, enc]));
    }
  }

  _loadVaultDecrypted() {
    if (!fs.existsSync(this.vaultPath)) return [];
    try {
      const raw = fs.readFileSync(this.vaultPath);
      if (raw.subarray(0, 4).toString('utf8') === 'AES1') {
        const meta = this._readJson(this.vaultMetaPath, { salt: 'muse-fallback' });
        const key = crypto.scryptSync(meta.hash || 'muse', meta.salt, 32);
        const iv = raw.subarray(4, 16);
        const tag = raw.subarray(16, 32);
        const data = raw.subarray(32);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const json = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
        return JSON.parse(json);
      }
      if (safeStorage.isEncryptionAvailable()) {
        const json = safeStorage.decryptString(raw);
        return JSON.parse(json);
      }
    } catch {}
    return [];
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
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (safeStorage.isEncryptionAvailable()) {
        fs.writeFileSync(this.geminiKeyPath, safeStorage.encryptString(clean));
      } else {
        fs.writeFileSync(this.geminiKeyPath, Buffer.from(clean, 'utf8'));
      }
      return { ok: true, hasKey: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  getGeminiKey() {
    if (!fs.existsSync(this.geminiKeyPath)) return '';
    try {
      const raw = fs.readFileSync(this.geminiKeyPath);
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(raw).trim();
      }
      return raw.toString('utf8').trim();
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
