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
  async submitCommand(_payload) { throw new Error('Not implemented'); }
  async decideApproval(_approvalId, _decision, _opts) { throw new Error('Not implemented'); }
  async claimCommand(_commandId, _opts) { throw new Error('Not implemented'); }
  async finishCommand(_commandId, _lease, _opts) { throw new Error('Not implemented'); }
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
  constructor({ userId = 'local-user', now = () => Date.now() } = {}) {
    super();
    this.userId = userId;
    this.now = now;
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
    const now = new Date(this.now()).toISOString();
    const cmd = {
      id: crypto.randomUUID(),
      userId: this.userId,
      tool: payload.tool,
      params: payload.params || {},
      paramsHash: payload.paramsHash || '',
      summary: payload.summary || '',
      sourceChannel: payload.sourceChannel || 'desktop',
      targetDeviceId: payload.targetDeviceId || null,
      status: payload.status || 'pending',
      idempotencyKey: payload.idempotencyKey,
      executionLease: null,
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

  async submitCommand(payload) {
    if (this.idempotencyIndex.has(payload.idempotencyKey)) {
      const existing = this.commands.get(this.idempotencyIndex.get(payload.idempotencyKey));
      return { ok: true, deduplicated: true, command: existing };
    }
    const needsApproval = Boolean(payload.requiresApproval || payload.forceApproval);
    const initialStatus = needsApproval ? 'awaiting_approval' : 'pending';
    const created = await this.createCommand({
      ...payload,
      status: initialStatus
    });
    if (!created.ok || created.deduplicated) return created;

    let approval = null;
    if (needsApproval) {
      const appRes = await this.createApproval({
        commandId: created.command.id,
        summary: payload.summary || '',
        riskLevel: payload.riskLevel || 'medium',
        tool: payload.tool,
        provider: payload.provider || null,
        paramsHash: payload.paramsHash || '',
        expiresAt: payload.expiresAt
      });
      approval = appRes.approval;
    }

    await this.appendAudit({
      commandId: created.command.id,
      eventType: 'command.created',
      channel: payload.sourceChannel || 'desktop',
      metadata: { tool: payload.tool, status: initialStatus, requiresApproval: needsApproval }
    });

    return { ok: true, deduplicated: false, command: created.command, approval };
  }

  async decideApproval(approvalId, decision, { channel = 'desktop', userId = this.userId } = {}) {
    if (!['approved', 'rejected'].includes(decision)) return { ok: false, error: 'Decisão inválida.' };
    const rec = this.approvals.get(approvalId);
    if (!rec || rec.userId !== userId) return { ok: false, conflict: true, error: 'Aprovação não encontrada.' };
    if (rec.status !== 'pending') return { ok: false, conflict: true, error: 'Aprovação já decidida.' };

    const nowMs = this.now();
    const expMs = Date.parse(rec.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      rec.status = 'expired';
      rec.decidedChannel = channel;
      rec.decidedAt = new Date(nowMs).toISOString();
      const cmd = this.commands.get(rec.commandId);
      if (cmd && cmd.status === 'awaiting_approval') cmd.status = 'expired';
      await this.appendAudit({ commandId: rec.commandId, eventType: 'approval.expired', channel, metadata: { approvalId: rec.id } });
      return { ok: false, expired: true, error: 'Esta solicitação expirou e não pode mais ser aprovada.' };
    }

    rec.status = decision;
    rec.decidedChannel = channel;
    rec.decidedAt = new Date(nowMs).toISOString();
    const cmd = this.commands.get(rec.commandId);
    if (cmd && cmd.status === 'awaiting_approval') cmd.status = decision;
    await this.appendAudit({
      commandId: rec.commandId,
      eventType: decision === 'approved' ? 'approval.approved' : 'approval.rejected',
      channel,
      metadata: { approvalId: rec.id }
    });
    return { ok: true, decision, approval: { ...rec } };
  }

  async claimCommand(commandId, { channel = 'desktop', expectedParamsHash = null, userId = this.userId } = {}) {
    const SENSITIVE_TOOLS = new Set([
      'tasks.bulk_apply', 'email.send_draft', 'credentials.rotate',
      'gmail.send_mail', 'gcal.create_event', 'outlook.create_event',
      'tasks.delegate', 'device.open_outlook_draft'
    ]);
    const cmd = this.commands.get(commandId);
    if (!cmd || cmd.userId !== userId) return { ok: false, conflict: true, error: 'Comando não encontrado.' };
    if (cmd.status === 'awaiting_approval' || !['pending', 'approved'].includes(cmd.status)) {
      return { ok: false, conflict: true, error: `Comando indisponível (${cmd.status}).` };
    }
    const nowMs = this.now();
    if (cmd.expiresAt && Date.parse(cmd.expiresAt) <= nowMs) {
      cmd.status = 'expired';
      await this.appendAudit({ commandId: cmd.id, eventType: 'command.expired', channel, metadata: { tool: cmd.tool } });
      return { ok: false, expired: true, error: 'Comando expirado.' };
    }
    if (expectedParamsHash && cmd.paramsHash !== expectedParamsHash) {
      return { ok: false, conflict: true, error: 'Parâmetros incompatíveis com a aprovação.' };
    }

    const relatedApprovals = Array.from(this.approvals.values()).filter((a) => a.commandId === cmd.id);
    if (cmd.status === 'pending') {
      if (SENSITIVE_TOOLS.has(cmd.tool) || relatedApprovals.length > 0) {
        return { ok: false, conflict: true, error: 'Comando sensível exige aprovação válida antes do claim.' };
      }
    } else if (cmd.status === 'approved') {
      const validApproval = relatedApprovals.find(
        (a) => a.userId === userId && a.status === 'approved' && !a.consumedAt && (!a.expiresAt || Date.parse(a.expiresAt) > nowMs)
      );
      if (!validApproval) {
        return { ok: false, conflict: true, error: 'Nenhuma aprovação válida e não consumida encontrada para este comando.' };
      }
    }

    const lease = crypto.randomUUID();
    const wasApproved = cmd.status === 'approved';
    cmd.status = 'running';
    cmd.executionLease = lease;
    if (wasApproved) {
      cmd.approvalConsumedAt = new Date(nowMs).toISOString();
      for (const app of this.approvals.values()) {
        if (app.commandId === cmd.id && app.status === 'approved' && !app.consumedAt) {
          app.consumedAt = cmd.approvalConsumedAt;
          app.consumedBy = channel;
        }
      }
    }
    await this.appendAudit({ commandId: cmd.id, eventType: 'command.claimed', channel, metadata: { tool: cmd.tool } });
    return { ok: true, lease, command: { ...cmd } };
  }

  async finishCommand(commandId, lease, { status, result = null, errorMessage = null, channel = 'desktop', userId = this.userId } = {}) {
    if (!['completed', 'failed'].includes(status) || !lease) return { ok: false, error: 'Parâmetros inválidos.' };
    const cmd = this.commands.get(commandId);
    if (!cmd || cmd.userId !== userId || cmd.status !== 'running' || cmd.executionLease !== lease) {
      return { ok: false, conflict: true, error: 'Lease inválido ou comando já finalizado.' };
    }
    cmd.status = status;
    cmd.result = result;
    cmd.errorMessage = errorMessage;
    cmd.executionLease = null;
    if (status === 'completed') cmd.executedAt = new Date(this.now()).toISOString();
    cmd.updatedAt = new Date(this.now()).toISOString();
    await this.appendAudit({
      commandId: cmd.id,
      eventType: status === 'completed' ? 'command.completed' : 'command.failed',
      channel,
      metadata: { tool: cmd.tool, ok: status === 'completed' }
    });
    return { ok: true, command: { ...cmd } };
  }

  async consumeBrokerApproval({ userId, approvalId, provider, tool, paramsHash }) {
    const rec = this.approvals.get(approvalId);
    const nowMs = this.now();
    if (
      !rec ||
      rec.userId !== userId ||
      rec.provider !== provider ||
      rec.tool !== tool ||
      rec.paramsHash !== paramsHash ||
      rec.status !== 'approved' ||
      rec.consumedAt ||
      (rec.expiresAt && Date.parse(rec.expiresAt) <= nowMs)
    ) {
      return { ok: false, error: 'Aprovação inválida, expirada, já utilizada ou incompatível.' };
    }
    rec.consumedAt = new Date(nowMs).toISOString();
    rec.consumedBy = 'oauth-broker';
    const cmd = this.commands.get(rec.commandId);
    if (cmd && ['approved', 'running'].includes(cmd.status)) {
      cmd.approvalConsumedAt = rec.consumedAt;
      cmd.status = 'completed';
      cmd.executedAt = rec.consumedAt;
    }
    await this.appendAudit({
      commandId: rec.commandId,
      eventType: 'broker.approval_consumed',
      channel: 'system',
      metadata: { provider, tool, approvalId: rec.id }
    });
    return { ok: true, approvalId: rec.id, commandId: rec.commandId };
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

  async createApproval({ commandId, summary, riskLevel = 'medium', tool = '', provider = null, paramsHash = '', expiresAt }) {
    const rec = {
      id: crypto.randomUUID(),
      userId: this.userId,
      commandId,
      summary,
      riskLevel,
      tool,
      provider,
      paramsHash,
      status: 'pending',
      consumedAt: null,
      consumedBy: null,
      decidedChannel: null,
      decidedAt: null,
      expiresAt,
      createdAt: new Date(this.now()).toISOString()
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
