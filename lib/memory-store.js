'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { isMissingTableError } = require('./supabase-hub-provider.js');

const MEMORY_CATEGORIES = new Set(['profile', 'preference', 'project', 'person', 'decision', 'rule']);
const CATEGORY_LABELS = {
  profile: 'Perfil',
  preference: 'Preferência',
  project: 'Projeto',
  person: 'Pessoa',
  decision: 'Decisão',
  rule: 'Regra'
};

/**
 * Memória unificada do ecossistema (Fase 4).
 * Editável pelo usuário (criar, corrigir, desativar, apagar), persistida com DPAPI local
 * via MuseStorage e sincronizada em E2EE com `public.memory_items` no Supabase.
 */
class MuseMemoryStore {
  constructor(storage, sync = null) {
    this.storage = storage;
    this.sync = sync;
    this.filePath = path.join(storage.dir, 'memory-items.json');
    if (storage.dpapiProtectedPaths) storage.dpapiProtectedPaths.add(this.filePath);
    this.items = this._loadLocal();
    this.schemaPending = false;
  }

  _loadLocal() {
    const raw = this.storage._readJson(this.filePath, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((i) => i && typeof i.id === 'string' && typeof i.content === 'string');
  }

  _saveLocal() {
    this.storage._writeJson(this.filePath, this.items);
  }

  _canSyncCloud() {
    return Boolean(this.sync && this.sync.supabase && this.sync.user && this.sync.e2eeKey);
  }

  list({ activeOnly = false, category = '' } = {}) {
    let res = [...this.items];
    if (activeOnly) res = res.filter((i) => i.active !== false);
    if (category && MEMORY_CATEGORIES.has(category)) {
      res = res.filter((i) => i.category === category);
    }
    res.sort((a, b) => (b.priority - a.priority) || (b.updatedAt - a.updatedAt));
    return res;
  }

  async upsert({ id = '', category = 'preference', title = '', content = '', priority = 2, sourceChannel = 'desktop', active = true }) {
    const cleanContent = String(content || '').trim().slice(0, 600);
    if (!cleanContent) return { ok: false, error: 'Conteúdo da memória não pode ser vazio.' };
    const cleanCat = MEMORY_CATEGORIES.has(category) ? category : 'preference';
    const cleanTitle = String(title || '').trim().slice(0, 100);
    const cleanPrio = Math.min(3, Math.max(1, Number(priority) || 2));
    const now = Date.now();

    let item = id ? this.items.find((i) => i.id === id) : null;
    if (item) {
      item.category = cleanCat;
      item.title = cleanTitle;
      item.content = cleanContent;
      item.priority = cleanPrio;
      item.active = Boolean(active);
      item.updatedAt = now;
    } else {
      item = {
        id: crypto.randomUUID(),
        category: cleanCat,
        title: cleanTitle,
        content: cleanContent,
        priority: cleanPrio,
        sourceChannel: String(sourceChannel || 'desktop'),
        active: Boolean(active),
        createdAt: now,
        updatedAt: now
      };
      this.items.unshift(item);
      if (this.items.length > 200) this.items.length = 200;
    }

    this._saveLocal();

    if (this._canSyncCloud()) {
      try {
        const { error } = await this.sync.supabase
          .from('memory_items')
          .upsert({
            id: item.id,
            user_id: this.sync.user.id,
            category: item.category,
            title_enc: this.sync._encrypt(item.title || ''),
            content_enc: this.sync._encrypt(item.content),
            source_channel: ['desktop', 'whatsapp', 'telegram', 'pwa', 'system'].includes(item.sourceChannel) ? item.sourceChannel : 'desktop',
            priority: item.priority,
            active: item.active
          }, { onConflict: 'id' });
        if (error && isMissingTableError(error)) this.schemaPending = true;
        else if (!error) this.schemaPending = false;
      } catch {}
    }

    return { ok: true, item, items: this.list() };
  }

  async remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length !== before) {
      this._saveLocal();
      if (typeof this.storage._recordTombstone === 'function') {
        this.storage._recordTombstone('memory', id);
      }
    }
    if (this._canSyncCloud()) {
      try {
        const { error } = await this.sync.supabase
          .from('memory_items')
          .delete()
          .eq('user_id', this.sync.user.id)
          .eq('id', id);
        if (error && isMissingTableError(error)) this.schemaPending = true;
      } catch {}
    }
    return { ok: true, items: this.list() };
  }

  async syncFromCloud() {
    if (!this._canSyncCloud()) return { ok: false, items: this.list() };
    try {
      const { data, error } = await this.sync.supabase
        .from('memory_items')
        .select('*')
        .eq('user_id', this.sync.user.id)
        .order('updated_at', { ascending: false })
        .limit(200);
      if (error) {
        if (isMissingTableError(error)) this.schemaPending = true;
        return { ok: false, schemaPending: this.schemaPending, items: this.list() };
      }
      this.schemaPending = false;
      const remote = (data || []).map((row) => {
        const decTitle = this.sync._decryptDetailed ? this.sync._decryptDetailed(row.title_enc || '') : { ok: true, value: this.sync._decrypt(row.title_enc || '') };
        const decContent = this.sync._decryptDetailed ? this.sync._decryptDetailed(row.content_enc || '') : { ok: true, value: this.sync._decrypt(row.content_enc || '') };
        return {
          id: row.id,
          category: MEMORY_CATEGORIES.has(row.category) ? row.category : 'preference',
          title: decTitle.ok ? decTitle.value : '',
          content: decContent.ok ? decContent.value : '',
          _decryptFailed: !decContent.ok,
          priority: Number(row.priority) || 2,
          sourceChannel: row.source_channel || 'desktop',
          active: row.active !== false,
          createdAt: Date.parse(row.created_at) || Date.now(),
          updatedAt: Date.parse(row.updated_at) || Date.now()
        };
      });

      this.items = this.storage._mergeRemoteCollection(this.items, remote, 'memory', (m) => {
        if (!m.content || !String(m.content).trim()) return null;
        return m;
      });
      this._saveLocal();
      return { ok: true, items: this.list() };
    } catch {
      return { ok: false, items: this.list() };
    }
  }

  /**
   * Gera bloco compacto de contexto de memória para injetar no prompt da IA,
   * respeitando orçamento estrito de itens e caracteres (sem estourar tokens).
   */
  buildPromptContext({ maxItems = 12, maxChars = 1400 } = {}) {
    const active = this.list({ activeOnly: true }).slice(0, maxItems);
    if (active.length === 0) return '';
    const lines = [];
    let used = 0;
    for (const item of active) {
      const cat = CATEGORY_LABELS[item.category] || item.category;
      const label = item.title ? `${item.title}: ` : '';
      const line = `- [${cat}] ${label}${item.content}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }
}

module.exports = {
  MEMORY_CATEGORIES,
  CATEGORY_LABELS,
  MuseMemoryStore
};
