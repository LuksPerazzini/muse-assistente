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
  async renewCommandLease(_commandId, _lease, _opts) { return { ok: false }; }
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
      if (existing && (existing.tool !== payload.tool || (payload.paramsHash && existing.paramsHash !== payload.paramsHash))) {
        return { ok: false, conflict: true, error: 'Chave de idempotência já utilizada para ferramenta ou parâmetros divergentes.' };
      }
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
    if (payload.tool === 'pwa.request_revision' && !payload._internalFromRevisionRpc) {
      return { ok: false, error: 'pwa.request_revision deve ser criada exclusivamente via requestApprovalRevision.' };
    }
    const ch = payload.sourceChannel || 'desktop';
    if (payload.tool === 'pwa.instruction' && ch !== 'pwa') {
      return { ok: false, error: 'pwa.instruction exige canal de origem pwa.' };
    }
    if (ch === 'pwa' && payload.tool !== 'pwa.instruction' && !payload._internalFromRevisionRpc) {
      return { ok: false, error: 'Canal PWA só pode submeter pwa.instruction via submitCommand.' };
    }
    if (this.idempotencyIndex.has(payload.idempotencyKey)) {
      const existing = this.commands.get(this.idempotencyIndex.get(payload.idempotencyKey));
      if (existing && (existing.tool !== payload.tool || (payload.paramsHash && existing.paramsHash !== payload.paramsHash))) {
        return { ok: false, conflict: true, error: 'Chave de idempotência já utilizada para ferramenta ou parâmetros divergentes.' };
      }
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
      channel: ch,
      metadata: { tool: payload.tool, status: initialStatus, requiresApproval: needsApproval }
    });

    return { ok: true, deduplicated: false, command: created.command, approval };
  }

  async requestApprovalRevision(approvalId, { params = {}, paramsHash = '', summary = '', idempotencyKey = '', channel = 'pwa', targetDeviceId = null, userId = this.userId } = {}) {
    if (channel !== 'pwa') return { ok: false, error: 'Revisão via PWA exige canal pwa.' };
    const app = this.approvals.get(approvalId);
    if (!app || app.userId !== userId || app.status !== 'pending') {
      return { ok: false, conflict: true, error: 'Aprovação não encontrada ou já decidida.' };
    }
    const cmd = this.commands.get(app.commandId);
    if (!cmd || cmd.userId !== userId || cmd.status !== 'awaiting_approval') {
      return { ok: false, conflict: true, error: 'Comando vinculado não está aguardando aprovação.' };
    }
    const targetId = cmd.targetDeviceId || targetDeviceId || null;
    if (cmd.targetDeviceId && targetDeviceId && targetDeviceId !== cmd.targetDeviceId) {
      return { ok: false, conflict: true, error: 'Dispositivo alvo diverge do desktop original.' };
    }
    const rev = await this.submitCommand({
      tool: 'pwa.request_revision',
      params,
      paramsHash,
      summary,
      sourceChannel: 'pwa',
      targetDeviceId: targetId,
      idempotencyKey,
      _internalFromRevisionRpc: true
    });
    if (!rev.ok || rev.deduplicated) return { ok: false, conflict: true, error: rev.error || 'Pedido de revisão duplicado.' };
    cmd.status = 'rejected';
    app.status = 'rejected';
    app.decidedChannel = 'pwa';
    app.decidedAt = new Date(this.now()).toISOString();
    return { ok: true, approvalId: app.id, revisionCommandId: rev.command.id, targetDeviceId: targetId, command: rev.command };
  }

  async decideApproval(approvalId, decision, { channel = 'desktop', userId = this.userId } = {}) {
    if (!['approved', 'rejected'].includes(decision)) return { ok: false, error: 'Decisão inválida.' };
    const rec = this.approvals.get(approvalId);
    if (!rec || rec.userId !== userId) return { ok: false, conflict: true, error: 'Aprovação não encontrada.' };
    if (rec.status !== 'pending') return { ok: false, conflict: true, error: 'Aprovação já decidida.' };

    const cmd = this.commands.get(rec.commandId);
    if (!cmd || cmd.userId !== userId || cmd.status !== 'awaiting_approval') {
      return { ok: false, conflict: true, error: 'Comando vinculado não está aguardando aprovação.' };
    }
    if (!rec.tool || !rec.paramsHash || rec.paramsHash.length < 32 || cmd.tool !== rec.tool || cmd.paramsHash !== rec.paramsHash) {
      return { ok: false, conflict: true, error: 'Registro legado ou inconsistente não pode ser aprovado.' };
    }

    const nowMs = this.now();
    const expMs = Date.parse(rec.expiresAt);
    const cmdExpMs = cmd.expiresAt ? Date.parse(cmd.expiresAt) : Infinity;
    if ((Number.isFinite(expMs) && expMs <= nowMs) || (Number.isFinite(cmdExpMs) && cmdExpMs <= nowMs)) {
      rec.status = 'expired';
      rec.decidedChannel = channel;
      rec.decidedAt = new Date(nowMs).toISOString();
      cmd.status = 'expired';
      await this.appendAudit({ commandId: rec.commandId, eventType: 'approval.expired', channel, metadata: { approvalId: rec.id } });
      return { ok: false, expired: true, error: 'Esta solicitação expirou e não pode mais ser aprovada.' };
    }

    cmd.status = decision;
    rec.status = decision;
    rec.decidedChannel = channel;
    rec.decidedAt = new Date(nowMs).toISOString();
    await this.appendAudit({
      commandId: rec.commandId,
      eventType: decision === 'approved' ? 'approval.approved' : 'approval.rejected',
      channel,
      metadata: { approvalId: rec.id, tool: cmd.tool }
    });
    return { ok: true, decision, approval: { ...rec } };
  }

  async claimCommand(commandId, { channel = 'desktop', expectedParamsHash = null, deviceId = null, userId = this.userId } = {}) {
    // Allowlist fechada idêntica à RPC hub_claim_command no Postgres (sem denylist!)
    const NO_APPROVAL_ALLOWLIST = new Set([
      'email.confirm_sent',
      'device.get_status',
      'device.search_docs',
      'pwa.instruction',
      'pwa.request_revision'
    ]);
    const RECLAIMABLE_IDEMPOTENT_ALLOWLIST = new Set([
      'device.get_status',
      'device.search_docs',
      'pwa.instruction',
      'pwa.request_revision'
    ]);
    const cmd = this.commands.get(commandId);
    if (!cmd || cmd.userId !== userId) return { ok: false, conflict: true, error: 'Comando não encontrado.' };
    // Checa target_device_id ANTES de mutar qualquer estado (inclusive unknown/expired)
    if (cmd.targetDeviceId && (!deviceId || cmd.targetDeviceId !== deviceId)) {
      return { ok: false, conflict: true, error: 'Dispositivo reclamante divergente do target_device_id.' };
    }
    const nowMs = this.now();
    // Reconciliação de running com lease expirado:
    // - Sensíveis ou não-reclaimáveis (inclui email.confirm_sent) -> unknown (sem reexecução!)
    // - Idempotentes seguros com expires_at também vencido (ex.: TTL == lease) -> expired (nunca preso em running!)
    // - Idempotentes seguros dentro do TTL -> reclaim seguro
    let isReclaim = false;
    if (cmd.status === 'running') {
      const leaseExpMs = cmd.leaseExpiresAt ? Date.parse(cmd.leaseExpiresAt) : NaN;
      if (!Number.isFinite(leaseExpMs) || leaseExpMs > nowMs) {
        return { ok: false, conflict: true, error: 'Comando em execução com lease ativo.' };
      }
      if (cmd.approvalConsumedAt || !RECLAIMABLE_IDEMPOTENT_ALLOWLIST.has(cmd.tool)) {
        cmd.status = 'unknown';
        cmd.executionLease = null;
        cmd.leaseExpiresAt = null;
        cmd.errorMessage = 'Lease expirado em comando sensível/não-reclaimável; marcado como unknown.';
        await this.appendAudit({ commandId: cmd.id, eventType: 'command.lease_expired_unknown', channel, actorDeviceId: deviceId || null, metadata: { tool: cmd.tool } });
        return { ok: false, unknown: true, error: 'Lease expirado em comando sensível/não-reclaimável; marcado como unknown.' };
      }
      if (cmd.expiresAt && Date.parse(cmd.expiresAt) <= nowMs) {
        cmd.status = 'expired';
        cmd.executionLease = null;
        cmd.leaseExpiresAt = null;
        await this.appendAudit({ commandId: cmd.id, eventType: 'command.expired', channel, actorDeviceId: deviceId || null, metadata: { tool: cmd.tool, fromRunning: true } });
        return { ok: false, expired: true, error: 'Comando em execução expirou (lease e TTL vencidos).' };
      }
      isReclaim = true;
    } else if (cmd.status === 'awaiting_approval' || !['pending', 'approved'].includes(cmd.status)) {
      return { ok: false, conflict: true, error: `Comando indisponível (${cmd.status}).` };
    }
    if (cmd.expiresAt && Date.parse(cmd.expiresAt) <= nowMs) {
      cmd.status = 'expired';
      await this.appendAudit({ commandId: cmd.id, eventType: 'command.expired', channel, metadata: { tool: cmd.tool } });
      return { ok: false, expired: true, error: 'Comando expirado.' };
    }
    if (expectedParamsHash && cmd.paramsHash !== expectedParamsHash) {
      return { ok: false, conflict: true, error: 'Parâmetros incompatíveis com a aprovação.' };
    }

    const relatedApprovals = Array.from(this.approvals.values()).filter((a) => a.commandId === cmd.id);
    if (cmd.status === 'pending' || isReclaim) {
      if (!NO_APPROVAL_ALLOWLIST.has(cmd.tool) || relatedApprovals.length > 0) {
        return { ok: false, conflict: true, error: 'Ferramenta fora da allowlist ou exige aprovação válida.' };
      }
    } else if (cmd.status === 'approved') {
      const validApproval = relatedApprovals.find(
        (a) =>
          a.userId === userId &&
          a.tool &&
          a.tool === cmd.tool &&
          a.paramsHash &&
          a.paramsHash.length >= 32 &&
          a.paramsHash === cmd.paramsHash &&
          a.status === 'approved' &&
          !a.consumedAt &&
          (!a.expiresAt || Date.parse(a.expiresAt) > nowMs)
      );
      if (!validApproval) {
        return { ok: false, conflict: true, error: 'Nenhuma aprovação válida e não consumida encontrada para este comando.' };
      }
    }

    const lease = crypto.randomUUID();
    const wasApproved = cmd.status === 'approved';
    cmd.status = 'running';
    cmd.executionLease = lease;
    cmd.leaseExpiresAt = new Date(nowMs + 5 * 60 * 1000).toISOString();
    cmd.claimedByDeviceId = deviceId || null;
    if (wasApproved) {
      cmd.approvalConsumedAt = new Date(nowMs).toISOString();
      for (const app of this.approvals.values()) {
        if (app.commandId === cmd.id && app.status === 'approved' && !app.consumedAt) {
          app.consumedAt = cmd.approvalConsumedAt;
          app.consumedBy = channel;
        }
      }
    }
    await this.appendAudit({
      commandId: cmd.id,
      eventType: isReclaim ? 'command.reclaimed' : 'command.claimed',
      channel,
      actorDeviceId: deviceId || null,
      metadata: { tool: cmd.tool, deviceId: deviceId || null }
    });
    return { ok: true, lease, reclaimed: isReclaim, command: { ...cmd } };
  }

  async renewCommandLease(commandId, lease, { channel = 'desktop', deviceId = null, userId = this.userId } = {}) {
    if (!['desktop', 'system'].includes(channel) || !commandId || !lease || !deviceId) {
      return { ok: false, error: 'Parâmetros inválidos para renovação de lease.' };
    }
    const cmd = this.commands.get(commandId);
    const nowMs = this.now();
    if (!cmd || cmd.userId !== userId || cmd.status !== 'running' || cmd.executionLease !== lease) {
      return { ok: false, conflict: true, error: 'Lease inválido.' };
    }
    if (cmd.claimedByDeviceId !== deviceId) {
      return { ok: false, conflict: true, error: 'Dispositivo divergente.' };
    }
    if (cmd.leaseExpiresAt && Date.parse(cmd.leaseExpiresAt) <= nowMs) {
      return { ok: false, conflict: true, error: 'Lease expirado.' };
    }
    cmd.leaseExpiresAt = new Date(nowMs + 5 * 60 * 1000).toISOString();
    return { ok: true, leaseExpiresAt: cmd.leaseExpiresAt };
  }

  async finishCommand(commandId, lease, { status, result = null, errorMessage = null, channel = 'desktop', deviceId = null, userId = this.userId } = {}) {
    if (!['desktop', 'system'].includes(channel)) {
      return { ok: false, error: 'Somente o executor desktop/system pode finalizar comandos.' };
    }
    if (!['completed', 'failed', 'unknown'].includes(status) || !lease) return { ok: false, error: 'Parâmetros inválidos.' };
    const cmd = this.commands.get(commandId);
    if (!cmd || cmd.userId !== userId) {
      return { ok: false, conflict: true, error: 'Lease inválido ou comando já finalizado.' };
    }
    const SAFE_ORPHAN_TOOLS = new Set(['email.confirm_sent', 'device.get_status', 'device.search_docs']);
    const deviceMatches = (c) => (
      (c.claimedByDeviceId && deviceId && c.claimedByDeviceId === deviceId) ||
      (!c.claimedByDeviceId && !deviceId && !c.targetDeviceId && SAFE_ORPHAN_TOOLS.has(c.tool))
    );
    // Idempotente em retry de rede para mesmo lease finalizador + status terminal + dispositivo consistente (inclui par nulo em tools seguras/órfãs)
    if (
      cmd.status === status &&
      ['completed', 'failed', 'unknown'].includes(cmd.status) &&
      cmd.lastFinishedLease === lease &&
      deviceMatches(cmd)
    ) {
      return { ok: true, idempotent: true, command: { ...cmd } };
    }
    if (cmd.status !== 'running' || cmd.executionLease !== lease) {
      return { ok: false, conflict: true, error: 'Lease inválido ou comando já finalizado.' };
    }
    if (cmd.claimedByDeviceId && cmd.claimedByDeviceId !== deviceId) {
      return { ok: false, conflict: true, error: 'Dispositivo finalizador divergente do reclamante.' };
    }
    const nowMs = this.now();
    if (cmd.leaseExpiresAt && Date.parse(cmd.leaseExpiresAt) <= nowMs && status !== 'unknown') {
      return { ok: false, conflict: true, leaseExpired: true, error: 'Lease expirado; finalize como unknown.' };
    }
    if (cmd.leaseExpiresAt && Date.parse(cmd.leaseExpiresAt) <= nowMs && status === 'unknown' && !deviceMatches(cmd)) {
      return { ok: false, conflict: true, error: 'Dispositivo divergente para finalizar como unknown.' };
    }
    cmd.status = status;
    cmd.result = result;
    cmd.errorMessage = errorMessage;
    cmd.lastFinishedLease = lease;
    cmd.executionLease = null;
    cmd.leaseExpiresAt = null;
    if (status === 'completed') cmd.executedAt = new Date(nowMs).toISOString();
    cmd.updatedAt = new Date(nowMs).toISOString();
    await this.appendAudit({
      commandId: cmd.id,
      eventType: status === 'completed' ? 'command.completed' : (status === 'unknown' ? 'command.unknown' : 'command.failed'),
      channel,
      actorDeviceId: deviceId || null,
      metadata: { tool: cmd.tool, outcome: status, deviceId: deviceId || null }
    });
    return { ok: true, idempotent: false, command: { ...cmd } };
  }

  async consumeBrokerApproval({ userId, approvalId, provider, tool, paramsHash }) {
    const rec = this.approvals.get(approvalId);
    const nowMs = this.now();
    if (
      !rec ||
      rec.userId !== userId ||
      rec.provider !== provider ||
      !rec.tool ||
      rec.tool !== tool ||
      !rec.paramsHash ||
      rec.paramsHash.length < 32 ||
      rec.paramsHash !== paramsHash ||
      rec.status !== 'approved' ||
      rec.consumedAt ||
      (rec.expiresAt && Date.parse(rec.expiresAt) <= nowMs)
    ) {
      return { ok: false, error: 'Aprovação inválida, expirada, já utilizada ou incompatível.' };
    }
    const cmd = this.commands.get(rec.commandId);
    if (
      !cmd ||
      cmd.userId !== userId ||
      cmd.status !== 'approved' ||
      cmd.tool !== tool ||
      !cmd.paramsHash ||
      cmd.paramsHash.length < 32 ||
      cmd.paramsHash !== paramsHash ||
      (cmd.expiresAt && Date.parse(cmd.expiresAt) <= nowMs)
    ) {
      return { ok: false, error: 'Comando vinculado não está em estado aprovado válido.' };
    }

    const lease = crypto.randomUUID();
    rec.consumedAt = new Date(nowMs).toISOString();
    rec.consumedBy = 'oauth-broker';
    cmd.approvalConsumedAt = rec.consumedAt;
    cmd.status = 'running';
    cmd.executionLease = lease;
    await this.appendAudit({
      commandId: rec.commandId,
      eventType: 'broker.execution_started',
      channel: 'system',
      metadata: { provider, tool, approvalId: rec.id }
    });
    return { ok: true, approvalId: rec.id, commandId: rec.commandId, lease };
  }

  async finalizeBrokerCommand({ userId, commandId, lease, outcome, errorMessage = null }) {
    if (!['completed', 'failed', 'unknown'].includes(outcome) || !lease) {
      return { ok: false, error: 'Parâmetros inválidos.' };
    }
    const cmd = this.commands.get(commandId);
    if (!cmd || cmd.userId !== userId || cmd.status !== 'running' || cmd.executionLease !== lease) {
      return { ok: false, conflict: true, error: 'Lease inválido ou comando já finalizado.' };
    }
    cmd.status = outcome;
    cmd.errorMessage = errorMessage;
    cmd.executionLease = null;
    if (outcome === 'completed') cmd.executedAt = new Date(this.now()).toISOString();
    cmd.updatedAt = new Date(this.now()).toISOString();
    await this.appendAudit({
      commandId: cmd.id,
      eventType: outcome === 'completed'
        ? 'broker.execution_succeeded'
        : (outcome === 'unknown' ? 'broker.execution_unknown' : 'broker.execution_failed'),
      channel: 'system',
      metadata: { tool: cmd.tool, outcome }
    });
    return { ok: true, status: cmd.status };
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
