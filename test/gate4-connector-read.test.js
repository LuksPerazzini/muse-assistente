'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getConnector } = require('../lib/connector-registry.js');
const { ConnectorRuntime } = require('../lib/connector-runtime.js');
const { HubEventBus } = require('../lib/event-bus.js');
const {
  extractProviderItems,
  createGoogleReadAdapter,
  syncConnectedProviders,
  buildConnectedServicesPromptContext
} = require('../lib/connector-sync-helpers.js');

test('Gate 4: extractProviderItems trata Array direto, { items }, { value } e inválidos', () => {
  assert.deepEqual(extractProviderItems([{ id: '1' }]), [{ id: '1' }]);
  assert.deepEqual(extractProviderItems({ items: [{ id: '2' }] }), [{ id: '2' }]);
  assert.deepEqual(extractProviderItems({ value: [{ id: '3' }] }), [{ id: '3' }]);
  assert.deepEqual(extractProviderItems(null), []);
  assert.deepEqual(extractProviderItems({}), []);
  assert.deepEqual(extractProviderItems('invalid'), []);
});

test('Gate 4: adapter Google lê gcal.list_events (Array) e gmail.list_inbox somente leitura, com dedup e sem persistir corpo', async () => {
  const calls = [];
  const hubConnectors = {
    async listConnections() {
      return {
        ok: true,
        connections: [{
          provider: 'google',
          status: 'active',
          accountMasked: 'l***@gmail.com',
          scopes: [
            'openid',
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/calendar.readonly',
            'https://www.googleapis.com/auth/gmail.readonly'
          ]
        }]
      };
    },
    async invokeTool(provider, toolName, params) {
      calls.push({ provider, toolName, params });
      if (toolName === 'gcal.list_events') {
        return {
          ok: true,
          data: [
            {
              id: 'evt-1',
              summary: 'Reunião de alinhamento',
              start: { dateTime: '2026-12-18T14:00:00-03:00' },
              updated: '2026-12-18T00:00:00Z'
            }
          ]
        };
      }
      if (toolName === 'gmail.list_inbox') {
        return {
          ok: true,
          data: [
            {
              id: 'msg-1',
              subject: 'Fatura mensal',
              from: 'financeiro@example.com',
              date: 'Thu, 17 Dec 2026 20:00:00 -0300',
              snippet: 'CORPO_SECRETO_DO_EMAIL_NAO_PERSISTIR_999111'
            }
          ]
        };
      }
      return { ok: false, error: 'unexpected tool' };
    }
  };

  const bus = new HubEventBus();
  const runtime = new ConnectorRuntime({ eventBus: bus });
  const readCache = new Map();
  runtime.register(
    getConnector('google'),
    createGoogleReadAdapter({ hubConnectors, isCloudConnected: () => true, readCache })
  );

  // 1ª sincronização imediata após conexão
  const first = await syncConnectedProviders({
    connectorRuntime: runtime,
    hubConnectors,
    isCloudConnected: () => true,
    hubEventBus: bus,
    force: true
  });
  assert.equal(first.ok, true);
  assert.equal(first.synced.length, 1);
  assert.equal(first.synced[0].provider, 'google');
  assert.equal(first.synced[0].emitted, 2);
  assert.deepEqual(
    calls.map((c) => `${c.provider}:${c.toolName}`).sort(),
    ['google:gcal.list_events', 'google:gmail.list_inbox']
  );

  // Nenhum corpo/snippet de e-mail persistido nos eventos do barramento
  const serializedEvents = JSON.stringify(bus.list({ limit: 10 }));
  assert.equal(serializedEvents.includes('CORPO_SECRETO_DO_EMAIL_NAO_PERSISTIR_999111'), false);

  // 2ª sincronização forçada com mesmos IDs -> deduplicada (0 novos eventos)
  const second = await syncConnectedProviders({
    connectorRuntime: runtime,
    hubConnectors,
    isCloudConnected: () => true,
    hubEventBus: bus,
    force: true
  });
  assert.equal(second.ok, true);
  assert.equal(second.synced[0].emitted, 0);
});

test('Gate 4: pausa bloqueia chamadas ao broker e retomada dispara leitura imediata', async () => {
  let invokeCount = 0;
  const hubConnectors = {
    async listConnections() {
      return {
        ok: true,
        connections: [{
          provider: 'google',
          status: 'active',
          accountMasked: 'l***@gmail.com',
          scopes: ['openid', 'email', 'calendar.readonly', 'gmail.readonly']
        }]
      };
    },
    async invokeTool(_provider, toolName) {
      invokeCount += 1;
      if (toolName === 'gcal.list_events') return { ok: true, data: [{ id: 'e-1', summary: 'Daily', start: { dateTime: '2026-12-18T09:00:00Z' } }] };
      if (toolName === 'gmail.list_inbox') return { ok: true, data: [{ id: 'm-1', subject: 'Aviso', from: 'a@example.com', date: '2026-12-18' }] };
      return { ok: false };
    }
  };

  const bus = new HubEventBus();
  const runtime = new ConnectorRuntime({ eventBus: bus });
  const readCache = new Map();
  runtime.register(
    getConnector('google'),
    createGoogleReadAdapter({ hubConnectors, isCloudConnected: () => true, readCache })
  );

  // Conecta e pausa
  runtime.connect('google', { accountEmail: 'l***@gmail.com', grantedScopes: ['openid'] });
  runtime.setPaused('google', true);

  const pausedSync = await syncConnectedProviders({
    connectorRuntime: runtime,
    hubConnectors,
    isCloudConnected: () => true,
    targetProvider: 'google',
    force: true
  });
  assert.equal(pausedSync.ok, true);
  assert.deepEqual(pausedSync.skippedPaused, ['google']);
  assert.equal(invokeCount, 0, 'Pausa deve impedir qualquer chamada ao broker');

  // Retoma e sincroniza imediatamente
  runtime.setPaused('google', false);
  const resumedSync = await syncConnectedProviders({
    connectorRuntime: runtime,
    hubConnectors,
    isCloudConnected: () => true,
    targetProvider: 'google',
    force: true
  });
  assert.equal(resumedSync.ok, true);
  assert.equal(resumedSync.synced.length, 1);
  assert.equal(invokeCount, 2, 'Retomada deve chamar gcal.list_events e gmail.list_inbox imediatamente');
});

test('Gate 4: contexto da IA reflete Google ativo somente leitura (sem dizer sem acesso) e estado pausado/desconectado', () => {
  const runtime = new ConnectorRuntime();
  runtime.register(getConnector('google'), {});
  runtime.register(getConnector('microsoft'), {});
  const readCache = new Map();

  // Desconectado
  const ctxOff = buildConnectedServicesPromptContext({ connectorRuntime: runtime, readCache });
  assert.match(ctxOff, /Google \(Gmail e Google Agenda\): desconectado/i);

  // Conectado e ativo com leitura real
  runtime.connect('google', { accountEmail: 'l***@gmail.com', grantedScopes: ['openid', 'gmail.readonly', 'calendar.readonly'] });
  readCache.set('google', {
    fetchedAt: '2026-12-18T01:00:00.000Z',
    calendar: [{ id: '1', title: 'Sprint Review', start: '2026-12-18T15:00:00-03:00' }],
    gmail: [{ id: '2', subject: 'Relatório semanal', from: 'equipe@example.com', date: '2026-12-17' }],
    calendarError: null,
    gmailError: null
  });
  const ctxOn = buildConnectedServicesPromptContext({ connectorRuntime: runtime, readCache });
  assert.match(ctxOn, /CONECTADO e ATIVO em modo SOMENTE LEITURA/i);
  assert.match(ctxOn, /NÃO diga que não possui acesso/i);
  assert.match(ctxOn, /Sprint Review/);
  assert.match(ctxOn, /Relatório semanal/);

  // Pausado
  runtime.setPaused('google', true);
  const ctxPaused = buildConnectedServicesPromptContext({ connectorRuntime: runtime, readCache });
  assert.match(ctxPaused, /PAUSADO pelo usuário/i);
});

test('Gate 4: callback HTML do oauth-broker envia UTF-8 explícito com Content-Type text/html; charset=utf-8', () => {
  const brokerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'functions', 'oauth-broker', 'index.ts'),
    'utf8'
  );
  assert.match(brokerSrc, /new TextEncoder\(\)\.encode\(html\)/);
  assert.match(brokerSrc, /'Content-Type': 'text\/html; charset=utf-8'/);
});
