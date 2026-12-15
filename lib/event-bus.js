'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const EVENT_PRIORITIES = new Set(['urgent', 'important', 'info']);
const EVENT_SENSITIVITIES = new Set(['public', 'personal', 'sensitive']);

const SENSITIVE_KEY_RE = /(otp|code|token|secret|password|passwd|pin|auth|cookie|credential|body|content|email|amount|valor|cpf|card|account)/i;

const SENSITIVE_CONTENT_PATTERNS = [
  { re: /(bearer\s+[a-z0-9._-]+|ya29\.[a-z0-9._-]+|ghp_[a-z0-9]+|GOCSPX-[a-z0-9_-]+|muse_(auth|key)_[a-z0-9]+)/gi, rep: '[token oculto]' },
  { re: /\b(?:c[óo]digo|otp|token|pin|senha)\s*(?:de\s+\w+\s*)?[:#-]?\s*[a-z0-9-]{4,16}\b/gi, rep: '[código/senha oculto]' },
  { re: /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi, rep: '[e-mail oculto]' },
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

function sanitizePayloadForStorage(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 3) return {};
  if (Array.isArray(obj)) return { count: obj.length };
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      clean[k] = '[REDACTED]';
      continue;
    }
    if (typeof v === 'string') {
      clean[k] = maskSensitiveText(v).slice(0, 120);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    } else if (typeof v === 'object') {
      clean[k] = sanitizePayloadForStorage(v, depth + 1);
    }
  }
  return clean;
}

function sanitizeSuggestedCommandForStorage(cmd) {
  if (!cmd || typeof cmd !== 'object') return null;
  return {
    tool: String(cmd.tool || '').slice(0, 80),
    provider: cmd.provider ? String(cmd.provider).slice(0, 40) : null,
    hasParams: Boolean(cmd.params && typeof cmd.params === 'object')
  };
}

function toClientSafeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  return {
    id: ev.id,
    type: ev.type,
    source: ev.source,
    category: ev.category,
    priority: ev.priority,
    sensitivity: ev.sensitivity,
    title: maskSensitiveText(ev.title),
    safeSummary: maskSensitiveText(ev.safeSummary),
    occurredAt: ev.occurredAt,
    delivery: ev.delivery ? { ...ev.delivery } : {}
  };
}

/**
 * Chave de deduplicação:
 * - Se dedupKey ou externalRef for informado, usa identidade estável.
 * - Se NÃO houver dedupKey nem externalRef, inclui título normalizado + janela curta de 60s
 *   para evitar suprimir eventos distintos da mesma fonte/tipo.
 */
function computeStableDedupKey({ source, type, title = '', externalRef = '', dedupKey = '', nowMs = Date.now() }) {
  if (dedupKey && String(dedupKey).trim()) return String(dedupKey).trim().slice(0, 120);
  if (externalRef && String(externalRef).trim()) {
    const raw = `${String(source || '')}|${String(type || '')}|ref:${String(externalRef).trim()}`;
    return `ev_${crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24)}`;
  }
  const bucket60s = Math.floor(nowMs / 60_000);
  const raw = `${String(source || '')}|${String(type || '')}|${String(title || '').trim().toLowerCase()}|w:${bucket60s}`;
  return `ev_${crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24)}`;
}

/**
 * Barramento de eventos normalizados do Hub (Parte 2):
 * - Sanitiza payload e suggestedCommand ANTES de persistir ou devolver ao renderer
 * - Deduplicação por chave estável (não suprime eventos distintos sem externalRef/dedupKey)
 * - Auditoria persistida sem conteúdo sensível cru
 */
class HubEventBus {
  constructor({ storage = null, now = () => Date.now(), maxEvents = 300 } = {}) {
    this.storage = storage;
    this.now = now;
    this.maxEvents = maxEvents;
    this.filePath = storage ? path.join(storage.dir, 'hub-events.json') : null;
    this.auditPath = storage ? path.join(storage.dir, 'hub-events-audit.json') : null;
    if (storage && storage.dpapiProtectedPaths) {
      if (this.filePath) storage.dpapiProtectedPaths.add(this.filePath);
      if (this.auditPath) storage.dpapiProtectedPaths.add(this.auditPath);
    }
    this.events = this._load(this.filePath);
    this.audit = this._load(this.auditPath);
    this._ephemeralSuggestedCommands = new Map(); // Mantido apenas em memória, nunca gravado em disco
    this.listeners = new Set();
  }

  _load(fp) {
    if (!this.storage || !fp) return [];
    const raw = this.storage._readJson(fp, []);
    return Array.isArray(raw) ? raw : [];
  }

  _save() {
    if (!this.storage || !this.filePath) return;
    this.storage._writeJson(this.filePath, this.events);
  }

  _saveAudit() {
    if (!this.storage || !this.auditPath) return;
    this.storage._writeJson(this.auditPath, this.audit);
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

  getEphemeralSuggestedCommand(eventId) {
    return this._ephemeralSuggestedCommands.get(eventId) || null;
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
      title,
      externalRef: raw.externalRef,
      dedupKey: raw.dedupKey,
      nowMs
    });

    const existing = this.events.find((e) => e.dedupKey === dedupKey);
    if (existing) {
      return { ok: true, deduplicated: true, event: existing };
    }

    const priority = EVENT_PRIORITIES.has(raw.priority) ? raw.priority : 'info';
    const rawSummary = String(raw.safeSummary || raw.summary || title).slice(0, 280);
    const payloadStr = raw.payload ? JSON.stringify(raw.payload) : '';
    const detectedSensitive = containsSensitiveData(rawSummary) || containsSensitiveData(title) || containsSensitiveData(payloadStr);
    const sensitivity = EVENT_SENSITIVITIES.has(raw.sensitivity)
      ? (detectedSensitive ? 'sensitive' : raw.sensitivity)
      : (detectedSensitive ? 'sensitive' : 'personal');

    const retentionDays = Math.min(30, Math.max(1, Number(raw.retentionDays) || 7));
    const expiresAt = raw.expiresAt || new Date(nowMs + retentionDays * 86400_000).toISOString();

    const safePayload = sanitizePayloadForStorage(raw.payload);
    const safeSuggested = sanitizeSuggestedCommandForStorage(raw.suggestedCommand);
    const id = raw.id || crypto.randomUUID();

    if (raw.suggestedCommand && typeof raw.suggestedCommand === 'object') {
      this._ephemeralSuggestedCommands.set(id, raw.suggestedCommand);
    }

    const ev = {
      id,
      dedupKey,
      type,
      source,
      category: String(raw.category || type.split('.')[0] || 'general').slice(0, 40),
      accountId: raw.accountId ? String(raw.accountId).slice(0, 80) : null,
      occurredAt: raw.occurredAt || new Date(nowMs).toISOString(),
      receivedAt: new Date(nowMs).toISOString(),
      priority,
      title: maskSensitiveText(title),
      safeSummary: maskSensitiveText(rawSummary),
      payload: safePayload,
      externalRef: raw.externalRef ? String(raw.externalRef).slice(0, 160) : null,
      sensitivity,
      suggestedCommand: safeSuggested,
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
    this._saveAudit();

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
    this._saveAudit();
    return { ok: true, event: ev };
  }

  list({ limit = 30, priority = null, source = null } = {}) {
    this.pruneExpired();
    let res = [...this.events];
    if (priority) res = res.filter((e) => e.priority === priority);
    if (source) res = res.filter((e) => e.source === source);
    return res.slice(0, limit);
  }

  listClientSafe({ limit = 15 } = {}) {
    return this.list({ limit }).map(toClientSafeEvent);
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
  sanitizePayloadForStorage,
  sanitizeSuggestedCommandForStorage,
  toClientSafeEvent,
  computeStableDedupKey,
  HubEventBus
};
