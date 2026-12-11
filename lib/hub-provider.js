'use strict';

const crypto = require('node:crypto');

/**
 * Contrato abstrato do provedor de dados do Hub (Fase 1).
 * Permite trocar Supabase por Firebase/GCP no futuro sem reescrever
 * CommandEngine, canais ou UI.
 */
class HubProvider {
  isReady() { return false; }
  async registerDevice(_info) { throw new Error('Not implemented'); }
  async heartbeat(_deviceKey) { throw new Error('Not implemented'); }
  async getCommandById(_id) { throw new Error('Not implemented'); }
  async getCommandByIdempotencyKey(_key) { throw new Error('Not implemented'); }
  async createCommand(_payload) { throw new Error('Not implemented'); }
  async updateCommand(_id, _patch) { throw new Error('Not implemented'); }
  async listCommands(_opts) { throw new Error('Not implemented'); }
  async createApproval(_payload) { throw new Error('Not implemented'); }
  async getApprovalById(_id) { throw new Error('Not implemented'); }
  async updateApproval(_id, _patch) { throw new Error('Not implemented'); }
  async listPendingApprovals(_limit) { throw new Error('Not implemented'); }
  async appendAudit(_entry) { throw new Error('Not implemented'); }
  async listAudit(_limit) { throw new Error('Not implemented'); }
  async createNotification(_payload) { throw new Error('Not implemented'); }
  async listNotifications(_limit) { throw new Error('Not implemented'); }
  async markNotificationRead(_id) { throw new Error('Not implemented'); }
}

/**
 * Implementação em memória para testes automatizados e modo offline/fallback.
 */
class InMemoryHubProvider extends HubProvider {
  constructor() {
    super();
    this.devices = new Map();
    this.commands = new Map();
    this.idempotencyIndex = new Map();
    this.approvals = new Map();
    this.audit = [];
    this.notifications = [];
  }

  isReady() {
    return true;
  }

  async registerDevice({ deviceKey, name, platform = 'win32', capabilities = [] }) {
    const now = new Date().toISOString();
    const existing = this.devices.get(deviceKey);
    const rec = {
      id: existing ? existing.id : crypto.randomUUID(),
      deviceKey,
      name,
      platform,
      capabilities,
      status: 'online',
      lastSeenAt: now,
      updatedAt: now
    };
    this.devices.set(deviceKey, rec);
    return { ok: true, device: rec };
  }

  async heartbeat(deviceKey) {
    const rec = this.devices.get(deviceKey);
    if (!rec) return { ok: false, error: 'Dispositivo não registrado.' };
    rec.lastSeenAt = new Date().toISOString();
    rec.status = 'online';
    return { ok: true, device: rec };
  }

  async markDeviceOffline(deviceKey) {
    const rec = this.devices.get(deviceKey);
    if (!rec) return { ok: false };
    rec.status = 'offline';
    return { ok: true, device: rec };
  }

  async getCommandById(id) {
    return this.commands.get(id) || null;
  }

  async getCommandByIdempotencyKey(key) {
    const id = this.idempotencyIndex.get(key);
    return id ? (this.commands.get(id) || null) : null;
  }

  async createCommand(payload) {
    if (this.idempotencyIndex.has(payload.idempotencyKey)) {
      const existing = this.commands.get(this.idempotencyIndex.get(payload.idempotencyKey));
      return { ok: true, deduplicated: true, command: existing };
    }
    const now = new Date().toISOString();
    const cmd = {
      id: crypto.randomUUID(),
      tool: payload.tool,
      params: payload.params || {},
      summary: payload.summary || '',
      sourceChannel: payload.sourceChannel || 'desktop',
      targetDeviceId: payload.targetDeviceId || null,
      status: payload.status || 'pending',
      idempotencyKey: payload.idempotencyKey,
      result: null,
      errorMessage: null,
      expiresAt: payload.expiresAt || null,
      executedAt: null,
      createdAt: now,
      updatedAt: now
    };
    this.commands.set(cmd.id, cmd);
    this.idempotencyIndex.set(cmd.idempotencyKey, cmd.id);
    return { ok: true, deduplicated: false, command: cmd };
  }

  async updateCommand(id, patch) {
    const cmd = this.commands.get(id);
    if (!cmd) return { ok: false, error: 'Comando não encontrado.' };
    Object.assign(cmd, patch, { updatedAt: new Date().toISOString() });
    return { ok: true, command: cmd };
  }

  async listCommands({ status = null, limit = 30 } = {}) {
    let arr = Array.from(this.commands.values());
    if (status) arr = arr.filter((c) => c.status === status);
    arr.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return arr.slice(0, limit);
  }

  async createApproval({ commandId, summary, riskLevel = 'medium', expiresAt }) {
    const rec = {
      id: crypto.randomUUID(),
      commandId,
      summary,
      riskLevel,
      status: 'pending',
      decidedChannel: null,
      decidedAt: null,
      expiresAt,
      createdAt: new Date().toISOString()
    };
    this.approvals.set(rec.id, rec);
    return { ok: true, approval: rec };
  }

  async getApprovalById(id) {
    return this.approvals.get(id) || null;
  }

  async updateApproval(id, patch) {
    const rec = this.approvals.get(id);
    if (!rec) return { ok: false, error: 'Aprovação não encontrada.' };
    Object.assign(rec, patch);
    return { ok: true, approval: rec };
  }

  async listPendingApprovals(limit = 30) {
    return Array.from(this.approvals.values())
      .filter((a) => a.status === 'pending')
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit);
  }

  async appendAudit({ commandId = null, eventType, channel = 'desktop', actorDeviceId = null, metadata = {} }) {
    const rec = {
      id: crypto.randomUUID(),
      commandId,
      eventType,
      channel,
      actorDeviceId,
      metadata,
      createdAt: new Date().toISOString()
    };
    this.audit.unshift(rec);
    if (this.audit.length > 200) this.audit.length = 200;
    return { ok: true, entry: rec };
  }

  async listAudit(limit = 30) {
    return this.audit.slice(0, limit);
  }

  async createNotification({ kind = 'system', title = '', body = '', relatedCommandId = null }) {
    const rec = {
      id: crypto.randomUUID(),
      kind,
      title,
      body,
      relatedCommandId,
      channelsDelivered: [],
      readAt: null,
      createdAt: new Date().toISOString()
    };
    this.notifications.unshift(rec);
    return { ok: true, notification: rec };
  }

  async listNotifications(limit = 30) {
    return this.notifications.slice(0, limit);
  }

  async markNotificationRead(id) {
    const rec = this.notifications.find((n) => n.id === id);
    if (!rec) return { ok: false, error: 'Notificação não encontrada.' };
    rec.readAt = new Date().toISOString();
    return { ok: true, notification: rec };
  }
}

module.exports = {
  HubProvider,
  InMemoryHubProvider
};
