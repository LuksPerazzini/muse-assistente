'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const EVENT_PRIORITIES = new Set(['urgent', 'important', 'info']);
const EVENT_SENSITIVITIES = new Set(['public', 'personal', 'sensitive']);

// Allowlist estrita de campos de payload permitidos em disco e metadados seguros.
// Qualquer campo fora desta lista (OTP, token, body, email, amount, texto livre, etc.) é descartado.
const SAFE_PAYLOAD_FIELDS = new Set([
  'kind',
  'count',
  'status',
  'category',
  'sourceType',
  'scheduledAt',
  'occurrenceKey',
  'updatedAt',
  'version',
  'priority',
  'actionLabel',
  'durationMin'
]);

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

function sanitizePayloadForStorage(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!SAFE_PAYLOAD_FIELDS.has(k)) continue;
    if (typeof v === 'string') {
      clean[k] = maskSensitiveText(v).slice(0, 120);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    }
  }
  return clean;
}

function sanitizeSuggestedCommandForStorage(cmd) {
  if (!cmd || typeof cmd !== 'object') return null;
  return {
    tool: String(cmd.tool || '').slice(0, 80),
    provider: cmd.provider ? String(cmd.provider).slice(0, 40) : null,
    hasParams: Boolean(cmd.params && typeof cmd.params === 'object') || Boolean(cmd.hasParams)
  };
}

function maskAccountLabel(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  return maskSensitiveText(clean).slice(0, 80);
}

function resanitizeStoredEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  return {
    ...ev,
    accountLabel: maskAccountLabel(ev.accountLabel),
    title: maskSensitiveText(ev.title || '').slice(0, 120),
    safeSummary: maskSensitiveText(ev.safeSummary || ev.summary || ev.title || '').slice(0, 280),
    payload: sanitizePayloadForStorage(ev.payload),
    suggestedCommand: sanitizeSuggestedCommandForStorage(ev.suggestedCommand)
  };
}

function toClientSafeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  return {
    id: ev.id,
    type: ev.type,
    source: ev.source,
    category: ev.category,
    accountLabel: maskAccountLabel(ev.accountLabel),
    priority: ev.priority,
    sensitivity: ev.sensitivity,
    title: maskSensitiveText(ev.title),
    safeSummary: maskSensitiveText(ev.safeSummary),
    payload: sanitizePayloadForStorage(ev.payload),
    occurredAt: ev.occurredAt,
    delivery: ev.delivery ? { ...ev.delivery } : {}
  };
}

/**
 * Chave de deduplicação:
 * - Se dedupKey for informado, usa identidade explícita.
 * - Se externalRef for informado, inclui também ocorrência/versão (occurrenceKey / scheduledAt / updatedAt / version)
 *   para NÃO suprimir lembretes recorrentes nem eventos de agenda reagendados.
 * - Se NÃO houver dedupKey nem externalRef, inclui título normalizado + ocorrência/janela curta de 60s.
 */
function computeStableDedupKey({
  source,
  type,
  title = '',
  externalRef = '',
  dedupKey = '',
  occurrenceKey = '',
  scheduledAt = '',
  updatedAt = '',
  version = '',
  nowMs = Date.now()
}) {
  if (dedupKey && String(dedupKey).trim()) return String(dedupKey).trim().slice(0, 120);
  const occToken = String(occurrenceKey || scheduledAt || updatedAt || version || '').trim();
  if (externalRef && String(externalRef).trim()) {
    const raw = `${String(source || '')}|${String(type || '')}|ref:${String(externalRef).trim()}${occToken ? `|occ:${occToken}` : ''}`;
    return `ev_${crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24)}`;
  }
  const bucket60s = Math.floor(nowMs / 60_000);
  const raw = `${String(source || '')}|${String(type || '')}|${String(title || '').trim().toLowerCase()}|${occToken ? `occ:${occToken}` : `w:${bucket60s}`}`;
  return `ev_${crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24)}`;
}

/**
 * Barramento de eventos normalizados do Hub (Parte 2):
 * - Sanitização por allowlist ANTES de persistir ou devolver ao renderer
 * - Re-sanitiza eventos/auditoria legados ao carregar do disco
 * - Deduplicação com ocorrência/versão (não suprime recorrentes nem reagendados)
 * - Mapa efêmero de comandos sugeridos com TTL + eviction
 */
class HubEventBus {
  constructor({ storage = null, now = () => Date.now(), maxEvents = 300, ephemeralTtlMs = 5 * 60 * 1000, maxEphemeral = 50 } = {}) {
    this.storage = storage;
    this.now = now;
    this.maxEvents = maxEvents;
    this.ephemeralTtlMs = ephemeralTtlMs;
    this.maxEphemeral = maxEphemeral;
    this.filePath = storage ? path.join(storage.dir, 'hub-events.json') : null;
    this.auditPath = storage ? path.join(storage.dir, 'hub-events-audit.json') : null;
    if (storage && storage.dpapiProtectedPaths) {
      if (this.filePath) storage.dpapiProtectedPaths.add(this.filePath);
      if (this.auditPath) storage.dpapiProtectedPaths.add(this.auditPath);
    }
    const rawEvents = this._load(this.filePath);
    this.events = rawEvents.map(resanitizeStoredEvent).filter(Boolean);
    if (JSON.stringify(rawEvents) !== JSON.stringify(this.events)) {
      this._save();
    }
    const rawAudit = this._load(this.auditPath);
    this.audit = rawAudit.map((entry) => (
      entry && typeof entry === 'object'
        ? { ...entry, reason: entry.reason ? maskSensitiveText(entry.reason).slice(0, 80) : entry.reason }
        : null
    )).filter(Boolean);
    if (JSON.stringify(rawAudit) !== JSON.stringify(this.audit)) {
      this._saveAudit();
    }
    this._ephemeralSuggestedCommands = new Map(); // eventId -> { command, expiresAt }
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

  _pruneEphemeral() {
    const nowMs = this.now();
    for (const [id, entry] of this._ephemeralSuggestedCommands.entries()) {
      if (!entry || entry.expiresAt <= nowMs) {
        this._ephemeralSuggestedCommands.delete(id);
      }
    }
    while (this._ephemeralSuggestedCommands.size > this.maxEphemeral) {
      const oldestKey = this._ephemeralSuggestedCommands.keys().next().value;
      this._ephemeralSuggestedCommands.delete(oldestKey);
    }
  }

  getEphemeralSuggestedCommand(eventId) {
    this._pruneEphemeral();
    const entry = this._ephemeralSuggestedCommands.get(eventId);
    return entry ? entry.command : null;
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
      occurrenceKey: raw.occurrenceKey || (raw.payload && raw.payload.occurrenceKey),
      scheduledAt: raw.scheduledAt || (raw.payload && raw.payload.scheduledAt),
      updatedAt: raw.updatedAt || (raw.payload && raw.payload.updatedAt),
      version: raw.version || (raw.payload && raw.payload.version),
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
      this._ephemeralSuggestedCommands.set(id, {
        command: raw.suggestedCommand,
        expiresAt: nowMs + this.ephemeralTtlMs
      });
      this._pruneEphemeral();
    }

    const ev = {
      id,
      dedupKey,
      type,
      source,
      category: String(raw.category || type.split('.')[0] || 'general').slice(0, 40),
      accountId: raw.accountId ? String(raw.accountId).slice(0, 80) : null,
      accountLabel: maskAccountLabel(raw.accountLabel),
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
      reason: maskSensitiveText(String(reason || '')).slice(0, 80),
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
  SAFE_PAYLOAD_FIELDS,
  maskSensitiveText,
  maskAccountLabel,
  containsSensitiveData,
  sanitizePayloadForStorage,
  sanitizeSuggestedCommandForStorage,
  resanitizeStoredEvent,
  toClientSafeEvent,
  computeStableDedupKey,
  HubEventBus
};
