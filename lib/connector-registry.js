'use strict';

const { PROVIDER_MIN_READ_SCOPES, PROVIDER_ALLOWED_SCOPES } = require('./broker-approval.js');

const AUTH_TYPES = new Set(['oauth', 'api_key', 'mcp', 'local', 'public']);
const CONNECTION_STATES = new Set([
  'disconnected',
  'connected',
  'expired',
  'revoked',
  'error',
  'awaiting_consent'
]);
const SYNC_STRATEGIES = new Set(['webhook', 'polling', 'manual']);
const RISK_LEVELS = new Set(['low', 'medium', 'high']);

/**
 * Contrato declarativo único dos conectores do Hub.
 * Reutiliza PROVIDER_ALLOWED_SCOPES de lib/broker-approval.js para evitar listas divergentes.
 * Novos conectores entram via registerConnector(manifest) sem alterar o núcleo.
 */
const CONNECTOR_REGISTRY = {
  microsoft: {
    id: 'microsoft',
    name: 'Outlook 365 (Microsoft Graph)',
    provider: 'microsoft',
    version: '1.1.0',
    dataCompatVersion: 1,
    authType: 'oauth',
    description: 'E-mail corporativo (somente leitura/rascunho), agenda e contatos via Microsoft Graph.',
    priority: 1,
    implemented: true,
    minScopes: [...PROVIDER_MIN_READ_SCOPES.microsoft],
    readTools: {
      'outlook.list_events': {
        description: 'Listar próximos compromissos da agenda do Outlook 365',
        riskLevel: 'low',
        approvalLevel: 'none'
      },
      'outlook.list_inbox': {
        description: 'Listar e-mails recentes da caixa de entrada',
        riskLevel: 'low',
        approvalLevel: 'none'
      },
      'outlook.search_contacts': {
        description: 'Buscar contatos corporativos no Outlook 365',
        riskLevel: 'low',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'outlook.create_draft': {
        description: 'Criar rascunho na pasta Rascunhos do Outlook 365 (exige aprovação)',
        riskLevel: 'medium',
        requiredWriteScope: 'Mail.ReadWrite',
        externalEffect: 'Cria rascunho externo na caixa corporativa',
        approvalLevel: 'required',
        paramsSchema: { allowedKeys: ['toEmail', 'subject', 'body'] }
      },
      'outlook.create_event': {
        description: 'Criar compromisso na agenda do Outlook 365',
        riskLevel: 'high',
        requiredWriteScope: 'Calendars.ReadWrite',
        externalEffect: 'Cria evento na agenda corporativa',
        approvalLevel: 'required',
        paramsSchema: { allowedKeys: ['subject', 'title', 'startIso', 'endIso', 'location', 'description'] }
      }
    },
    sync: {
      strategy: 'polling',
      incrementalCursor: true,
      intervalMs: 5 * 60 * 1000,
      cacheTtlMs: 60 * 1000,
      quotaLimitPerHour: 120,
      backoffBaseMs: 30_000,
      backoffMaxMs: 15 * 60 * 1000,
      offlineBehavior: 'serve_cache_and_queue_none'
    },
    emittedEvents: ['calendar.meeting_soon', 'mail.important_received'],
    revocation: {
      revokesTokens: true,
      stopsSync: true,
      derivedDataModes: ['keep', 'purge']
    }
  },
  google: {
    id: 'google',
    name: 'Google (Gmail & Calendar)',
    provider: 'google',
    version: '1.1.0',
    dataCompatVersion: 1,
    authType: 'oauth',
    description: 'E-mail pessoal (Gmail) e agenda Google Calendar com aprovação vinculada aos parâmetros reais.',
    priority: 2,
    implemented: true,
    minScopes: [...PROVIDER_MIN_READ_SCOPES.google],
    readTools: {
      'gcal.list_events': {
        description: 'Listar eventos do Google Calendar',
        riskLevel: 'low',
        approvalLevel: 'none'
      },
      'gmail.list_inbox': {
        description: 'Listar e-mails recentes da caixa de entrada do Gmail',
        riskLevel: 'low',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'gmail.create_draft': {
        description: 'Criar rascunho no Gmail pessoal (exige aprovação)',
        riskLevel: 'medium',
        requiredWriteScope: 'https://www.googleapis.com/auth/gmail.compose',
        externalEffect: 'Cria rascunho na conta Gmail',
        approvalLevel: 'required',
        paramsSchema: { allowedKeys: ['toEmail', 'subject', 'body'] }
      },
      'gmail.send_mail': {
        description: 'Enviar e-mail pelo Gmail pessoal',
        riskLevel: 'high',
        requiredWriteScope: 'https://www.googleapis.com/auth/gmail.send',
        externalEffect: 'Envia e-mail real para terceiros',
        approvalLevel: 'required',
        paramsSchema: { allowedKeys: ['toEmail', 'subject', 'body'] }
      },
      'gcal.create_event': {
        description: 'Criar evento no Google Calendar',
        riskLevel: 'high',
        requiredWriteScope: 'https://www.googleapis.com/auth/calendar.events',
        externalEffect: 'Cria compromisso na agenda Google',
        approvalLevel: 'required',
        paramsSchema: { allowedKeys: ['subject', 'title', 'startIso', 'endIso', 'location', 'description'] }
      }
    },
    sync: {
      strategy: 'polling',
      incrementalCursor: true,
      intervalMs: 5 * 60 * 1000,
      cacheTtlMs: 60 * 1000,
      quotaLimitPerHour: 120,
      backoffBaseMs: 30_000,
      backoffMaxMs: 15 * 60 * 1000,
      offlineBehavior: 'serve_cache_and_queue_none'
    },
    emittedEvents: ['calendar.meeting_soon', 'mail.important_received'],
    revocation: {
      revokesTokens: true,
      stopsSync: true,
      derivedDataModes: ['keep', 'purge']
    }
  },
  github: {
    id: 'github',
    name: 'GitHub',
    provider: 'github',
    version: '0.9.0',
    dataCompatVersion: 1,
    authType: 'oauth',
    description: 'Consulta mínima de perfil/issues públicas; escrita separada com aprovação obrigatória.',
    priority: 3,
    implemented: false,
    // Leitura mínima: NUNCA pede escopo amplo `repo`
    minScopes: ['read:user'],
    readTools: {
      'github.list_issues': {
        description: 'Listar issues abertas (somente leitura)',
        riskLevel: 'low',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'github.create_issue': {
        description: 'Criar issue em repositório do GitHub (exige aprovação)',
        riskLevel: 'high',
        requiredWriteScope: 'public_repo',
        externalEffect: 'Publica issue no repositório GitHub',
        approvalLevel: 'required'
      }
    },
    sync: {
      strategy: 'manual',
      incrementalCursor: true,
      intervalMs: 15 * 60 * 1000,
      cacheTtlMs: 120 * 1000,
      quotaLimitPerHour: 60,
      backoffBaseMs: 60_000,
      backoffMaxMs: 30 * 60 * 1000,
      offlineBehavior: 'serve_cache_and_queue_none'
    },
    emittedEvents: ['github.mention', 'github.ci_failed'],
    revocation: {
      revokesTokens: true,
      stopsSync: true,
      derivedDataModes: ['keep', 'purge']
    }
  },
  meta: {
    id: 'meta',
    name: 'Instagram / Facebook (Profissional)',
    provider: 'meta',
    version: '0.9.0',
    dataCompatVersion: 1,
    authType: 'oauth',
    description: 'Apenas contas profissionais dentro dos limites oficiais da API da Meta.',
    priority: 4,
    implemented: false,
    minScopes: ['instagram_basic', 'pages_show_list'],
    readTools: {
      'meta.list_media': {
        description: 'Listar publicações recentes da conta profissional',
        riskLevel: 'low',
        approvalLevel: 'none'
      }
    },
    writeTools: {
      'meta.publish_post': {
        description: 'Publicar conteúdo na conta profissional',
        riskLevel: 'high',
        externalEffect: 'Publica conteúdo publicamente na rede social',
        approvalLevel: 'required'
      }
    },
    sync: {
      strategy: 'manual',
      incrementalCursor: false,
      intervalMs: 30 * 60 * 1000,
      cacheTtlMs: 300 * 1000,
      quotaLimitPerHour: 30,
      backoffBaseMs: 60_000,
      backoffMaxMs: 60 * 60 * 1000,
      offlineBehavior: 'serve_cache_and_queue_none'
    },
    emittedEvents: ['social.comment_important'],
    revocation: {
      revokesTokens: true,
      stopsSync: true,
      derivedDataModes: ['keep', 'purge']
    }
  }
};

function maskAccountEmail(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const at = s.indexOf('@');
  if (at > 2) {
    return `${s.slice(0, 2)}***${s.slice(at)}`;
  }
  if (s.length > 4) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return '***';
}

function validateConnectorManifest(conn) {
  if (!conn || typeof conn !== 'object') return { ok: false, error: 'Manifest ausente ou inválido.' };
  if (!conn.id || typeof conn.id !== 'string' || !/^[a-z0-9_-]{2,40}$/.test(conn.id)) {
    return { ok: false, error: 'id de conector inválido.' };
  }
  if (!conn.name || !conn.provider || !conn.description) {
    return { ok: false, error: 'name, provider e description são obrigatórios.' };
  }
  if (!conn.version || !Number.isInteger(conn.dataCompatVersion)) {
    return { ok: false, error: 'version e dataCompatVersion são obrigatórios.' };
  }
  if (!AUTH_TYPES.has(conn.authType)) {
    return { ok: false, error: `authType inválido: ${conn.authType}` };
  }
  if (conn.authType === 'oauth') {
    if (!Array.isArray(conn.minScopes) || conn.minScopes.length === 0) {
      return { ok: false, error: 'Conector OAuth exige minScopes não vazio.' };
    }
    const serverAllow = PROVIDER_ALLOWED_SCOPES[conn.provider];
    if (!serverAllow) {
      return { ok: false, error: `Provedor OAuth sem allowlist configurada no servidor: ${conn.provider}` };
    }
    const allowSet = new Set(serverAllow);
    for (const s of conn.minScopes) {
      if (!allowSet.has(s)) {
        return { ok: false, error: `Escopo OAuth fora da allowlist do servidor: ${s}` };
      }
    }
  }
  if (!conn.readTools || typeof conn.readTools !== 'object' || !conn.writeTools || typeof conn.writeTools !== 'object') {
    return { ok: false, error: 'readTools e writeTools são obrigatórios.' };
  }
  for (const [toolName, t] of Object.entries(conn.readTools)) {
    if (!t || t.approvalLevel !== 'none') {
      return { ok: false, error: `Ferramenta de leitura ${toolName} deve ter approvalLevel="none".` };
    }
  }
  for (const [toolName, t] of Object.entries(conn.writeTools)) {
    if (!t || t.approvalLevel !== 'required') {
      return { ok: false, error: `Ferramenta de escrita ${toolName} exige approvalLevel="required".` };
    }
    if (!t.riskLevel || !RISK_LEVELS.has(t.riskLevel)) {
      return { ok: false, error: `Ferramenta de escrita ${toolName} exige riskLevel válido.` };
    }
    if (!t.externalEffect || typeof t.externalEffect !== 'string' || !t.externalEffect.trim()) {
      return { ok: false, error: `Ferramenta de escrita ${toolName} exige externalEffect explícito.` };
    }
  }
  if (!conn.sync || !SYNC_STRATEGIES.has(conn.sync.strategy)) {
    return { ok: false, error: 'Configuração sync.strategy inválida.' };
  }
  if (!Array.isArray(conn.emittedEvents)) {
    return { ok: false, error: 'emittedEvents deve ser uma lista.' };
  }
  if (!conn.revocation || !Array.isArray(conn.revocation.derivedDataModes)) {
    return { ok: false, error: 'Política revocation é obrigatória.' };
  }
  return { ok: true };
}

function validateConnectorContract(conn) {
  return validateConnectorManifest(conn).ok;
}

function registerConnector(manifest) {
  const check = validateConnectorManifest(manifest);
  if (!check.ok) return check;
  const id = manifest.id;
  CONNECTOR_REGISTRY[id] = {
    priority: 50,
    implemented: true,
    ...manifest
  };
  return { ok: true, connector: CONNECTOR_REGISTRY[id] };
}

function unregisterConnector(id) {
  if (['microsoft', 'google', 'github', 'meta'].includes(id)) return false;
  return delete CONNECTOR_REGISTRY[id];
}

function getConnector(provider) {
  return CONNECTOR_REGISTRY[String(provider || '').toLowerCase()] || null;
}

function listConnectors() {
  return Object.values(CONNECTOR_REGISTRY).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
}

function getConnectorTool(provider, toolName) {
  const conn = getConnector(provider);
  if (!conn) return null;
  if (conn.readTools[toolName]) {
    return { ...conn.readTools[toolName], name: toolName, kind: 'read', provider: conn.id };
  }
  if (conn.writeTools[toolName]) {
    return { ...conn.writeTools[toolName], name: toolName, kind: 'write', provider: conn.id };
  }
  return null;
}

function requiresApprovalForTool(provider, toolName) {
  const tool = getConnectorTool(provider, toolName);
  if (!tool) return true; // fail-closed para ferramentas desconhecidas
  return tool.kind === 'write' && tool.approvalLevel === 'required';
}

module.exports = {
  AUTH_TYPES,
  CONNECTION_STATES,
  SYNC_STRATEGIES,
  CONNECTOR_REGISTRY,
  maskAccountEmail,
  validateConnectorManifest,
  validateConnectorContract,
  registerConnector,
  unregisterConnector,
  getConnector,
  listConnectors,
  getConnectorTool,
  requiresApprovalForTool
};
