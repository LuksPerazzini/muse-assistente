'use strict';

const { HubProvider } = require('./hub-provider.js');
const { deriveApprovalDisplaySummary } = require('./command-engine.js');

function isMissingTableError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    code === '42P01' ||
    code === '42883' ||
    code === '42703' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    code === 'PGRST204' ||
    /relation .* does not exist/i.test(msg) ||
    /function .* does not exist/i.test(msg) ||
    /column .* does not exist/i.test(msg) ||
    /Could not find the (table|function)/i.test(msg) ||
    /Could not find the .* column/i.test(msg)
  );
}

function isUniqueViolation(err) {
  return Boolean(err && String(err.code || '') === '23505');
}

/**
 * Implementação Supabase do HubProvider (Fase 1).
 * Cifra params, summary, result, title e body com o mesmo E2EE do MuseSupabaseSync.
 * Degrada graciosamente se a migração SQL da Fase 1 ainda não tiver sido aplicada no Supabase.
 */
class SupabaseHubProvider extends HubProvider {
  constructor(sync) {
    super();
    this.sync = sync;
    this.schemaPending = false;
  }

  isReady() {
    return Boolean(this.sync && this.sync.supabase && this.sync.user && this.sync.e2eeKey);
  }

  _encJson(obj) {
    if (obj === null || obj === undefined) return '';
    return this.sync._encrypt(JSON.stringify(obj));
  }

  _decJson(raw, fallback = null) {
    if (!raw) return fallback;
    try {
      const txt = this.sync._decrypt(raw);
      return JSON.parse(txt);
    } catch {
      return fallback;
    }
  }

  _encText(txt) {
    if (!txt) return '';
    return this.sync._encrypt(String(txt));
  }

  _decText(raw) {
    if (!raw) return '';
    try {
      return this.sync._decrypt(raw);
    } catch {
      return '[conteúdo cifrado indisponível]';
    }
  }

  _mapCommandRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tool: row.tool,
      params: this._decJson(row.params_enc, {}),
      paramsHash: row.params_hash || '',
      summary: this._decText(row.summary_enc),
      sourceChannel: row.source_channel,
      targetDeviceId: row.target_device_id || null,
      status: row.status,
      idempotencyKey: row.idempotency_key,
      result: this._decJson(row.result_enc, null),
      errorMessage: row.error_message || null,
      expiresAt: row.expires_at || null,
      leaseExpiresAt: row.lease_expires_at || null,
      claimedByDeviceId: row.claimed_by_device_id || null,
      executedAt: row.executed_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  _mapApprovalRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      commandId: row.command_id,
      summary: this._decText(row.summary_enc),
      riskLevel: row.risk_level,
      tool: row.tool || '',
      provider: row.provider || null,
      paramsHash: row.params_hash || '',
      status: row.status,
      consumedAt: row.consumed_at || null,
      decidedChannel: row.decided_channel || null,
      decidedAt: row.decided_at || null,
      expiresAt: row.expires_at,
      createdAt: row.created_at
    };
  }

  _handleErr(err) {
    if (isMissingTableError(err)) {
      this.schemaPending = true;
      return {
        ok: false,
        schemaPending: true,
        error: 'Migração SQL da Fase 1 (Hub de Comandos) ainda não aplicada no Supabase.'
      };
    }
    return { ok: false, error: String((err && err.message) || 'Erro no Hub Supabase.') };
  }

  async registerDevice({ deviceKey, name, platform = 'win32', capabilities = [], deviceType = 'desktop' }) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const cleanKey = String(deviceKey).slice(0, 120);
    // Consulta prévia somente leitura para não reenviar seed divergente quando o dispositivo já possui e2ee_check_enc (write-once)
    let seedEnc = this._encText('muse-e2ee-v2-seed');
    let seedColumnMissing = false;
    try {
      const existingQ = this.sync.supabase.from('devices');
      if (existingQ && typeof existingQ.select === 'function') {
        const sel = await existingQ
          .select('e2ee_check_enc')
          .eq('user_id', this.sync.user.id)
          .eq('device_key', cleanKey)
          .maybeSingle();
        if (sel && sel.error && isMissingTableError(sel.error)) {
          seedColumnMissing = true;
        } else if (sel && sel.data && sel.data.e2ee_check_enc) {
          seedEnc = null;
        }
      }
    } catch {
      // prossegue para RPC que é a fonte de verdade no servidor
    }

    let { data, error } = seedColumnMissing
      ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'e2ee_check_enc' column of 'devices' in the schema cache" } }
      : await this.sync.supabase.rpc('hub_register_device', {
          p_device_key: cleanKey,
          p_name: String(name || 'PC Windows').slice(0, 120),
          p_platform: String(platform || 'win32').slice(0, 32),
          p_device_type: String(deviceType || 'desktop'),
          p_capabilities: Array.isArray(capabilities) ? capabilities : [],
          p_e2ee_check_enc: seedEnc
        });
    if (error && isMissingTableError(error)) {
      // Compatibilidade transitória pré-20261221 (somente registro não-sensível de dispositivo; nunca reabre escrita em commands/approvals/audit_log)
      const now = new Date().toISOString();
      const leg = await this.sync.supabase
        .from('devices')
        .upsert({
          user_id: this.sync.user.id,
          device_key: cleanKey,
          name: String(name || 'PC Windows').slice(0, 120),
          platform: String(platform || 'win32').slice(0, 32),
          capabilities: Array.isArray(capabilities) ? capabilities : [],
          status: 'online',
          last_seen_at: now
        }, { onConflict: 'user_id,device_key' })
        .select()
        .single();
      if (leg.error) return this._handleErr(leg.error);
      this.schemaPending = true;
      return { ok: true, legacyCompat: true, e2eeSeedUnavailable: true, device: leg.data };
    }
    if (error) return this._handleErr(error);
    if (!data || !data.ok) {
      return {
        ok: false,
        conflict: Boolean(data && data.conflict),
        seedConflict: Boolean(data && data.seedConflict),
        error: (data && data.error) || 'Falha ao registrar dispositivo.'
      };
    }
    this.schemaPending = false;
    return { ok: true, created: Boolean(data.created), device: data.device };
  }

  async heartbeat(deviceKey) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const { data, error } = await this.sync.supabase.rpc('hub_device_heartbeat', {
      p_device_key: String(deviceKey).slice(0, 120)
    });
    if (error && isMissingTableError(error)) {
      const leg = await this.sync.supabase
        .from('devices')
        .update({ status: 'online', last_seen_at: new Date().toISOString() })
        .eq('user_id', this.sync.user.id)
        .eq('device_key', deviceKey)
        .select()
        .maybeSingle();
      if (leg.error) return this._handleErr(leg.error);
      return { ok: true, legacyCompat: true, device: leg.data };
    }
    if (error) return this._handleErr(error);
    if (!data || !data.ok) return { ok: false, error: (data && data.error) || 'Falha no heartbeat do dispositivo.' };
    return { ok: true, device: data.device };
  }

  async markDeviceOffline(deviceKey) {
    if (!this.isReady()) return { ok: false };
    const { data, error } = await this.sync.supabase.rpc('hub_mark_device_offline', {
      p_device_key: String(deviceKey).slice(0, 120)
    });
    if (error && isMissingTableError(error)) {
      const leg = await this.sync.supabase
        .from('devices')
        .update({ status: 'offline' })
        .eq('user_id', this.sync.user.id)
        .eq('device_key', deviceKey);
      if (leg.error) return this._handleErr(leg.error);
      return { ok: true, legacyCompat: true };
    }
    if (error) return this._handleErr(error);
    return { ok: Boolean(data && data.ok) };
  }

  async getCommandById(id) {
    if (!this.isReady()) return null;
    const { data, error } = await this.sync.supabase
      .from('commands')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .eq('id', id)
      .maybeSingle();
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return null;
    }
    return this._mapCommandRow(data);
  }

  async getCommandByIdempotencyKey(key) {
    if (!this.isReady()) return null;
    const { data, error } = await this.sync.supabase
      .from('commands')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .eq('idempotency_key', key)
      .maybeSingle();
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return null;
    }
    return this._mapCommandRow(data);
  }

  async submitCommand(payload) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const { data, error } = await this.sync.supabase.rpc('hub_submit_command', {
      p_tool: payload.tool,
      p_params_enc: this._encJson(payload.params || {}),
      p_params_hash: payload.paramsHash || '',
      p_summary_enc: this._encText(payload.summary || ''),
      p_source_channel: payload.sourceChannel || 'desktop',
      p_target_device_id: payload.targetDeviceId || null,
      p_idempotency_key: payload.idempotencyKey,
      p_expires_at: payload.expiresAt || null,
      p_provider: payload.provider || null,
      p_force_approval: Boolean(payload.forceApproval)
    });
    if (error) return this._handleErr(error);
    if (!data || !data.ok) return { ok: false, error: (data && data.error) || 'Falha ao criar comando.' };
    this.schemaPending = false;
    return {
      ok: true,
      deduplicated: Boolean(data.deduplicated),
      command: this._mapCommandRow(data.command),
      approval: data.approval ? this._mapApprovalRow(data.approval) : null
    };
  }

  async decideApproval(approvalId, decision, { channel = 'desktop' } = {}) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const { data, error } = await this.sync.supabase.rpc('hub_decide_approval', {
      p_approval_id: approvalId,
      p_decision: decision,
      p_channel: channel
    });
    if (error) return this._handleErr(error);
    if (!data || !data.ok) {
      return {
        ok: false,
        expired: Boolean(data && data.expired),
        conflict: Boolean(data && data.conflict),
        error: (data && data.error) || 'Não foi possível decidir aprovação.'
      };
    }
    return {
      ok: true,
      decision: data.decision,
      approval: this._mapApprovalRow(data.approval)
    };
  }

  async claimCommand(commandId, { channel = 'desktop', expectedParamsHash = null, deviceId = null } = {}) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const rpcArgs = {
      p_command_id: commandId,
      p_channel: channel,
      p_expected_params_hash: expectedParamsHash,
      p_device_id: deviceId || null
    };
    let { data, error } = await this.sync.supabase.rpc('hub_claim_command', rpcArgs);
    // Compatibilidade transitória contra banco 20261214 (3 args): tenta 3 args e ainda passa p_expected_params_hash
    if (error && isMissingTableError(error)) {
      const retry = await this.sync.supabase.rpc('hub_claim_command', {
        p_command_id: commandId,
        p_channel: channel,
        p_expected_params_hash: expectedParamsHash
      });
      data = retry.data;
      error = retry.error;
    }
    if (error) return this._handleErr(error);
    if (!data || !data.ok) {
      return {
        ok: false,
        expired: Boolean(data && data.expired),
        unknown: Boolean(data && data.unknown),
        conflict: Boolean(data && data.conflict),
        error: (data && data.error) || 'Não foi possível iniciar comando.'
      };
    }
    return {
      ok: true,
      lease: data.lease,
      reclaimed: Boolean(data.reclaimed),
      command: this._mapCommandRow(data.command)
    };
  }

  async renewCommandLease(commandId, lease, { channel = 'desktop', deviceId = null } = {}) {
    if (!this.isReady() || !commandId || !lease || !deviceId) return { ok: false };
    const { data, error } = await this.sync.supabase.rpc('hub_renew_command_lease', {
      p_command_id: commandId,
      p_lease: lease,
      p_device_id: deviceId,
      p_channel: channel
    });
    if (error) {
      if (isMissingTableError(error)) {
        this.schemaPending = true;
        return { ok: false, schemaPending: true, error: 'RPC hub_renew_command_lease ausente no banco (schema antigo).' };
      }
      return { ok: false, error: String(error.message || 'Erro ao renovar lease.') };
    }
    return { ok: Boolean(data && data.ok), leaseExpiresAt: data && data.leaseExpiresAt };
  }

  async finishCommand(commandId, lease, { status, result = null, errorMessage = null, channel = 'desktop', deviceId = null } = {}) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const rpcArgs = {
      p_command_id: commandId,
      p_lease: lease,
      p_status: status,
      p_result_enc: result !== null ? this._encJson(result) : null,
      p_error_message: errorMessage,
      p_channel: channel,
      p_device_id: deviceId || null
    };
    let { data, error } = await this.sync.supabase.rpc('hub_finish_command', rpcArgs);
    // Compatibilidade transitória contra banco 20261214 (6 args)
    if (error && isMissingTableError(error)) {
      const retry = await this.sync.supabase.rpc('hub_finish_command', {
        p_command_id: commandId,
        p_lease: lease,
        p_status: status,
        p_result_enc: result !== null ? this._encJson(result) : null,
        p_error_message: errorMessage,
        p_channel: channel
      });
      data = retry.data;
      error = retry.error;
    }
    if (error) return this._handleErr(error);
    if (!data || !data.ok) {
      return { ok: false, conflict: Boolean(data && data.conflict), error: (data && data.error) || 'Não foi possível finalizar comando.' };
    }
    return { ok: true, idempotent: Boolean(data.idempotent), command: this._mapCommandRow(data.command) };
  }

  async createCommand(payload) {
    return this.submitCommand(payload);
  }

  async updateCommand() {
    // Fail-closed: escrita direta em commands foi revogada; usar hub_claim_command / hub_finish_command.
    return { ok: false, error: 'Escrita direta bloqueada: use as RPCs atômicas do Hub.' };
  }

  async listCommands({ status = null, limit = 30 } = {}) {
    if (!this.isReady()) return [];
    let q = this.sync.supabase
      .from('commands')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return [];
    }
    return (data || []).map((r) => this._mapCommandRow(r));
  }

  async createApproval() {
    // Fail-closed: aprovações são criadas exclusivamente no servidor dentro de hub_submit_command.
    return { ok: false, error: 'Escrita direta bloqueada: aprovações são criadas somente pelo servidor.' };
  }

  async getApprovalById(id) {
    if (!this.isReady()) return null;
    const { data, error } = await this.sync.supabase
      .from('approvals')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .eq('id', id)
      .maybeSingle();
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return null;
    }
    return this._mapApprovalRow(data);
  }

  async updateApproval() {
    // Fail-closed: decisões passam exclusivamente pela RPC hub_decide_approval.
    return { ok: false, error: 'Escrita direta bloqueada: use hub_decide_approval.' };
  }

  async listPendingApprovals(limit = 30) {
    if (!this.isReady()) return [];
    const { data, error } = await this.sync.supabase
      .from('approvals')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return [];
    }
    const mapped = (data || []).map((r) => this._mapApprovalRow(r));
    // Reconstrói o resumo de exibição a partir dos parâmetros reais decifrados do comando vinculado (item 7)
    for (const app of mapped) {
      if (app.commandId) {
        const cmd = await this.getCommandById(app.commandId);
        if (cmd) {
          app.summary = deriveApprovalDisplaySummary(cmd);
        }
      }
    }
    return mapped;
  }

  async appendAudit() {
    // Fail-closed: audit_log é escrito exclusivamente pelo servidor dentro das RPCs SECURITY DEFINER.
    return { ok: false, error: 'Escrita direta em auditoria bloqueada.' };
  }

  async listAudit(limit = 30) {
    if (!this.isReady()) return [];
    const { data, error } = await this.sync.supabase
      .from('audit_log')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return [];
    }
    return (data || []).map((r) => ({
      id: r.id,
      commandId: r.command_id,
      eventType: r.event_type,
      channel: r.channel,
      metadata: r.metadata || {},
      createdAt: r.created_at
    }));
  }

  async createNotification({ kind = 'system', title = '', body = '', relatedCommandId = null }) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const { data, error } = await this.sync.supabase
      .from('notifications')
      .insert({
        user_id: this.sync.user.id,
        kind,
        title_enc: this._encText(title),
        body_enc: this._encText(body),
        related_command_id: relatedCommandId
      })
      .select()
      .single();
    if (error) return this._handleErr(error);
    return { ok: true, notification: data };
  }

  async listNotifications(limit = 30) {
    if (!this.isReady()) return [];
    const { data, error } = await this.sync.supabase
      .from('notifications')
      .select('*')
      .eq('user_id', this.sync.user.id)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) {
      if (isMissingTableError(error)) this.schemaPending = true;
      return [];
    }
    return (data || []).map((r) => ({
      id: r.id,
      kind: r.kind,
      title: this._decText(r.title_enc),
      body: this._decText(r.body_enc),
      relatedCommandId: r.related_command_id,
      readAt: r.read_at,
      createdAt: r.created_at
    }));
  }

  async markNotificationRead(id) {
    if (!this.isReady()) return { ok: false, error: 'Nuvem offline.' };
    const { data, error } = await this.sync.supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', this.sync.user.id)
      .eq('id', id)
      .select()
      .single();
    if (error) return this._handleErr(error);
    return { ok: true, notification: data };
  }
}

module.exports = {
  SupabaseHubProvider,
  isMissingTableError
};
