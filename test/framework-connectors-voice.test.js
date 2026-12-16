const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  getConnector,
  registerConnector,
  unregisterConnector,
  validateConnectorManifest
} = require('../lib/connector-registry.js');
const { ConnectorRuntime } = require('../lib/connector-runtime.js');
const { MOCK_REFERENCE_MANIFEST, createMockReferenceAdapter } = require('../lib/connectors/mock-reference.js');
const { HubEventBus } = require('../lib/event-bus.js');
const { VoiceOrchestrator, buildPersonaSystemPrompt, createVoiceCommandIpcHandler } = require('../lib/voice-orchestrator.js');
const { CommandEngine } = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const { MuseHubConnectors } = require('../lib/hub-connectors.js');
const {
  authorizeAndRunBrokerTool,
  canonicalBrokerParamsHash,
  resolveAllowedOAuthScopes
} = require('../lib/broker-approval.js');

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
  assert.match(rUnlocked.spokenText, /notificação sensível|aviso sensível/i);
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

  // Comando seguro executa direto (com confiança real do STT)
  const safeRes = await voice.handleVoiceUtterance({
    transcript: 'status do pc',
    confidence: 0.95,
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
    confidence: 0.95,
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

  const ambig = await voice.handleVoiceUtterance({ transcript: 'sim', confidence: 0.95 });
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
    confidence: 0.95,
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

  // 3. Evento salvo NÃO retém params crus em suggestedCommand; usuário responde por voz com intenção explícita
  assert.equal(ev.suggestedCommand.tool, 'gmail.send_mail');
  assert.equal(ev.suggestedCommand.params, undefined);
  const reqRes = await voice.handleVoiceUtterance({
    transcript: 'responder o Jean confirmando',
    confidence: 0.95,
    structuredIntent: {
      tool: ev.suggestedCommand.tool,
      provider: ev.suggestedCommand.provider,
      params: { toEmail: 'jean@empresa.com', subject: 'Passagem de cabos', body: 'Confirmado para 13h.' },
      idempotencyKey: 'e2e-reply-jean'
    }
  });
  assert.equal(reqRes.awaitingExplicitConfirmation, true);
  assert.equal(executedMail, null);

  const confirmRes = await voice.handleVoiceUtterance({ transcript: 'confirmar envio', confidence: 0.95 });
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

test('Revisão 1: payload com OTP/token/e-mail não aparece no renderer nem no arquivo persistido em disco', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-evbus-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Storage em disco sem depender de Electron safeStorage — garante que segredos são removidos ANTES da gravação
  const diskStorage = {
    dir: tmpDir,
    _readJson: (fp, fallback) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : fallback),
    _writeJson: (fp, data) => {
      fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8');
    }
  };
  const bus = new HubEventBus({ storage: diskStorage });
  const em = bus.emit({
    type: 'mail.security_alert',
    source: 'google',
    priority: 'urgent',
    sensitivity: 'sensitive',
    title: 'Seu código 839201 de acesso',
    summary: 'Token secreto Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig enviado para lucas@empresa.com',
    payload: {
      otp: '839201',
      access_token: 'sk-secret-token-999',
      emailBody: 'Corpo confidencial com senha 445566 e R$ 12.500,00'
    },
    suggestedCommand: {
      tool: 'gmail.send_mail',
      provider: 'google',
      params: { toEmail: 'secret@empresa.com', body: 'Corpo privado 839201' }
    }
  });
  assert.equal(em.ok, true);

  // Renderer recebe apenas listClientSafe sem payload cru nem suggestedCommand.params
  const clientSafe = bus.listClientSafe({ limit: 5 });
  const safeJson = JSON.stringify(clientSafe);
  assert.equal(safeJson.includes('839201'), false);
  assert.equal(safeJson.includes('sk-secret-token-999'), false);
  assert.equal(safeJson.includes('Corpo confidencial'), false);
  assert.equal(safeJson.includes('secret@empresa.com'), false);
  assert.deepEqual(clientSafe[0].payload, {});

  // Arquivo persistido em disco (hub-events.json e hub-events-audit.json) também não contém segredos crus
  const eventsDisk = fs.readFileSync(path.join(tmpDir, 'hub-events.json'), 'utf8');
  assert.equal(eventsDisk.includes('839201'), false);
  assert.equal(eventsDisk.includes('sk-secret-token-999'), false);
  assert.equal(eventsDisk.includes('Corpo confidencial'), false);
  assert.equal(eventsDisk.includes('secret@empresa.com'), false);

  const auditDisk = fs.readFileSync(path.join(tmpDir, 'hub-events-audit.json'), 'utf8');
  assert.equal(auditDisk.includes('839201'), false);
  assert.equal(auditDisk.includes('sk-secret-token-999'), false);
});

test('Revisão 2: provedor OAuth novo sem allowlist é recusado; GitHub leitura não pede escopo repo', () => {
  const unknownOAuth = validateConnectorManifest({
    ...MOCK_REFERENCE_MANIFEST,
    id: 'unknown_saas',
    provider: 'unknown_saas',
    authType: 'oauth',
    minScopes: ['read']
  });
  assert.equal(unknownOAuth.ok, false);
  assert.match(unknownOAuth.error, /allowlist/i);

  const gh = getConnector('github');
  assert.ok(gh);
  assert.equal(gh.minScopes.includes('repo'), false);
  assert.deepEqual(gh.minScopes, ['read:user']);
  assert.equal(gh.writeTools['github.create_issue'].approvalLevel, 'required');
});

test('Revisão 3: write tool sem aprovação/risco/efeito é recusada no manifest e no executor', async () => {
  const badWrite = validateConnectorManifest({
    ...MOCK_REFERENCE_MANIFEST,
    id: 'bad_write_conn',
    writeTools: [
      { tool: 'bad.delete_all', approvalLevel: 'none', riskLevel: 'high', externalEffect: 'Apaga tudo' }
    ]
  });
  assert.equal(badWrite.ok, false);
  assert.match(badWrite.error, /approvalLevel/i);

  const missingEffect = validateConnectorManifest({
    ...MOCK_REFERENCE_MANIFEST,
    id: 'bad_write_conn_2',
    writeTools: [
      { tool: 'bad.post', approvalLevel: 'required', riskLevel: 'high', externalEffect: '' }
    ]
  });
  assert.equal(missingEffect.ok, false);

  // Executor real recusa write tool sem approvalId ou sem consumeApproval aprovado
  const bus = new HubEventBus();
  const runtime = new ConnectorRuntime({ eventBus: bus });
  let providerCalled = 0;
  runtime.register(MOCK_REFERENCE_MANIFEST, {
    executeWrite: async () => { providerCalled++; return { ok: true }; }
  });
  runtime.connect('mock_workspace', { accountEmail: 'lucas@empresa.com' });

  const noApproval = await runtime.executeWriteTool('mock_workspace', 'mock.send_reply', { to: 'x', text: 'oi' }, {});
  assert.equal(noApproval.ok, false);
  assert.equal(noApproval.requiresApproval, true);
  assert.equal(providerCalled, 0);

  const rejectedApproval = await runtime.executeWriteTool(
    'mock_workspace',
    'mock.send_reply',
    { to: 'x', text: 'oi' },
    { approvalId: 'appr-1', consumeApproval: async () => ({ ok: false, error: 'Aprovação inválida.' }) }
  );
  assert.equal(rejectedApproval.ok, false);
  assert.equal(providerCalled, 0);

  const okApproval = await runtime.executeWriteTool(
    'mock_workspace',
    'mock.send_reply',
    { to: 'x', text: 'oi' },
    { approvalId: 'appr-2', consumeApproval: async () => ({ ok: true }) }
  );
  assert.equal(okApproval.ok, true);
  assert.equal(providerCalled, 1);
});

test('Revisão 4: confirmação por voz com baixa confiança e pending expirado não aprovam', async () => {
  let fakeNow = Date.parse('2026-12-15T15:00:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  let sentCount = 0;
  const engine = new CommandEngine(provider, {
    handlers: { 'gmail.send_mail': async () => { sentCount++; return { ok: true }; } }
  });
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    commandEngine: engine,
    speakFn: async () => ({ ok: true }),
    now: () => fakeNow
  });

  const req = await voice.handleVoiceUtterance({
    transcript: 'enviar email',
    confidence: 0.95,
    structuredIntent: {
      tool: 'gmail.send_mail',
      provider: 'google',
      params: { toEmail: 'a@b.com', subject: 'Teste', body: 'Oi' },
      idempotencyKey: 'voice-conf-1'
    }
  });
  assert.equal(req.awaitingExplicitConfirmation, true);

  // Baixa confiança na frase de confirmação -> recusado
  const lowConf = await voice.handleVoiceUtterance({ transcript: 'confirmar envio', confidence: 0.55 });
  assert.equal(lowConf.ok, false);
  assert.equal(lowConf.lowConfidenceRefused, true);
  assert.equal(sentCount, 0);

  // Avança relógio além do TTL (90s) -> pending expira e não aprova
  fakeNow += 95_000;
  const expired = await voice.handleVoiceUtterance({ transcript: 'confirmar envio', confidence: 0.99 });
  assert.equal(expired.ok, false);
  assert.equal(expired.expired, true);
  assert.equal(sentCount, 0);
});

test('Revisão 5: pausar Google/Microsoft impede sync real e revogar para sync e limpa estado', async () => {
  const bus = new HubEventBus();
  const runtime = new ConnectorRuntime({ eventBus: bus });
  let googleCalls = 0;
  let revokedCalls = 0;
  runtime.register(getConnector('google'), {
    sync: async () => {
      googleCalls++;
      return { events: [{ type: 'calendar.event_upcoming', title: 'Daily', priority: 'important' }], nextCursor: 'c1' };
    },
    onRevoke: async () => { revokedCalls++; }
  });

  runtime.connect('google', { accountEmail: 'lucas@gmail.com', grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'] });
  const r1 = await runtime.sync('google');
  assert.equal(r1.ok, true);
  assert.equal(googleCalls, 1);

  runtime.setPaused('google', true);
  const rPaused = await runtime.sync('google');
  assert.equal(rPaused.ok, false);
  assert.equal(rPaused.reason, 'paused');
  assert.equal(googleCalls, 1);

  await runtime.revoke('google', { deleteDerived: true });
  assert.equal(revokedCalls, 1);
  const rRevoked = await runtime.sync('google');
  assert.equal(rRevoked.ok, false);
  assert.equal(googleCalls, 1);
});

test('Revisão 6: eventos distintos sem dedupKey/externalRef não são suprimidos indevidamente', () => {
  const fakeNow = Date.parse('2026-12-15T16:00:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });

  const e1 = bus.emit({ type: 'mail.new', source: 'google', title: 'Fatura de energia', priority: 'important' });
  const e2 = bus.emit({ type: 'mail.new', source: 'google', title: 'Convite reunião GEOP', priority: 'important' });
  assert.equal(e1.deduplicated, false);
  assert.equal(e2.deduplicated, false);
  assert.equal(bus.list().length, 2);

  // Mesmo título dentro da janela curta de 60s dedupa
  const e3 = bus.emit({ type: 'mail.new', source: 'google', title: 'Convite reunião GEOP', priority: 'important' });
  assert.equal(e3.deduplicated, true);
  assert.equal(bus.list().length, 2);
});

test('Revisão 7: aviso adiado drena ao sair de foco/reunião/silêncio e urgent respeita silêncio absoluto', async () => {
  const fakeNow = Date.parse('2026-12-15T16:10:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });
  const spoken = [];
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    speakFn: async (txt) => { spoken.push(txt); return { ok: true }; },
    now: () => fakeNow
  });

  // Urgent em silêncio absoluto (sem regra explícita allowUrgentDuringAbsoluteSilence) -> NÃO fura
  const evUrg = bus.emit({ type: 'system.alert', source: 'hub', title: 'Alerta urgente', priority: 'urgent' }).event;
  const rAbs = await voice.processEvent(evUrg, { absoluteSilence: true, nowDate: new Date(2026, 11, 15, 13, 10) });
  assert.equal(rAbs.decision, 'deferred');
  assert.equal(rAbs.reason, 'absolute_silence');
  assert.equal(spoken.length, 0);

  // Important em reunião -> adiado
  const evImp = bus.emit({ type: 'calendar.event_upcoming', source: 'google', title: 'Revisão sprint', priority: 'important' }).event;
  const rMeet = await voice.processEvent(evImp, { inMeeting: true, nowDate: new Date(2026, 11, 15, 13, 10) });
  assert.equal(rMeet.decision, 'deferred');
  assert.equal(voice.deferredQueue.length, 2);

  // Saiu de silêncio e reunião -> drainDeferred entrega os avisos pendentes em resumo consolidado
  const drained = await voice.drainDeferred({ inMeeting: false, absoluteSilence: false, nowDate: new Date(2026, 11, 15, 13, 15) });
  assert.equal(drained.drained, 2);
  assert.equal(drained.spoken, true);
  assert.equal(voice.deferredQueue.length, 0);
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /senhor/i);
});

test('Revisão 8: persona J.A.R.V.I.S. chama de "senhor", varia formulação e só comenta entorno autorizado', async () => {
  const fakeNow = Date.parse('2026-12-15T16:30:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });
  const spoken = [];
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    speakFn: async (txt) => { spoken.push(txt); return { ok: true }; },
    now: () => fakeNow
  });

  const e1 = bus.emit({ type: 'calendar.meeting', source: 'google', title: 'Alinhamento com Jean', priority: 'important' }).event;
  const e2 = bus.emit({ type: 'calendar.meeting', source: 'google', title: 'Revisão de orçamento', priority: 'important' }).event;

  // Entorno NÃO autorizado não deve entrar na fala
  const r1 = await voice.processEvent(e1, {
    nowDate: new Date(2026, 11, 15, 13, 30),
    verifiedEnvironment: { authorized: false, note: 'Câmera detectou xícara' }
  });
  const r2 = await voice.processEvent(e2, {
    nowDate: new Date(2026, 11, 15, 13, 31),
    verifiedEnvironment: { authorized: true, note: 'Agenda livre nos próximos 30 minutos' }
  });

  assert.match(r1.spokenText, /senhor/i);
  assert.match(r2.spokenText, /senhor/i);
  assert.equal(r1.spokenText.includes('xícara'), false);
  assert.equal(r2.spokenText.includes('Agenda livre'), true);
  // Verifica variação de formulação (aberturas diferentes entre falas consecutivas)
  assert.notEqual(r1.spokenText.slice(0, 18), r2.spokenText.slice(0, 18));
});

test('Revisão 9: authorizeAndRunBrokerTool detecta erro retornado pela RPC finalizeCommand (não só throw)', async () => {
  const params = { toEmail: 'dest@empresa.com', subject: 'Assunto', body: 'Corpo' };
  const hash = canonicalBrokerParamsHash('google', 'gmail.send_mail', params);
  const res = await authorizeAndRunBrokerTool({
    userId: 'user-lucas',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params,
    approvalId: '11111111-1111-4111-8111-111111111111',
    consumeApproval: async ({ paramsHash }) => {
      assert.equal(paramsHash, hash);
      return { ok: true, commandId: 'cmd-1', lease: 'lease-1' };
    },
    runProvider: async () => ({ id: 'msg-1' }),
    finalizeCommand: async () => ({ ok: false, error: 'RPC finalize falhou no banco' })
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 502);
  assert.equal(res.outcome, 'unknown');
  assert.equal(res.finalizeFailed, true);
});

test('Revisão 10 (contrato SQL): migration hub_events bloqueia escrita direta e usa RPCs service_role', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'migrations', '20261215_framework_events_connectors.sql'),
    'utf8'
  );
  assert.match(sql, /REVOKE ALL ON TABLE public\.hub_events FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT SELECT ON TABLE public\.hub_events TO authenticated/i);
  assert.match(sql, /CREATE POLICY hub_events_select_own/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.hub_emit_event/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.hub_mark_event_delivery/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.hub_emit_event.*TO service_role/i);
  assert.equal(/ALTER TABLE\s+public\.(tasks|reminders|email_drafts|contacts|delegated_tasks|user_files|messages|user_sync_tokens|user_profiles)/i.test(sql), false);
});

test('Revisão2-1 e 2: sem confidence do STT confirmação sensível não aprova; main.js não fabrica confiança', async () => {
  const bus = new HubEventBus();
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  let sentCount = 0;
  const engine = new CommandEngine(provider, {
    handlers: { 'gmail.send_mail': async () => { sentCount++; return { ok: true }; } }
  });
  const voice = new VoiceOrchestrator({ eventBus: bus, commandEngine: engine, speakFn: async () => ({ ok: true }) });

  await voice.handleVoiceUtterance({
    transcript: 'enviar email',
    confidence: 0.95,
    structuredIntent: {
      tool: 'gmail.send_mail',
      provider: 'google',
      params: { toEmail: 'dest@empresa.com', subject: 'Teste', body: 'Corpo' },
      idempotencyKey: 'no-conf-1'
    }
  });

  // Sem confidence (undefined / null) -> RECUSADO e pede confirmação visual no painel
  const noConf = await voice.handleVoiceUtterance({ transcript: 'confirmar envio' });
  assert.equal(noConf.ok, false);
  assert.equal(noConf.missingConfidenceRefused, true);
  assert.equal(noConf.requiresVisualConfirmation, true);
  assert.equal(sentCount, 0);

  // Verifica que main.js usa createVoiceCommandIpcHandler e não fabrica default 0.9/1.0 no IPC drawer:voice-command
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(mainSrc, /ipcMain\.handle\('drawer:voice-command',\s*createVoiceCommandIpcHandler\(/);
  assert.equal(/drawer:voice-command[\s\S]{0,300}0\.9/.test(mainSrc), false);
});

test('Revisão2-3: ConnectorRuntime checa adapter antes de consumir aprovação e CommandEngine executa connector.execute_write com aprovação', async () => {
  const bus = new HubEventBus();
  const runtime = new ConnectorRuntime({ eventBus: bus });
  let consumeCalls = 0;

  // Sem adapter.executeWrite -> falha ANTES de consumir aprovação!
  runtime.register(MOCK_REFERENCE_MANIFEST, { sync: async () => ({ items: [] }) });
  runtime.connect('mock_workspace', { accountEmail: 'lucas@empresa.com' });
  const noAdapter = await runtime.executeWriteTool('mock_workspace', 'mock.send_reply', { to: 'a' }, {
    approvalId: 'appr-unused',
    consumeApproval: async () => { consumeCalls++; return { ok: true }; }
  });
  assert.equal(noAdapter.ok, false);
  assert.equal(consumeCalls, 0);

  // Agora com adapter real ligado ao CommandEngine via connector.execute_write
  let executedArgs = null;
  runtime.register(MOCK_REFERENCE_MANIFEST, {
    executeWrite: async (toolName, params) => {
      executedArgs = { toolName, params };
      return { delivered: true };
    }
  });
  runtime.connect('mock_workspace', { accountEmail: 'lucas@empresa.com' });

  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  const engine = new CommandEngine(provider, {
    handlers: {
      'connector.execute_write': async (params, command) => {
        const res = await runtime.executeWriteTool(params.connectorId, params.toolName, params.toolParams, {
          approvalId: command.approvalId || 'appr-ok',
          consumeApproval: async () => ({ ok: command.status === 'running' })
        });
        if (!res.ok) throw new Error(res.error);
        return res.data;
      }
    }
  });

  const sub = await engine.submitCommand({
    tool: 'connector.execute_write',
    params: { connectorId: 'google', toolName: 'gmail.create_draft', toolParams: { toEmail: 'a@b.com', subject: 'Teste' } },
    sourceChannel: 'desktop',
    idempotencyKey: 'conn-write-1'
  });
  assert.equal(sub.command.status, 'awaiting_approval');
  assert.equal(executedArgs, null);

  // Registra adapter de escrita mockado para google nesta instância de runtime de teste
  runtime.register(getConnector('google'), {
    executeWrite: async (toolName, params) => {
      executedArgs = { toolName, params };
      return { delivered: true };
    }
  });
  runtime.connect('google', { accountEmail: 'lucas@gmail.com' });

  const dec = await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop', executeIfApproved: true });
  assert.equal(dec.ok, true);
  assert.equal(executedArgs.toolName, 'gmail.create_draft');
});

test('Revisão2-4: OAuth sem escopos pedidos devolve APENAS leitura mínima (menor privilégio)', () => {
  const msDefault = resolveAllowedOAuthScopes('microsoft', undefined);
  assert.equal(msDefault.ok, true);
  assert.equal(msDefault.scopes.includes('Mail.Read'), true);
  assert.equal(msDefault.scopes.includes('Calendars.Read'), true);
  assert.equal(msDefault.scopes.includes('Mail.ReadWrite'), false);
  assert.equal(msDefault.scopes.includes('Calendars.ReadWrite'), false);

  const msEmpty = resolveAllowedOAuthScopes('microsoft', []);
  assert.deepEqual(msEmpty.scopes, msDefault.scopes);

  const ggDefault = resolveAllowedOAuthScopes('google', undefined);
  assert.equal(ggDefault.ok, true);
  assert.equal(ggDefault.scopes.includes('https://www.googleapis.com/auth/gmail.readonly'), true);
  assert.equal(ggDefault.scopes.includes('https://www.googleapis.com/auth/gmail.send'), false);
  assert.equal(ggDefault.scopes.includes('https://www.googleapis.com/auth/gmail.compose'), false);

  assert.equal(getConnector('microsoft').minScopes.includes('Mail.ReadWrite'), false);
  assert.equal(getConnector('google').minScopes.includes('https://www.googleapis.com/auth/gmail.send'), false);
});

test('Revisão2-5: lembrete recorrente e evento reagendado não são suprimidos; fila deferred limita, expira e não duplica', async () => {
  let fakeNow = Date.parse('2026-12-15T17:00:00Z');
  const bus = new HubEventBus({ now: () => fakeNow });

  // Lembrete recorrente com mesmo externalRef mas occurrenceKey diferente -> NÃO suprime
  const r1 = bus.emit({ type: 'reminder.due', source: 'local-reminders', title: 'Daily', externalRef: 'reminder:1', occurrenceKey: '2026-12-16T09:00', priority: 'urgent' });
  const r2 = bus.emit({ type: 'reminder.due', source: 'local-reminders', title: 'Daily', externalRef: 'reminder:1', occurrenceKey: '2026-12-17T09:00', priority: 'urgent' });
  assert.equal(r1.deduplicated, false);
  assert.equal(r2.deduplicated, false);

  // Evento de agenda reagendado com mesmo externalRef e novo scheduledAt -> NÃO suprime
  const c1 = bus.emit({ type: 'calendar.event_upcoming', source: 'google', title: 'Reunião', externalRef: 'google:event:99', scheduledAt: '2026-12-16T14:00Z', priority: 'important' });
  const c2 = bus.emit({ type: 'calendar.event_upcoming', source: 'google', title: 'Reunião', externalRef: 'google:event:99', scheduledAt: '2026-12-16T16:00Z', priority: 'important' });
  assert.equal(c1.deduplicated, false);
  assert.equal(c2.deduplicated, false);

  // Fila deferred: não duplica mesmo event.id, respeita maxDeferred e expira após deferredTtlMs
  const voice = new VoiceOrchestrator({
    eventBus: bus,
    speakFn: async () => ({ ok: true }),
    now: () => fakeNow,
    config: { maxDeferred: 2, deferredTtlMs: 60_000 }
  });
  await voice.processEvent(c1.event, { inMeeting: true, nowDate: new Date(fakeNow) });
  await voice.processEvent(c1.event, { inMeeting: true, nowDate: new Date(fakeNow) });
  assert.equal(voice.deferredQueue.length, 1);

  await voice.processEvent(c2.event, { inMeeting: true, nowDate: new Date(fakeNow) });
  const c3 = bus.emit({ type: 'calendar.event_upcoming', source: 'google', title: 'Outro', externalRef: 'google:event:100', priority: 'important' }).event;
  await voice.processEvent(c3, { inMeeting: true, nowDate: new Date(fakeNow) });
  assert.equal(voice.deferredQueue.length, 2); // respeitou maxDeferred=2

  // Avança além de deferredTtlMs -> expurgados ao drenar
  fakeNow += 120_000;
  const drained = await voice.drainDeferred({ inMeeting: false, nowDate: new Date(fakeNow) });
  assert.equal(drained.drained, 0);
  assert.equal(voice.deferredQueue.length, 0);
});

test('Revisão2-6: allowlist de payload descarta campos extras, re-sanitiza legado e expira mapa efêmero', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-evlegacy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Grava um hub-events.json LEGADO contaminado com payload cru e suggestedCommand.params
  const legacyEvents = [{
    id: 'legacy-1',
    dedupKey: 'leg-1',
    type: 'mail.new',
    source: 'google',
    accountLabel: 'lucas@empresa.com',
    priority: 'important',
    sensitivity: 'personal',
    title: 'Legado com lucas@empresa.com',
    safeSummary: 'Resumo com código 991122',
    payload: { kind: 'mail', count: 3, rawBody: 'SEGREDO_LEGADO_CRU', customSecret: 'XYZ123' },
    suggestedCommand: { tool: 'gmail.send_mail', provider: 'google', params: { body: 'TEXTO_VAZADO' } },
    delivery: { panel: 'delivered', voice: 'pending', hub: 'delivered', briefing: 'skipped' }
  }];
  fs.writeFileSync(path.join(tmpDir, 'hub-events.json'), JSON.stringify(legacyEvents), 'utf8');

  let fakeNow = Date.parse('2026-12-15T18:00:00Z');
  const diskStorage = {
    dir: tmpDir,
    _readJson: (fp, fallback) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : fallback),
    _writeJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8')
  };

  // Ao carregar, o legado é re-sanitizado e regravado limpo no disco
  const bus = new HubEventBus({ storage: diskStorage, now: () => fakeNow, ephemeralTtlMs: 30_000 });
  const diskAfter = fs.readFileSync(path.join(tmpDir, 'hub-events.json'), 'utf8');
  assert.equal(diskAfter.includes('SEGREDO_LEGADO_CRU'), false);
  assert.equal(diskAfter.includes('XYZ123'), false);
  assert.equal(diskAfter.includes('TEXTO_VAZADO'), false);
  assert.equal(diskAfter.includes('lucas@empresa.com'), false);
  assert.equal(bus.list()[0].payload.kind, 'mail');
  assert.equal(bus.list()[0].payload.count, 3);
  assert.equal(bus.list()[0].payload.rawBody, undefined);

  // markDelivery mascara segredos no reason
  bus.markDelivery('legacy-1', 'voice', 'deferred', { reason: 'falha para lucas@empresa.com' });
  const auditDisk = fs.readFileSync(path.join(tmpDir, 'hub-events-audit.json'), 'utf8');
  assert.equal(auditDisk.includes('lucas@empresa.com'), false);

  // TTL do mapa efêmero de comandos sugeridos
  const em = bus.emit({
    type: 'mail.reply',
    source: 'google',
    title: 'Responder',
    priority: 'important',
    suggestedCommand: { tool: 'gmail.send_mail', params: { toEmail: 'a@b.com' } }
  });
  assert.ok(bus.getEphemeralSuggestedCommand(em.event.id));
  fakeNow += 35_000;
  assert.equal(bus.getEphemeralSuggestedCommand(em.event.id), null);
});

test('Revisão2-7 e 8: broker /revoke checa finalize, persona vem do system prompt, entorno sem fonte diz indisponível e roteiro staging existe', () => {
  const brokerSrc = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions', 'oauth-broker', 'index.ts'), 'utf8');
  assert.match(brokerSrc, /PROVIDER_MIN_READ_SCOPES/);
  assert.match(brokerSrc, /Revogação executada, mas falhou ao finalizar/);
  assert.match(brokerSrc, /outcome:\s*'unknown',\s*finalizeFailed:\s*true/);

  const prompt = buildPersonaSystemPrompt();
  assert.match(prompt, /senhor/i);
  assert.match(prompt, /entorno/i);

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(mainSrc, /buildPersonaSystemPrompt\(\)/);

  const voice = new VoiceOrchestrator({ eventBus: new HubEventBus() });
  const noEnv = voice.describeEnvironment({ verifiedEnvironment: null });
  assert.equal(noEnv.available, false);
  assert.match(noEnv.message, /não possuo fonte real autorizada/i);

  const rlsSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'tests', 'rls_validation.sql'), 'utf8');
  assert.match(rlsSql, /SET LOCAL ROLE authenticated/i);
  assert.match(rlsSql, /SET LOCAL ROLE anon/i);
  assert.match(rlsSql, /SET LOCAL ROLE service_role/i);
  assert.match(rlsSql, /audit_log/i);

  const runbook = fs.readFileSync(path.join(__dirname, '..', 'docs', 'staging-rls-runbook.md'), 'utf8');
  assert.match(runbook, /PENDENTE DE EXECUÇÃO EM SUPABASE DESCARTÁVEL/i);
  assert.match(runbook, /20261211_fase1_hub_comandos\.sql/);
});

test('Revisão3-1: assinatura de hub_emit_event na migration bate com rls_validation.sql e CI valida Deno', () => {
  const migSql = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'migrations', '20261215_framework_events_connectors.sql'),
    'utf8'
  );
  const rlsSql = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'tests', 'rls_validation.sql'),
    'utf8'
  );
  const fnMatch = migSql.match(/CREATE OR REPLACE FUNCTION public\.hub_emit_event\(([\s\S]*?)\)\s*RETURNS jsonb/i);
  assert.ok(fnMatch, 'Assinatura de hub_emit_event não encontrada na migration');
  const migParams = Array.from(fnMatch[1].matchAll(/\b(p_[a-z0-9_]+)\b/g)).map((m) => m[1]);
  assert.deepEqual(migParams.slice(0, 4), ['p_user_id', 'p_dedup_key', 'p_type', 'p_source']);

  // Confirma que rls_validation.sql usa parâmetros nomeados compatíveis com a migration e lê eventId
  for (const p of ['p_user_id', 'p_dedup_key', 'p_type', 'p_source', 'p_category', 'p_priority', 'p_sensitivity', 'p_title_enc', 'p_safe_summary_enc', 'p_external_ref']) {
    assert.equal(migParams.includes(p), true, `Parâmetro ${p} ausente na migration`);
    assert.match(rlsSql, new RegExp(`${p}\\s*=>`), `Parâmetro ${p} ausente em rls_validation.sql`);
  }
  assert.match(rlsSql, /->>'eventId'/);
  assert.match(rlsSql, /FROM auth\.users/i);
  assert.match(rlsSql, /UPDATE public\.hub_events/i);
  assert.match(rlsSql, /DELETE FROM public\.hub_events/i);
  assert.match(rlsSql, /public\.oauth_connections/i);
  assert.match(rlsSql, /public\.oauth_tokens/i);

  const ciYml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /deno check supabase\/functions\/oauth-broker\/index\.ts/);
});

test('Revisão3-2 e 3: handler ok:false nunca vira completed; connector.execute_write valida toolParams e mascara resumo', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  const engine = new CommandEngine(provider, {
    handlers: {
      'device.get_status': async () => ({ ok: false, error: 'Falha controlada do executor' })
    }
  });

  const sub = await engine.submitCommand({
    tool: 'device.get_status',
    params: {},
    sourceChannel: 'desktop',
    idempotencyKey: 'ok-false-1'
  });
  const exec = await engine.executeCommand(sub.command.id, { channel: 'desktop' });
  assert.equal(exec.ok, false);
  assert.equal(exec.command.status, 'failed');

  // Validações estritas de connector.execute_write
  const badParams = await engine.submitCommand({
    tool: 'connector.execute_write',
    params: { connectorId: 'google', toolName: 'gmail.create_draft', toolParams: ['array-invalido'] },
    sourceChannel: 'desktop',
    idempotencyKey: 'bad-cw-1'
  });
  assert.equal(badParams.ok, false);

  const readToolAsWrite = await engine.submitCommand({
    tool: 'connector.execute_write',
    params: { connectorId: 'microsoft', toolName: 'outlook.list_events', toolParams: {} },
    sourceChannel: 'desktop',
    idempotencyKey: 'bad-cw-2'
  });
  assert.equal(readToolAsWrite.ok, false);

  // Resumo canônico mostra parâmetros reais relevantes e mascara segredo/e-mail
  const goodWrite = await engine.submitCommand({
    tool: 'connector.execute_write',
    params: {
      connectorId: 'google',
      toolName: 'gmail.create_draft',
      toolParams: { subject: 'Relatório GEOP', recipient: 'jean@empresa.com', token: 'segredo-123' }
    },
    sourceChannel: 'desktop',
    idempotencyKey: 'good-cw-1'
  });
  assert.equal(goodWrite.ok, true);
  assert.match(goodWrite.approval.summary, /Relatório GEOP/);
  assert.match(goodWrite.approval.summary, /\[e-mail oculto\]/);
  assert.match(goodWrite.approval.summary, /token=\[oculto\]/);
  assert.equal(goodWrite.approval.summary.includes('segredo-123'), false);
});

test('Revisão3-4: re-sanitização legada descarta campos desconhecidos top-level e mascara accountId/externalRef', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-evstrict-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(tmpDir, 'hub-events.json'), JSON.stringify([{
    id: 'leg-strict-1',
    dedupKey: 'dk-1',
    type: 'mail.new',
    source: 'google',
    accountId: 'lucas@empresa.com',
    externalRef: 'mail:lucas@empresa.com',
    priority: 'important',
    sensitivity: 'personal',
    title: 'Aviso',
    safeSummary: 'Resumo',
    rawEmailDump: 'CAMPO_DESCONHECIDO_CRU',
    extraSecretField: 'VAZAMENTO_TOP_LEVEL'
  }]), 'utf8');

  fs.writeFileSync(path.join(tmpDir, 'hub-events-audit.json'), JSON.stringify([{
    eventId: 'leg-strict-1',
    action: 'event.received',
    at: '2026-12-15T10:00:00Z',
    rawTokenDump: 'TOKEN_AUDIT_LEGADO'
  }]), 'utf8');

  const diskStorage = {
    dir: tmpDir,
    _readJson: (fp, fallback) => (fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : fallback),
    _writeJson: (fp, data) => fs.writeFileSync(fp, JSON.stringify(data, null, 2), 'utf8')
  };

  const bus = new HubEventBus({ storage: diskStorage });
  const eventsDisk = fs.readFileSync(path.join(tmpDir, 'hub-events.json'), 'utf8');
  const auditDisk = fs.readFileSync(path.join(tmpDir, 'hub-events-audit.json'), 'utf8');

  assert.equal(eventsDisk.includes('CAMPO_DESCONHECIDO_CRU'), false);
  assert.equal(eventsDisk.includes('VAZAMENTO_TOP_LEVEL'), false);
  assert.equal(eventsDisk.includes('lucas@empresa.com'), false);
  assert.equal(auditDisk.includes('TOKEN_AUDIT_LEGADO'), false);

  const listed = bus.list();
  assert.equal(listed[0].rawEmailDump, undefined);
  assert.equal(listed[0].accountId.includes('lucas@empresa.com'), false);
  assert.equal(listed[0].externalRef.includes('lucas@empresa.com'), false);
});

test('Revisão3-5 e 6: broker recusa escrita no primeiro consentimento; revoke checa erros de persistência e erro+finalizeFailed retorna unknown', async () => {
  // Primeiro consentimento RECUSA escopo de escrita mesmo chamado direto
  const msWriteFirst = resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.ReadWrite']);
  assert.equal(msWriteFirst.ok, false);
  assert.equal(msWriteFirst.status, 403);

  const ggWriteFirst = resolveAllowedOAuthScopes('google', ['https://www.googleapis.com/auth/gmail.send']);
  assert.equal(ggWriteFirst.ok, false);
  assert.equal(ggWriteFirst.status, 403);

  // Incremental sem conexão ativa -> recusado; com conexão ativa -> permitido
  const incNoConn = resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.ReadWrite'], { consentMode: 'incremental', hasActiveConnection: false });
  assert.equal(incNoConn.ok, false);
  assert.equal(incNoConn.status, 403);

  const incActive = resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.ReadWrite'], { consentMode: 'incremental', hasActiveConnection: true });
  assert.equal(incActive.ok, true);

  // Caminho de erro do provedor + finalizeFailed -> outcome 'unknown' consistente
  const params = { toEmail: 'a@b.com', subject: 'Oi', body: 'Corpo' };
  const errAndFinFail = await authorizeAndRunBrokerTool({
    userId: 'user-lucas',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params,
    approvalId: '11111111-1111-4111-8111-111111111111',
    consumeApproval: async () => ({ ok: true, commandId: 'cmd-2', lease: 'lease-2' }),
    runProvider: async () => { throw new Error('Provider 500'); },
    finalizeCommand: async () => ({ ok: false, error: 'DB down' })
  });
  assert.equal(errAndFinFail.ok, false);
  assert.equal(errAndFinFail.outcome, 'unknown');
  assert.equal(errAndFinFail.finalizeFailed, true);

  // Contrato do revoke no oauth-broker checa erros de delete/update/provider
  const brokerSrc = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions', 'oauth-broker', 'index.ts'), 'utf8');
  assert.match(brokerSrc, /if \(delErr\) throw new Error/);
  assert.match(brokerSrc, /if \(updErr\) throw new Error/);
  assert.match(brokerSrc, /if \(!revRes\.ok && revRes\.status !== 400\)/);
});

test('Revisão3-7: dedup combina ocorrência+horário+atualização+versão; structuredIntent exige confiança e não ignora pending sensível', async () => {
  const bus = new HubEventBus();
  // Mesmo externalRef e mesmo occurrenceKey, mas updatedAt diferente -> NÃO suprime!
  const a1 = bus.emit({
    type: 'calendar.event_upcoming',
    source: 'google',
    title: 'Alinhamento',
    externalRef: 'google:event:55',
    occurrenceKey: 'occ-1',
    scheduledAt: '2026-12-16T10:00Z',
    updatedAt: '2026-12-15T10:00Z',
    version: 1,
    priority: 'important'
  });
  const a2 = bus.emit({
    type: 'calendar.event_upcoming',
    source: 'google',
    title: 'Alinhamento',
    externalRef: 'google:event:55',
    occurrenceKey: 'occ-1',
    scheduledAt: '2026-12-16T10:00Z',
    updatedAt: '2026-12-15T11:30Z',
    version: 2,
    priority: 'important'
  });
  assert.equal(a1.deduplicated, false);
  assert.equal(a2.deduplicated, false);

  // structuredIntent sem aprovação NÃO executa sem confiança real
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  let statusRuns = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'device.get_status': async () => { statusRuns++; return { ok: true }; },
      'gmail.send_mail': async () => ({ ok: true })
    }
  });
  const voice = new VoiceOrchestrator({ eventBus: bus, commandEngine: engine, speakFn: async () => ({ ok: true }) });

  const noConfSafe = await voice.handleVoiceUtterance({
    transcript: 'status do pc',
    structuredIntent: { tool: 'device.get_status', params: {}, idempotencyKey: 'no-conf-safe-1' }
  });
  assert.equal(noConfSafe.ok, false);
  assert.equal(noConfSafe.missingConfidenceRefused, true);
  assert.equal(statusRuns, 0);

  // Nova structuredIntent NÃO ignora confirmação pendente sensível ativa
  const sensReq = await voice.handleVoiceUtterance({
    transcript: 'enviar email',
    confidence: 0.95,
    structuredIntent: {
      tool: 'gmail.send_mail',
      provider: 'google',
      params: { toEmail: 'a@b.com', subject: 'S', body: 'B' },
      idempotencyKey: 'sens-pend-1'
    }
  });
  assert.equal(sensReq.awaitingExplicitConfirmation, true);

  const hijacked = await voice.handleVoiceUtterance({
    transcript: 'status do pc',
    confidence: 0.99,
    structuredIntent: { tool: 'device.get_status', params: {}, idempotencyKey: 'hijack-1' }
  });
  assert.equal(hijacked.ok, false);
  assert.equal(hijacked.pendingConfirmationActive, true);
  assert.equal(statusRuns, 0);
});

test('Revisão4-1: CI workflow é YAML limpo com lint, deno check, check:html e npm test', () => {
  const ciYml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /run:\s*npm run lint/);
  assert.match(ciYml, /run:\s*deno check supabase\/functions\/oauth-broker\/index\.ts/);
  assert.match(ciYml, /run:\s*npm run check:html/);
  assert.match(ciYml, /run:\s*npm test/);
  // Garante que não existe inline node -e com objeto YAML quebrando o parser
  assert.equal(/run:\s*node -e .*\{.*:.*\}/.test(ciYml), false);
});

test('Revisão4-2: handler IPC real drawer:voice-command recusa confirmação sensível sem confidence real', async () => {
  const bus = new HubEventBus();
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  let sentCount = 0;
  const engine = new CommandEngine(provider, {
    handlers: { 'gmail.send_mail': async () => { sentCount++; return { ok: true }; } }
  });
  const voice = new VoiceOrchestrator({ eventBus: bus, commandEngine: engine, speakFn: async () => ({ ok: true }) });
  const ipcHandler = createVoiceCommandIpcHandler({ getOrchestrator: () => voice, getContext: () => ({ verifiedEnvironment: null }) });

  const req = await ipcHandler(null, {
    transcript: 'enviar email',
    confidence: 0.95,
    structuredIntent: {
      tool: 'gmail.send_mail',
      provider: 'google',
      params: { toEmail: 'dest@empresa.com', subject: 'Assunto', body: 'Corpo' },
      idempotencyKey: 'ipc-voice-1'
    }
  });
  assert.equal(req.awaitingExplicitConfirmation, true);

  // Sem confidence no payload IPC -> recusado, pede confirmação visual
  const noConf = await ipcHandler(null, { transcript: 'confirmar envio' });
  assert.equal(noConf.ok, false);
  assert.equal(noConf.missingConfidenceRefused, true);
  assert.equal(noConf.requiresVisualConfirmation, true);
  assert.equal(sentCount, 0);

  // Confidence inválido (string) -> recusado
  const strConf = await ipcHandler(null, { transcript: 'confirmar envio', confidence: '0.95' });
  assert.equal(strConf.ok, false);
  assert.equal(strConf.missingConfidenceRefused, true);
  assert.equal(sentCount, 0);
});

test('Revisão4-3: resumo exibe conteúdo material mascarado, callback OAuth/revoke checam erros e RLS cobre 6 tabelas', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-lucas' });
  const engine = new CommandEngine(provider);
  const sub = await engine.submitCommand({
    tool: 'connector.execute_write',
    params: {
      connectorId: 'google',
      toolName: 'gmail.create_draft',
      toolParams: {
        subject: 'Pagamento',
        body: 'Transferir R$ 5.000,00 para lucas@empresa.com',
        token: 'tok-secret-999'
      }
    },
    sourceChannel: 'desktop',
    idempotencyKey: 'mat-summary-1'
  });
  assert.equal(sub.ok, true);
  assert.match(sub.approval.summary, /body=Transferir R\$ \[valor oculto\] para \[e-mail oculto\]/);
  assert.match(sub.approval.summary, /token=\[oculto\]/);
  assert.equal(sub.approval.summary.includes('5.000,00'), false);
  assert.equal(sub.approval.summary.includes('tok-secret-999'), false);

  // Broker callback e revoke reconciliação
  const brokerSrc = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions', 'oauth-broker', 'index.ts'), 'utf8');
  assert.match(brokerSrc, /unexpectedScopes/);
  assert.match(brokerSrc, /if \(tokUpsertErr\)/);
  assert.match(brokerSrc, /if \(audErr\)/);
  assert.match(brokerSrc, /reconciliationRequired/);

  // Cliente MuseHubConnectors propaga outcome/finalizeFailed/reconciliationRequired sem mascarar erro como sucesso
  const origFetch = global.fetch;
  try {
    global.fetch = async () => ({
      ok: false,
      status: 502,
      json: async () => ({
        ok: false,
        outcome: 'unknown',
        reconciliationRequired: true,
        finalizeFailed: true,
        error: 'Estado divergente'
      })
    });
    const fakeSync = {
      user: { id: 'u1' },
      config: { url: 'https://example.supabase.co', publishableKey: 'pk' },
      supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) } }
    };
    const hc = new MuseHubConnectors(fakeSync);
    const rev = await hc.revokeConnection('google', { approvalId: '11111111-1111-4111-8111-111111111111' });
    assert.equal(rev.ok, false);
    assert.equal(rev.outcome, 'unknown');
    assert.equal(rev.reconciliationRequired, true);
    assert.equal(rev.finalizeFailed, true);
  } finally {
    global.fetch = origFetch;
  }

  // Script RLS usa v_run_id, linha real em oauth_tokens, UPDATE/DELETE em commands/approvals/audit_log e anon nas 7 tabelas
  const rlsSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'tests', 'rls_validation.sql'), 'utf8');
  assert.match(rlsSql, /v_run_id/);
  assert.match(rlsSql, /INSERT INTO public\.oauth_tokens/i);
  assert.match(rlsSql, /UPDATE public\.commands/i);
  assert.match(rlsSql, /DELETE FROM public\.commands/i);
  assert.match(rlsSql, /UPDATE public\.approvals/i);
  assert.match(rlsSql, /DELETE FROM public\.approvals/i);
  assert.match(rlsSql, /UPDATE public\.audit_log/i);
  assert.match(rlsSql, /DELETE FROM public\.audit_log/i);
});

test('Revisão5-1: rls_validation.sql bate 100% com assinaturas/colunas das migrations e hardening OAuth revoga grants amplos', () => {
  const mig20261214 = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'migrations', '20261214_security_server_approvals.sql'),
    'utf8'
  );
  const migOAuthHard = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'migrations', '20261216_security_oauth_grants_hardening.sql'),
    'utf8'
  );
  const rlsSql = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'tests', 'rls_validation.sql'),
    'utf8'
  );

  // Compara dinamicamente TODOS os parâmetros nomeados passados a hub_submit_command em rls_validation.sql com a migration 20261214
  const submitFnMatch = mig20261214.match(/CREATE OR REPLACE FUNCTION public\.hub_submit_command\(([\s\S]*?)\)\s*RETURNS jsonb/i);
  assert.ok(submitFnMatch, 'Assinatura de hub_submit_command não encontrada na migration 20261214');
  const submitMigParams = new Set(Array.from(submitFnMatch[1].matchAll(/\b(p_[a-z0-9_]+)\b/g)).map((m) => m[1]));

  const submitCallMatch = rlsSql.match(/public\.hub_submit_command\(([\s\S]*?)\);/i);
  assert.ok(submitCallMatch, 'Chamada a hub_submit_command não encontrada em rls_validation.sql');
  const calledParams = Array.from(submitCallMatch[1].matchAll(/\b(p_[a-z0-9_]+)\s*=>/g)).map((m) => m[1]);
  assert.ok(calledParams.length >= 6, 'Poucos parâmetros na chamada de hub_submit_command');
  for (const p of calledParams) {
    assert.equal(submitMigParams.has(p), true, `Parâmetro ${p} em rls_validation.sql não existe em hub_submit_command!`);
  }

  // Confirma colunas corretas em INSERT INTO public.approvals (summary_enc e expires_at, nunca summary)
  assert.match(rlsSql, /INSERT INTO public\.approvals\s*\([^)]*\bsummary_enc\b[^)]*\bexpires_at\b[^)]*\)/i);
  assert.equal(/INSERT INTO public\.approvals\s*\([^)]*\bsummary\s*[,)]/i.test(rlsSql), false);

  // Contrato da migration de hardening de grants OAuth
  assert.match(migOAuthHard, /REVOKE ALL ON TABLE public\.oauth_connections, public\.oauth_tokens, public\.oauth_states FROM PUBLIC, anon, authenticated/i);
  assert.match(migOAuthHard, /GRANT SELECT ON TABLE public\.oauth_connections TO authenticated/i);
  assert.match(migOAuthHard, /CREATE POLICY oauth_connections_select_own/i);
  assert.equal(/CREATE POLICY oauth_connections_delete_own/i.test(migOAuthHard), false);
  assert.equal(/ALTER TABLE\s+public\.(tasks|reminders|email_drafts|contacts|delegated_tasks|user_files|messages|user_sync_tokens|user_profiles)/i.test(migOAuthHard), false);

  // Consistência: cabeçalho de rls_validation.sql, runbook e pasta supabase/migrations incluem a 20261216
  const migFiles = fs.readdirSync(path.join(__dirname, '..', 'supabase', 'migrations')).sort();
  assert.equal(migFiles.includes('20261216_security_oauth_grants_hardening.sql'), true);
  assert.match(rlsSql.split('\n').slice(0, 12).join('\n'), /20261216_security_oauth_grants_hardening\.sql/);
  const runbook = fs.readFileSync(path.join(__dirname, '..', 'docs', 'staging-rls-runbook.md'), 'utf8');
  assert.match(runbook, /20261216_security_oauth_grants_hardening\.sql/);
});
