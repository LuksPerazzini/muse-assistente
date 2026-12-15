const test = require('node:test');
const assert = require('node:assert/strict');
const {
  registerConnector,
  unregisterConnector,
  validateConnectorManifest
} = require('../lib/connector-registry.js');
const { ConnectorRuntime } = require('../lib/connector-runtime.js');
const { MOCK_REFERENCE_MANIFEST, createMockReferenceAdapter } = require('../lib/connectors/mock-reference.js');
const { HubEventBus } = require('../lib/event-bus.js');
const { VoiceOrchestrator } = require('../lib/voice-orchestrator.js');
const { CommandEngine } = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');

test('Framework 1: registra conector válido e recusa manifest incompleto ou escopo fora da allowlist', (t) => {
  t.after(() => unregisterConnector('mock_workspace'));

  const ok = registerConnector(MOCK_REFERENCE_MANIFEST);
  assert.equal(ok.ok, true);

  // Manifest incompleto
  assert.equal(validateConnectorManifest({ id: 'x', name: 'Incompleto' }).ok, false);

  // Conector OAuth com escopo fora da allowlist do servidor (Mail.Send proibido na Microsoft)
  const badScope = validateConnectorManifest({
    ...MOCK_REFERENCE_MANIFEST,
    id: 'bad_ms',
    provider: 'microsoft',
    authType: 'oauth',
    minScopes: ['User.Read', 'Mail.Send']
  });
  assert.equal(badScope.ok, false);
  assert.match(badScope.error, /allowlist/i);
});

test('Framework 2: conectar, expirar, reconectar e revogar (keep/purge) sem vazar token para cliente/log', async () => {
  const bus = new HubEventBus();
  const runtime = new ConnectorRuntime({ eventBus: bus });
  const adapter = createMockReferenceAdapter({
    pages: [{ items: [{ id: 'item-1' }], events: [] }]
  });
  runtime.register(MOCK_REFERENCE_MANIFEST, adapter);

  const c1 = runtime.connect('mock_workspace', {
    accountEmail: 'lucas.trabalho@empresa.com',
    token: { accessToken: 'ya29.SUPER_SECRET_TOKEN_999', refreshToken: 'GOCSPX-SECRET-REFRESH' }
  });
  assert.equal(c1.ok, true);
  assert.equal(c1.snapshot.status, 'connected');
  assert.equal(c1.snapshot.accountMasked, 'lu***@empresa.com');

  // Snapshot nunca vaza tokens
  const snapJson = JSON.stringify(c1.snapshot);
  assert.equal(snapJson.includes('SUPER_SECRET_TOKEN'), false);
  assert.equal(snapJson.includes('GOCSPX-SECRET'), false);

  await runtime.sync('mock_workspace');
  assert.equal(runtime.getDerivedData('mock_workspace').length, 1);

  // Erro de rede contendo Bearer token é sanitizado antes de chegar ao snapshot
  adapter.setFailMode('network');
  const errSync = await runtime.sync('mock_workspace', { force: true });
  assert.equal(errSync.ok, false);
  assert.equal(errSync.error.includes('secret_token_12345'), false);
  assert.match(errSync.error, /\[REDACTED\]/);

  // Expiração -> reconexão -> revogação com purge
  adapter.setFailMode('expired');
  const expRes = await runtime.sync('mock_workspace', { force: true });
  assert.equal(expRes.expired, true);
  assert.equal(runtime.getSnapshot('mock_workspace').status, 'expired');

  adapter.setFailMode(null);
  runtime.reconnect('mock_workspace', { accountEmail: 'lucas.trabalho@empresa.com', token: { accessToken: 'ya29.NEW' } });
  assert.equal(runtime.getSnapshot('mock_workspace').status, 'connected');

  const rev = await runtime.revoke('mock_workspace', { dataMode: 'purge' });
  assert.equal(rev.ok, true);
  assert.equal(rev.snapshot.status, 'revoked');
  assert.equal(rev.snapshot.paused, true);
  assert.equal(runtime.getDerivedData('mock_workspace').length, 0);
});

test('Framework 3: sync incremental com cursor, dedup de evento, backoff, cota estourada e modo offline', async () => {
  let fakeNow = Date.parse('2026-12-15T14:00:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });
  const runtime = new ConnectorRuntime({ eventBus: bus, now: () => fakeNow });
  const adapter = createMockReferenceAdapter({
    pages: [
      {
        items: [{ id: 'a1' }],
        events: [{ type: 'mock.meeting_soon', title: 'Reunião em 10 min', priority: 'important', dedupKey: 'meet-1' }]
      },
      {
        items: [{ id: 'a2' }],
        // Mesmo dedupKey: não deve duplicar evento!
        events: [{ type: 'mock.meeting_soon', title: 'Reunião em 10 min', priority: 'important', dedupKey: 'meet-1' }]
      }
    ]
  });

  const tightManifest = {
    ...MOCK_REFERENCE_MANIFEST,
    sync: { ...MOCK_REFERENCE_MANIFEST.sync, quotaLimitPerHour: 2, cacheTtlMs: 10_000, backoffBaseMs: 5_000 }
  };
  runtime.register(tightManifest, adapter);
  runtime.connect('mock_workspace', { accountEmail: 'lucas@empresa.com' });

  // Página 0 -> cursor 1
  const s1 = await runtime.sync('mock_workspace');
  assert.equal(s1.ok, true);
  assert.equal(s1.cursor, 1);
  assert.equal(bus.list().length, 1);

  // Offline serve cache sem erro
  const off = await runtime.sync('mock_workspace', { offline: true });
  assert.equal(off.ok, true);
  assert.equal(off.fromCache, true);
  assert.equal(off.offline, true);

  // Página 1 -> cursor 2, dedup impede duplicação do evento
  fakeNow += 15_000;
  const s2 = await runtime.sync('mock_workspace');
  assert.equal(s2.ok, true);
  assert.equal(s2.cursor, 2);
  assert.equal(bus.list().length, 1);

  // 3ª chamada na mesma hora estoura cota gratuita (quotaLimitPerHour = 2)
  fakeNow += 15_000;
  const s3 = await runtime.sync('mock_workspace');
  assert.equal(s3.ok, false);
  assert.equal(s3.rateLimited, true);

  // Próxima hora renova cota; erro 429 ativa backoff exponencial
  fakeNow += 61 * 60 * 1000;
  adapter.setFailMode('rate_limit');
  const s4 = await runtime.sync('mock_workspace');
  assert.equal(s4.ok, false);
  assert.equal(s4.backoffMs, 5_000);
  const blockedByBackoff = await runtime.sync('mock_workspace');
  assert.equal(blockedByBackoff.reason, 'backoff_active');
});

test('Framework 4 e 5: prioridade, silêncio, reunião/foco, agrupamento e mascaramento de aviso sensível', async () => {
  const fakeNow = Date.parse('2026-12-15T14:00:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });
  const spoken = [];
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    speakFn: async (txt) => { spoken.push(txt); return { ok: true }; },
    now: () => fakeNow
  });

  // info -> nunca fala, vai para briefing
  const evInfo = bus.emit({ type: 'mail.newsletter', source: 'google', title: 'Resumo semanal', priority: 'info' }).event;
  const rInfo = await voice.processEvent(evInfo, { nowDate: new Date(2026, 11, 15, 10, 0) });
  assert.equal(rInfo.decision, 'briefing_only');
  assert.equal(spoken.length, 0);

  // important durante reunião/foco -> adiado
  const evImp = bus.emit({ type: 'calendar.meeting', source: 'google', title: 'Alinhamento GEOP', priority: 'important' }).event;
  const rMeet = await voice.processEvent(evImp, { inMeeting: true, nowDate: new Date(2026, 11, 15, 10, 0) });
  assert.equal(rMeet.decision, 'deferred');
  assert.equal(spoken.length, 0);

  // urgent fala na hora mesmo em foco (salvo silêncio absoluto)
  const evUrg = bus.emit({ type: 'system.alert', source: 'hub', title: 'Reunião começando agora', priority: 'urgent' }).event;
  const rUrg = await voice.processEvent(evUrg, { inFocus: true, nowDate: new Date(2026, 11, 15, 10, 0) });
  assert.equal(rUrg.decision, 'spoken');
  assert.equal(spoken.length, 1);

  // Aviso sensível (código OTP / valor financeiro): mascarado e NÃO falado com tela bloqueada
  const evSens = bus.emit({
    type: 'mock.security_code',
    source: 'mock_workspace',
    title: 'Código OTP 948210 para transferência R$ 4.500,00',
    priority: 'urgent',
    sensitivity: 'sensitive'
  }).event;
  assert.equal(evSens.title.includes('948210'), false);
  assert.equal(evSens.title.includes('4.500,00'), false);

  const rLocked = await voice.processEvent(evSens, { screenLocked: true, nowDate: new Date(2026, 11, 15, 10, 0) });
  assert.equal(rLocked.decision, 'deferred');
  assert.equal(rLocked.reason, 'sensitive_context_blocked');

  // Quando tela está desbloqueada, fala apenas versão mascarada genérica sem vazar código/valor
  const rUnlocked = await voice.processEvent(evSens, { screenLocked: false, nowDate: new Date(2026, 11, 15, 10, 0) });
  assert.equal(rUnlocked.spoken, true);
  assert.equal(rUnlocked.spokenText.includes('948210'), false);
  assert.match(rUnlocked.spokenText, /Aviso sensível/i);
});

test('Framework 6, 7 e 8: comandos de voz seguros/sensíveis, confirmação ambígua recusada, interrupções e falha TTS/mic', async () => {
  const bus = new HubEventBus();
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  let statusRuns = 0;
  let mailRuns = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'device.get_status': async () => { statusRuns++; return { online: true }; },
      'gmail.send_mail': async (p) => { mailRuns++; return { sentTo: p.toEmail }; }
    }
  });

  let stopped = 0;
  let openedPanel = 0;
  const spoken = [];
  let failTts = false;
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    commandEngine: engine,
    speakFn: async (txt) => {
      if (failTts) throw new Error('TTS offline');
      spoken.push(txt);
      return { ok: true };
    },
    stopFn: () => { stopped++; },
    openPanelFn: () => { openedPanel++; }
  });

  // Comando seguro executa direto
  const safeRes = await voice.handleVoiceUtterance({
    transcript: 'status do pc',
    structuredIntent: { tool: 'device.get_status', params: {}, idempotencyKey: 'voice-status-1' }
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.executed, true);
  assert.equal(statusRuns, 1);

  // Transcrição incerta pede esclarecimento antes de executar
  const uncertain = await voice.handleVoiceUtterance({
    transcript: 'mandar email para [?] amanhã',
    confidence: 0.45,
    structuredIntent: { tool: 'gmail.send_mail', params: { toEmail: 'x@y.com', subject: 'Oi', body: 'Oi' } }
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.needsClarification, true);
  assert.equal(mailRuns, 0);

  // Comando sensível lê resumo derivado dos parâmetros reais e recusa "sim" ambíguo
  const sens = await voice.handleVoiceUtterance({
    transcript: 'enviar email para jean',
    structuredIntent: {
      tool: 'gmail.send_mail',
      provider: 'google',
      params: { toEmail: 'jean@empresa.com', subject: 'Cabos', body: 'Verificação às 13h' },
      idempotencyKey: 'voice-mail-1'
    }
  });
  assert.equal(sens.awaitingExplicitConfirmation, true);
  assert.match(sens.summary, /jean@empresa\.com/);
  assert.match(sens.summary, /Cabos/);

  const ambig = await voice.handleVoiceUtterance({ transcript: 'sim' });
  assert.equal(ambig.ok, false);
  assert.equal(ambig.ambiguousRefused, true);
  assert.equal(mailRuns, 0);

  // Interrupções: parar, repetir, abrir no painel, cancelar
  assert.equal((await voice.handleVoiceUtterance({ transcript: 'parar' })).action, 'stop');
  assert.equal(stopped, 1);
  assert.equal((await voice.handleVoiceUtterance({ transcript: 'repetir' })).action, 'repeat');
  assert.equal((await voice.handleVoiceUtterance({ transcript: 'abrir no painel' })).action, 'open_panel');
  assert.equal(openedPanel, 1);
  assert.equal((await voice.handleVoiceUtterance({ transcript: 'cancelar' })).action, 'cancel');
  assert.equal(mailRuns, 0);

  // Falha de microfone e falha de TTS degradam para painel sem travar comandos
  const micFail = await voice.handleVoiceUtterance({ micError: new Error('NotAllowedError') });
  assert.equal(micFail.degradedToPanel, true);

  failTts = true;
  const ttsDegraded = await voice.handleVoiceUtterance({
    transcript: 'status de novo',
    structuredIntent: { tool: 'device.get_status', params: {}, idempotencyKey: 'voice-status-2' }
  });
  assert.equal(ttsDegraded.ok, true);
  assert.equal(ttsDegraded.degradedToPanel, true);
  assert.equal(statusRuns, 2);
});

test('Framework 9 (Ponta a Ponta): evento do conector mock -> aviso falado -> voz cria/aprova/executa comando -> auditoria', async () => {
  const bus = new HubEventBus();
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  let executedMail = null;
  const engine = new CommandEngine(provider, {
    handlers: {
      'gmail.send_mail': async (p) => {
        executedMail = p;
        return { id: 'sent-e2e-1', sent: true };
      }
    }
  });

  const spoken = [];
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    commandEngine: engine,
    speakFn: async (txt) => { spoken.push(txt); return { ok: true }; }
  });

  const runtime = new ConnectorRuntime({ eventBus: bus });
  const adapter = createMockReferenceAdapter({
    pages: [{
      items: [{ id: 'msg-77' }],
      events: [{
        type: 'mock.approval_needed',
        title: 'Jean pediu confirmação da passagem de cabos',
        priority: 'important',
        externalRef: 'msg-77',
        suggestedCommand: {
          tool: 'gmail.send_mail',
          provider: 'google',
          params: { toEmail: 'jean@empresa.com', subject: 'Passagem de cabos', body: 'Confirmado para 13h.' }
        }
      }]
    }]
  });

  runtime.register(MOCK_REFERENCE_MANIFEST, adapter);
  runtime.connect('mock_workspace', { accountEmail: 'lucas@empresa.com' });

  // 1. Sync incremental emite evento normalizado (não executa ação sozinho!)
  const syncRes = await runtime.sync('mock_workspace');
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.emittedCount, 1);
  assert.equal(executedMail, null);

  // 2. Orquestrador de voz transforma o evento em aviso curto falado e auditado
  const ev = bus.list()[0];
  const alertRes = await voice.processEvent(ev, { nowDate: new Date(2026, 11, 15, 11, 0) });
  assert.equal(alertRes.spoken, true);
  assert.equal(spoken.length, 1);

  // 3. Usuário responde por voz pedindo a ação sugerida -> recebe resumo real e confirma explicitamente
  const reqRes = await voice.handleVoiceUtterance({
    transcript: 'responder o Jean confirmando',
    structuredIntent: { ...ev.suggestedCommand, idempotencyKey: 'e2e-reply-jean' }
  });
  assert.equal(reqRes.awaitingExplicitConfirmation, true);
  assert.equal(executedMail, null);

  const confirmRes = await voice.handleVoiceUtterance({ transcript: 'confirmar envio' });
  assert.equal(confirmRes.ok, true);
  assert.equal(confirmRes.action, 'approved');
  assert.equal(executedMail.toEmail, 'jean@empresa.com');

  // 4. Auditoria registra entrega do evento e desfecho do comando
  const cmdAudit = (await provider.listAudit(20)).map((a) => a.eventType);
  assert.equal(cmdAudit.includes('command.created'), true);
  assert.equal(cmdAudit.includes('approval.approved'), true);
  assert.equal(cmdAudit.includes('command.completed'), true);
  const evAudit = bus.listAudit(10).map((a) => a.action);
  assert.equal(evAudit.includes('delivery.voice.spoken'), true);
});
