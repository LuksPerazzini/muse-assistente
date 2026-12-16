'use strict';

const {
  validateConnectorManifest,
  maskAccountEmail
} = require('./connector-registry.js');

const SECRET_SANITIZE_RE = /(bearer\s+[a-z0-9._-]+|ya29\.[a-z0-9._-]+|ghp_[a-z0-9]+|GOCSPX-[a-z0-9_-]+|muse_(auth|key)_[a-z0-9]+|token=[^&\s]+)/gi;

function sanitizeErrorMessage(err) {
  const raw = String((err && err.message) || err || 'Erro desconhecido').replace(/[\r\n]+/g, ' ');
  return raw.replace(SECRET_SANITIZE_RE, '[REDACTED]').slice(0, 180);
}

/**
 * Runtime unificado de conectores (Parte 1):
 * - Ciclo de vida: disconnected -> connected -> expired -> reconnected -> revoked / error / awaiting_consent
 * - Sync incremental com cursor, cache, cota/hora, backoff exponencial e modo offline
 * - Tokens ficam exclusivamente em mapa privado interno (#serverTokens) — nunca expostos em getSnapshot() ou logs
 * - Emite eventos normalizados no HubEventBus sem executar ações sensíveis diretamente
 */
class ConnectorRuntime {
  constructor({ eventBus = null, now = () => Date.now() } = {}) {
    this.eventBus = eventBus;
    this.now = now;
    this.manifests = new Map();
    this.adapters = new Map();
    this.states = new Map();
    this._serverTokens = new Map(); // Simula cofre server-side; NUNCA vaza para snapshots/UI
    this._derivedData = new Map();
  }

  register(manifest, adapter = {}) {
    const check = validateConnectorManifest(manifest);
    if (!check.ok) return check;
    this.manifests.set(manifest.id, manifest);
    this.adapters.set(manifest.id, adapter);
    if (!this.states.has(manifest.id)) {
      this.states.set(manifest.id, {
        status: 'disconnected',
        paused: false,
        accountEmail: '',
        grantedScopes: [],
        cursor: null,
        lastSyncAt: null,
        cacheExpiresAt: 0,
        cachedItems: [],
        quotaWindowStart: this.now(),
        quotaUsed: 0,
        consecutiveErrors: 0,
        nextRetryAt: null,
        lastError: null,
        suggestedAction: 'Conectar conta'
      });
    }
    return { ok: true, id: manifest.id };
  }

  connect(id, { accountEmail = '', grantedScopes = [], token = null, awaitingConsent = false } = {}) {
    const manifest = this.manifests.get(id);
    if (!manifest) return { ok: false, error: 'Conector não registrado.' };
    const st = this.states.get(id);
    if (awaitingConsent) {
      st.status = 'awaiting_consent';
      st.suggestedAction = 'Concluir consentimento no provedor';
      return { ok: true, snapshot: this.getSnapshot(id) };
    }
    if (token) {
      this._serverTokens.set(id, { ...token, updatedAt: this.now() });
    }
    st.status = 'connected';
    st.paused = false;
    st.accountEmail = String(accountEmail || '');
    st.grantedScopes = Array.isArray(grantedScopes) ? [...grantedScopes] : [...(manifest.minScopes || [])];
    st.consecutiveErrors = 0;
    st.nextRetryAt = null;
    st.lastError = null;
    st.suggestedAction = 'Operando normalmente';
    return { ok: true, snapshot: this.getSnapshot(id) };
  }

  markExpired(id, reason = 'Token expirado') {
    const st = this.states.get(id);
    if (!st) return { ok: false, error: 'Conector não registrado.' };
    st.status = 'expired';
    st.lastError = sanitizeErrorMessage(reason);
    st.suggestedAction = 'Reconectar conta';
    return { ok: true, snapshot: this.getSnapshot(id) };
  }

  reconnect(id, opts = {}) {
    return this.connect(id, opts);
  }

  setPaused(id, paused) {
    const st = this.states.get(id);
    if (!st) return { ok: false, error: 'Conector não registrado.' };
    st.paused = Boolean(paused);
    st.suggestedAction = st.paused ? 'Sincronização pausada pelo usuário' : 'Operando normalmente';
    return { ok: true, snapshot: this.getSnapshot(id) };
  }

  async revoke(id, { dataMode = 'keep' } = {}) {
    const manifest = this.manifests.get(id);
    const st = this.states.get(id);
    if (!manifest || !st) return { ok: false, error: 'Conector não registrado.' };
    const mode = manifest.revocation.derivedDataModes.includes(dataMode) ? dataMode : 'keep';

    const adapter = this.adapters.get(id);
    if (adapter && typeof adapter.onRevoke === 'function') {
      try {
        await adapter.onRevoke(this._serverTokens.get(id));
      } catch {}
    }

    // Apaga tokens do servidor e interrompe sync imediatamente
    this._serverTokens.delete(id);
    st.status = 'revoked';
    st.paused = true;
    st.grantedScopes = [];
    st.cursor = null;
    st.nextRetryAt = null;
    st.lastError = null;
    st.suggestedAction = 'Reconectar se desejar voltar a usar';

    if (mode === 'purge') {
      this._derivedData.delete(id);
      st.cachedItems = [];
      st.cacheExpiresAt = 0;
    }
    return { ok: true, dataMode: mode, snapshot: this.getSnapshot(id) };
  }

  getDerivedData(id) {
    return this._derivedData.get(id) || [];
  }

  /**
   * Executor real de ferramentas de escrita do conector:
   * impõe aprovação obrigatória vinculada aos parâmetros reais (nunca executa escrita direta sem aprovação).
   */
  async executeWriteTool(id, toolName, params = {}, { approvalId = '', consumeApproval = null } = {}) {
    const manifest = this.manifests.get(id);
    const adapter = this.adapters.get(id);
    const st = this.states.get(id);
    if (!manifest || !st) return { ok: false, error: 'Conector não registrado.' };
    const writeSpec = manifest.writeTools && manifest.writeTools[toolName];
    if (!writeSpec || writeSpec.approvalLevel !== 'required') {
      return { ok: false, error: `Ferramenta de escrita não autorizada ou sem aprovação obrigatória: ${toolName}` };
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return { ok: false, error: 'Parâmetros de escrita inválidos (esperado objeto).' };
    }
    if (st.status !== 'connected') {
      return { ok: false, error: `Conector em estado ${st.status}.` };
    }
    // Verifica ANTES de consumir a aprovação se há adapter/executor capaz de executar
    if (!adapter || typeof adapter.executeWrite !== 'function') {
      return { ok: false, error: 'Executor de escrita não configurado para este conector.' };
    }
    const cleanApprovalId = String(approvalId || '').trim();
    if (!cleanApprovalId || typeof consumeApproval !== 'function') {
      return { ok: false, requiresApproval: true, error: 'Aprovação vinculada aos parâmetros reais é obrigatória.' };
    }
    const consumed = await consumeApproval({ approvalId: cleanApprovalId, provider: manifest.provider, tool: toolName, params });
    if (!consumed || !consumed.ok) {
      return { ok: false, error: 'Aprovação inválida, expirada, já consumida ou incompatível.' };
    }
    const data = await adapter.executeWrite(toolName, params, this._serverTokens.get(id) || null);
    return { ok: true, data };
  }

  async sync(id, { force = false, offline = false } = {}) {
    const manifest = this.manifests.get(id);
    const st = this.states.get(id);
    const adapter = this.adapters.get(id);
    if (!manifest || !st) return { ok: false, error: 'Conector não registrado.' };

    if (st.status !== 'connected') {
      return { ok: false, skipped: true, reason: `status_${st.status}`, error: `Conector em estado ${st.status}.` };
    }
    if (st.paused) {
      return { ok: false, skipped: true, reason: 'paused' };
    }

    const nowMs = this.now();
    if (offline) {
      return { ok: true, fromCache: true, offline: true, items: st.cachedItems, cursor: st.cursor };
    }
    if (!force && st.nextRetryAt && nowMs < st.nextRetryAt) {
      return { ok: false, skipped: true, reason: 'backoff_active', nextRetryAt: st.nextRetryAt };
    }
    if (!force && st.cacheExpiresAt > nowMs && st.cachedItems.length > 0) {
      return { ok: true, fromCache: true, items: st.cachedItems, cursor: st.cursor };
    }

    // Controle de cota por hora
    const hourMs = 60 * 60 * 1000;
    if (nowMs - st.quotaWindowStart >= hourMs) {
      st.quotaWindowStart = nowMs;
      st.quotaUsed = 0;
    }
    const quotaLimit = (manifest.sync && manifest.sync.quotaLimitPerHour) || 60;
    if (st.quotaUsed >= quotaLimit) {
      const retryAt = st.quotaWindowStart + hourMs;
      st.nextRetryAt = retryAt;
      st.lastError = 'Limite de cota gratuita atingido; aguardando próxima janela.';
      st.suggestedAction = 'Aguardar renovação automática da cota';
      return { ok: false, rateLimited: true, nextRetryAt: retryAt, error: st.lastError };
    }

    if (!adapter || typeof adapter.sync !== 'function') {
      return { ok: false, error: 'Adaptador de sincronização não implementado.' };
    }

    st.quotaUsed += 1;
    try {
      const res = await adapter.sync({
        cursor: st.cursor,
        token: this._serverTokens.get(id) || null
      });
      if (res && res.status === 401) {
        this.markExpired(id, 'Autorização expirada (401)');
        return { ok: false, expired: true, error: st.lastError };
      }
      if (res && res.status === 429) {
        throw Object.assign(new Error('Limite de requisições (429)'), { code: 429 });
      }

      const items = Array.isArray(res && res.items) ? res.items : [];
      if (res && res.nextCursor !== undefined) st.cursor = res.nextCursor;
      st.lastSyncAt = nowMs;
      st.cachedItems = items;
      st.cacheExpiresAt = nowMs + ((manifest.sync && manifest.sync.cacheTtlMs) || 60_000);
      st.consecutiveErrors = 0;
      st.nextRetryAt = null;
      st.lastError = null;
      st.suggestedAction = 'Operando normalmente';

      const prevData = this._derivedData.get(id) || [];
      this._derivedData.set(id, [...prevData, ...items].slice(-200));

      const emitted = [];
      const rawEvents = Array.isArray(res && res.events) ? res.events : [];
      if (this.eventBus) {
        for (const ev of rawEvents) {
          const pub = this.eventBus.emit({
            ...ev,
            source: manifest.id,
            accountId: maskAccountEmail(st.accountEmail) || undefined
          });
          if (pub && pub.ok) emitted.push(pub);
        }
      }

      return { ok: true, items, cursor: st.cursor, emittedCount: emitted.length, emitted };
    } catch (err) {
      st.consecutiveErrors += 1;
      const base = (manifest.sync && manifest.sync.backoffBaseMs) || 30_000;
      const max = (manifest.sync && manifest.sync.backoffMaxMs) || 15 * 60 * 1000;
      const delay = Math.min(max, base * Math.pow(2, st.consecutiveErrors - 1));
      st.nextRetryAt = nowMs + delay;
      st.lastError = sanitizeErrorMessage(err);
      st.suggestedAction = 'Nova tentativa automática agendada';
      if (st.consecutiveErrors >= 3) st.status = 'error';
      return { ok: false, backoffMs: delay, nextRetryAt: st.nextRetryAt, error: st.lastError };
    }
  }

  /**
   * Devolve visão segura para o cliente/drawer: NUNCA inclui tokens, secrets ou dados brutos.
   */
  getSnapshot(id) {
    const manifest = this.manifests.get(id);
    const st = this.states.get(id);
    if (!manifest || !st) return null;
    return {
      id: manifest.id,
      name: manifest.name,
      provider: manifest.provider,
      version: manifest.version,
      dataCompatVersion: manifest.dataCompatVersion,
      authType: manifest.authType,
      description: manifest.description,
      implemented: Boolean(manifest.implemented),
      status: st.status,
      paused: st.paused,
      accountMasked: maskAccountEmail(st.accountEmail),
      grantedScopes: [...st.grantedScopes],
      readCapabilities: Object.entries(manifest.readTools || {}).map(([tool, cfg]) => ({
        tool,
        description: cfg.description,
        riskLevel: cfg.riskLevel || 'low',
        requiresApproval: false
      })),
      writeCapabilities: Object.entries(manifest.writeTools || {}).map(([tool, cfg]) => ({
        tool,
        description: cfg.description,
        riskLevel: cfg.riskLevel || 'medium',
        externalEffect: cfg.externalEffect || '',
        requiresApproval: cfg.approvalLevel === 'required'
      })),
      sync: {
        strategy: manifest.sync.strategy,
        incrementalCursor: Boolean(manifest.sync.incrementalCursor),
        lastSyncAt: st.lastSyncAt,
        nextRetryAt: st.nextRetryAt,
        quotaUsed: st.quotaUsed,
        quotaLimitPerHour: manifest.sync.quotaLimitPerHour
      },
      health: {
        lastError: st.lastError,
        suggestedAction: st.suggestedAction,
        consecutiveErrors: st.consecutiveErrors
      }
    };
  }

  listSnapshots() {
    return Array.from(this.manifests.keys()).map((id) => this.getSnapshot(id));
  }
}

module.exports = {
  sanitizeErrorMessage,
  ConnectorRuntime
};
