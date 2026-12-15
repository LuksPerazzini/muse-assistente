'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const EVENT_PRIORITIES = new Set(['urgent', 'important', 'info']);
const EVENT_SENSITIVITIES = new Set(['public', 'personal', 'sensitive']);

const SENSITIVE_CONTENT_PATTERNS = [
  { re: /(bearer\s+[a-z0-9._-]+|ya29\.[a-z0-9._-]+|ghp_[a-z0-9]+|GOCSPX-[a-z0-9_-]+|muse_(auth|key)_[a-z0-9]+)/gi, rep: '[token oculto]' },
  { re: /\b(?:c[óo]digo|otp|token|pin|senha)\s*(?:de\s+\w+\s*)?[:#-]?\s*[a-z0-9-]{4,16}\b/gi, rep: '[código/senha oculto]' },
  { re: /\bR\$\s*\d[\d.,]*\b/gi, rep: 'R$ [valor oculto]' },
  { re: /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, rep: '[CPF oculto]' }
];

function maskSensitiveText(raw) {
  let s = String(raw || '');
  for (const { re, rep } of SENSITIVE_CONTENT_PATTERNS) {
    s = s.replace(re, rep);
  }
  return s.trim();
}

function containsSensitiveData(raw) {
  const s = String(raw || '');
  return SENSITIVE_CONTENT_PATTERNS.some(({ re }) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

function computeStableDedupKey({ source, type, externalRef = '', dedupKey = '' }) {
  if (dedupKey && String(dedupKey).trim()) return String(dedupKey).trim().slice(0, 120);
  const raw = `${String(source || '')}|${String(type || '')}|${String(externalRef || '')}`;
  return `ev_${crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24)}`;
}

/**
 * Barramento de eventos normalizados do Hub (Parte 2):
 * - Formato único para conectores, agente local, automações e comandos
 * - Deduplicação por chave estável (dedupKey)
 * - Sensibilidade/privacidade + expiração/retenção
 * - Estado de entrega por canal (panel, voice, hub, briefing) + auditoria
 * - Eventos NUNCA executam ações sozinhos; apenas sugerem comandos para o CommandEngine
 */
class HubEventBus {
  constructor({ storage = null, now = () => Date.now(), maxEvents = 300 } = {}) {
    this.storage = storage;
    this.now = now;
    this.maxEvents = maxEvents;
    this.filePath = storage ? path.join(storage.dir, 'hub-events.json') : null;
    if (storage && storage.dpapiProtectedPaths && this.filePath) {
      storage.dpapiProtectedPaths.add(this.filePath);
    }
    this.events = this._load();
    this.audit = [];
    this.listeners = new Set();
  }

  _load() {
    if (!this.storage || !this.filePath) return [];
    const raw = this.storage._readJson(this.filePath, []);
    return Array.isArray(raw) ? raw : [];
  }

  _save() {
    if (!this.storage || !this.filePath) return;
    this.storage._writeJson(this.filePath, this.events);
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  pruneExpired() {
    const nowMs = this.now();
    const before = this.events.length;
    this.events = this.events.filter((e) => !e.expiresAt || Date.parse(e.expiresAt) > nowMs);
    if (this.events.length !== before) this._save();
  }

  emit(raw) {
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'Evento inválido.' };
    const type = String(raw.type || '').trim().slice(0, 80);
    const source = String(raw.source || '').trim().slice(0, 60);
    const title = String(raw.title || '').trim().slice(0, 120);
    if (!type || !source || !title) {
      return { ok: false, error: 'Evento exige type, source e title.' };
    }

    this.pruneExpired();
    const nowMs = this.now();
    const dedupKey = computeStableDedupKey({
      source,
      type,
      externalRef: raw.externalRef,
      dedupKey: raw.dedupKey
    });

    const existing = this.events.find((e) => e.dedupKey === dedupKey);
    if (existing) {
      return { ok: true, deduplicated: true, event: existing };
    }

    const priority = EVENT_PRIORITIES.has(raw.priority) ? raw.priority : 'info';
    const rawSummary = String(raw.safeSummary || raw.summary || title).slice(0, 280);
    const detectedSensitive = containsSensitiveData(rawSummary) || containsSensitiveData(title);
    const sensitivity = EVENT_SENSITIVITIES.has(raw.sensitivity)
      ? (detectedSensitive ? 'sensitive' : raw.sensitivity)
      : (detectedSensitive ? 'sensitive' : 'personal');

    const retentionDays = Math.min(30, Math.max(1, Number(raw.retentionDays) || 7));
    const expiresAt = raw.expiresAt || new Date(nowMs + retentionDays * 86400_000).toISOString();

    const ev = {
      id: raw.id || crypto.randomUUID(),
      dedupKey,
      type,
      source,
      category: String(raw.category || type.split('.')[0] || 'general').slice(0, 40),
      accountId: raw.accountId ? String(raw.accountId).slice(0, 80) : null,
      occurredAt: raw.occurredAt || new Date(nowMs).toISOString(),
      receivedAt: new Date(nowMs).toISOString(),
      priority,
      title: sensitivity === 'sensitive' ? maskSensitiveText(title) : title,
      safeSummary: sensitivity === 'sensitive' ? maskSensitiveText(rawSummary) : rawSummary,
      payload: raw.payload && typeof raw.payload === 'object' ? raw.payload : {},
      externalRef: raw.externalRef ? String(raw.externalRef).slice(0, 160) : null,
      sensitivity,
      suggestedCommand: raw.suggestedCommand && typeof raw.suggestedCommand === 'object' ? raw.suggestedCommand : null,
      delivery: {
        panel: 'delivered',
        voice: priority === 'info' ? 'discarded' : 'pending',
        hub: 'delivered',
        briefing: priority === 'info' ? 'pending' : 'skipped'
      },
      expiresAt,
      retentionDays
    };

    this.events.unshift(ev);
    if (this.events.length > this.maxEvents) this.events.length = this.maxEvents;
    this._save();

    this.audit.unshift({
      eventId: ev.id,
      action: 'event.received',
      priority: ev.priority,
      sensitivity: ev.sensitivity,
      source: ev.source,
      at: ev.receivedAt
    });
    if (this.audit.length > 300) this.audit.length = 300;

    for (const fn of this.listeners) {
      try { fn(ev); } catch {}
    }

    return { ok: true, deduplicated: false, event: ev };
  }

  markDelivery(eventId, channel, status, { reason = '' } = {}) {
    const ev = this.events.find((e) => e.id === eventId);
    if (!ev) return { ok: false, error: 'Evento não encontrado.' };
    if (!ev.delivery || !(channel in ev.delivery)) return { ok: false, error: 'Canal inválido.' };
    ev.delivery[channel] = status;
    this._save();
    this.audit.unshift({
      eventId: ev.id,
      action: `delivery.${channel}.${status}`,
      reason: String(reason || '').slice(0, 80),
      at: new Date(this.now()).toISOString()
    });
    if (this.audit.length > 300) this.audit.length = 300;
    return { ok: true, event: ev };
  }

  list({ limit = 30, priority = null, source = null } = {}) {
    this.pruneExpired();
    let res = [...this.events];
    if (priority) res = res.filter((e) => e.priority === priority);
    if (source) res = res.filter((e) => e.source === source);
    return res.slice(0, limit);
  }

  listAudit(limit = 50) {
    return this.audit.slice(0, limit);
  }
}

module.exports = {
  EVENT_PRIORITIES,
  EVENT_SENSITIVITIES,
  maskSensitiveText,
  containsSensitiveData,
  computeStableDedupKey,
  HubEventBus
};
