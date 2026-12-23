'use strict';

/**
 * Conector de referência (mock completo) para demonstrar e testar o contrato
 * sem tocar em contas reais nem alterar o núcleo do Hub.
 */
const MOCK_REFERENCE_MANIFEST = {
  id: 'mock_workspace',
  name: 'Workspace Simulado (Referência)',
  provider: 'mock_workspace',
  version: '1.0.0',
  dataCompatVersion: 1,
  authType: 'api_key',
  description: 'Conector de referência com sync incremental, eventos normalizados e escrita com aprovação.',
  priority: 90,
  implemented: true,
  minScopes: ['workspace.read', 'workspace.notify'],
  readTools: {
    'mock.list_alerts': {
      description: 'Listar avisos simulados do workspace',
      riskLevel: 'low',
      approvalLevel: 'none'
    }
  },
  writeTools: {
    'mock.send_reply': {
      description: 'Enviar resposta externa no workspace simulado (exige aprovação)',
      riskLevel: 'high',
      externalEffect: 'Envia resposta visível a terceiros no workspace',
      approvalLevel: 'required',
      paramsSchema: { allowedKeys: ['to', 'channel', 'threadId', 'text'] }
    }
  },
  sync: {
    strategy: 'polling',
    incrementalCursor: true,
    intervalMs: 60_000,
    cacheTtlMs: 30_000,
    quotaLimitPerHour: 10,
    backoffBaseMs: 5_000,
    backoffMaxMs: 60_000,
    offlineBehavior: 'serve_cache_and_queue_none'
  },
  emittedEvents: ['mock.meeting_soon', 'mock.approval_needed', 'mock.security_code'],
  revocation: {
    revokesTokens: true,
    stopsSync: true,
    derivedDataModes: ['keep', 'purge']
  }
};

function createMockReferenceAdapter({ pages = [], failMode = null } = {}) {
  let currentFailMode = failMode;
  return {
    setFailMode(mode) {
      currentFailMode = mode;
    },
    async sync({ cursor }) {
      if (currentFailMode === 'expired') return { status: 401 };
      if (currentFailMode === 'rate_limit') return { status: 429 };
      if (currentFailMode === 'network') throw new Error('Network error with Bearer secret_token_12345');

      const idx = cursor === null || cursor === undefined ? 0 : Number(cursor);
      const page = pages[idx];
      if (!page) {
        return { items: [], events: [], nextCursor: idx };
      }
      return {
        items: page.items || [],
        events: page.events || [],
        nextCursor: idx + 1
      };
    },
    async onRevoke() {
      return { ok: true };
    }
  };
}

module.exports = {
  MOCK_REFERENCE_MANIFEST,
  createMockReferenceAdapter
};
