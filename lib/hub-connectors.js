'use strict';

const {
  listConnectors,
  getConnector,
  getConnectorTool,
  requiresApprovalForTool,
  maskAccountEmail
} = require('./connector-registry.js');
const { DISABLED_BROKER_TOOLS } = require('./broker-approval.js');
const { isMissingTableError } = require('./supabase-hub-provider.js');

/**
 * Cliente seguro de conectores OAuth no processo main do Electron.
 * NUNCA recebe access_token ou refresh_token — toda operação OAuth e chamada às APIs
 * externas ocorre na Edge Function `oauth-broker` no Supabase.
 */
class MuseHubConnectors {
  constructor(sync) {
    this.sync = sync;
    this.schemaPending = false;
  }

  _isConnected() {
    return Boolean(this.sync && this.sync.supabase && this.sync.user && this.sync.config && this.sync.config.url);
  }

  async _getAccessJwt() {
    if (!this.sync || !this.sync.supabase) return '';
    try {
      const { data } = await this.sync.supabase.auth.getSession();
      return (data && data.session && data.session.access_token) || '';
    } catch {
      return '';
    }
  }

  _brokerUrl(subpath) {
    const base = String(this.sync.config.url || '').replace(/\/+$/, '');
    return `${base}/functions/v1/oauth-broker${subpath}`;
  }

  async listConnections() {
    const catalog = listConnectors();
    if (!this._isConnected()) {
      return {
        ok: true,
        offline: true,
        schemaPending: false,
        connections: catalog.map((c) => ({
          provider: c.id,
          name: c.name,
          description: c.description,
          implemented: c.implemented,
          minScopes: c.minScopes,
          status: 'disconnected',
          accountMasked: '',
          scopes: [],
          lastError: null
        }))
      };
    }

    const { data, error } = await this.sync.supabase
      .from('oauth_connections')
      .select('id, provider, account_email, account_label, scopes, status, expires_at, last_health_check_at, last_error, updated_at')
      .eq('user_id', this.sync.user.id);

    if (error) {
      if (isMissingTableError(error)) {
        this.schemaPending = true;
        return {
          ok: true,
          offline: false,
          schemaPending: true,
          connections: catalog.map((c) => ({
            provider: c.id,
            name: c.name,
            description: c.description,
            implemented: c.implemented,
            minScopes: c.minScopes,
            status: 'disconnected',
            accountMasked: '',
            scopes: [],
            lastError: null
          }))
        };
      }
      return { ok: false, error: String(error.message || 'Erro ao consultar conexões.') };
    }

    this.schemaPending = false;
    const byProvider = new Map((data || []).map((r) => [r.provider, r]));
    return {
      ok: true,
      offline: false,
      schemaPending: false,
      connections: catalog.map((c) => {
        const row = byProvider.get(c.id);
        return {
          provider: c.id,
          name: c.name,
          description: c.description,
          implemented: c.implemented,
          minScopes: c.minScopes,
          status: row ? row.status : 'disconnected',
          accountMasked: maskAccountEmail((row && row.account_email) || ''),
          accountLabel: (row && row.account_label) || '',
          scopes: (row && Array.isArray(row.scopes) ? row.scopes : []),
          expiresAt: (row && row.expires_at) || null,
          lastHealthCheckAt: (row && row.last_health_check_at) || null,
          lastError: (row && row.last_error) || null
        };
      })
    };
  }

  async startOAuth(provider) {
    const conn = getConnector(provider);
    if (!conn) return { ok: false, error: 'Conector inválido.' };
    if (!conn.implemented) return { ok: false, error: `${conn.name} será habilitado nas próximas etapas.` };
    if (!this._isConnected()) return { ok: false, error: 'Conecte-se à nuvem primeiro.' };

    const jwt = await this._getAccessJwt();
    if (!jwt) return { ok: false, error: 'Sessão expirada. Faça login novamente na nuvem.' };

    try {
      const res = await fetch(this._brokerUrl(`/oauth/${conn.id}/start`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
          apikey: this.sync.config.publishableKey
        },
        body: JSON.stringify({ scopes: conn.minScopes })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || typeof data.authorizeUrl !== 'string') {
        return { ok: false, error: data.error || `oauth-broker indisponível (HTTP ${res.status}). Verifique se a Edge Function foi implantada.` };
      }
      const parsed = new URL(data.authorizeUrl);
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'URL de autorização insegura rejeitada.' };
      }
      return { ok: true, authorizeUrl: parsed.href };
    } catch (err) {
      return { ok: false, error: 'Não foi possível contactar o servidor OAuth.' };
    }
  }

  async revokeConnection(provider, { approvalId = '' } = {}) {
    const conn = getConnector(provider);
    if (!conn) return { ok: false, error: 'Conector inválido.' };
    if (!this._isConnected()) return { ok: false, error: 'Conecte-se à nuvem primeiro.' };
    const cleanApprovalId = String(approvalId || '').trim();
    if (!cleanApprovalId) {
      return { ok: false, requiresApproval: true, error: 'Revogação exige aprovação registrada no servidor.' };
    }

    const jwt = await this._getAccessJwt();
    if (!jwt) return { ok: false, error: 'Sessão expirada.' };

    try {
      const res = await fetch(this._brokerUrl(`/oauth/${conn.id}/revoke`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
          apikey: this.sync.config.publishableKey
        },
        body: JSON.stringify({ approvalId: cleanApprovalId })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || data.finalizeFailed || data.outcome === 'unknown') {
        return {
          ok: false,
          outcome: data.outcome || (res.status === 504 ? 'unknown' : 'failed'),
          finalizeFailed: Boolean(data.finalizeFailed),
          reconciliationRequired: Boolean(data.reconciliationRequired),
          error: data.error || `Falha ao revogar (HTTP ${res.status}).`
        };
      }
      return { ok: true, outcome: data.outcome || 'completed', finalizeFailed: false };
    } catch {
      return { ok: false, outcome: 'unknown', error: 'Não foi possível contactar o servidor para revogar a conexão.' };
    }
  }

  async invokeTool(provider, toolName, params = {}, { approvalId = '' } = {}) {
    const cleanProvider = String(provider || '').toLowerCase();
    if (DISABLED_BROKER_TOOLS.has(`${cleanProvider}:${toolName}`)) {
      return { ok: false, error: 'Envio direto desabilitado. Use rascunho e confirmação manual.' };
    }
    const tool = getConnectorTool(cleanProvider, toolName);
    if (!tool) return { ok: false, error: `Ferramenta não autorizada: ${cleanProvider}/${toolName}` };
    const cleanApprovalId = String(approvalId || '').trim();
    if (requiresApprovalForTool(cleanProvider, toolName) && !cleanApprovalId) {
      return { ok: false, requiresApproval: true, error: `A ferramenta ${toolName} exige aprovação registrada no servidor.` };
    }
    if (!this._isConnected()) return { ok: false, error: 'Conecte-se à nuvem primeiro.' };

    const jwt = await this._getAccessJwt();
    if (!jwt) return { ok: false, error: 'Sessão expirada.' };

    try {
      const res = await fetch(this._brokerUrl(`/tools/${tool.provider}/${encodeURIComponent(tool.name)}`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwt}`,
          apikey: this.sync.config.publishableKey
        },
        body: JSON.stringify(cleanApprovalId ? { params, approvalId: cleanApprovalId } : { params })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || data.finalizeFailed || data.outcome === 'unknown') {
        return {
          ok: false,
          outcome: data.outcome || (res.status === 504 ? 'unknown' : 'failed'),
          finalizeFailed: Boolean(data.finalizeFailed),
          error: data.error || `Erro ao executar ${toolName} (HTTP ${res.status}).`
        };
      }
      return { ok: true, outcome: data.outcome || 'completed', finalizeFailed: false, data: data.data };
    } catch {
      return { ok: false, outcome: 'unknown', error: `Falha de rede ao executar ${toolName}.` };
    }
  }
}

module.exports = {
  MuseHubConnectors
};
