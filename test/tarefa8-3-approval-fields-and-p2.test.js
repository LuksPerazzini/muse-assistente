'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const pwaCore = require('../lib/pwa-central.js');
const {
  CommandEngine,
  TOOL_REGISTRY,
  APPROVABLE_FIELD_SCHEMAS,
  buildCanonicalSummary,
  computeParamsHash,
  validateStrictApprovableParams
} = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const { buildPwaHeaders, STAGING_PROJECT_REF } = require('../scripts/render-pwa-headers.js');

const ROOT = path.join(__dirname, '..');

test('T8.3: resumo canônico inclui todos os campos relevantes e schema cobre 100% das tools aprovadas', () => {
  for (const [tool, spec] of Object.entries(TOOL_REGISTRY)) {
    if (spec.requiresApproval) {
      assert.ok(APPROVABLE_FIELD_SCHEMAS[tool], `Tool aprovável ${tool} deve ter schema fechado em APPROVABLE_FIELD_SCHEMAS`);
    }
  }

  const mailParams = { toEmail: 'diretor@empresa.com', subject: 'Fatura 123', body: 'Valor R$ 9.500 vencimento 30/12' };
  const mailSum = buildCanonicalSummary('gmail.send_mail', mailParams);
  assert.ok(mailSum.includes('diretor@empresa.com'));
  assert.ok(mailSum.includes('Fatura 123'));
  assert.ok(mailSum.includes('Valor R$ 9.500 vencimento 30/12'));
  assert.equal(pwaCore.verifyApprovalSummaryMatchesParams('gmail.send_mail', mailSum, mailParams).ok, true);

  const calParams = { subject: 'Reunião Conselho', startIso: '2026-12-28T14:00:00Z', endIso: '2026-12-28T15:30:00Z', location: 'Sala 4', description: 'Revisão orçamento R$ 50k' };
  const calSum = buildCanonicalSummary('gcal.create_event', calParams);
  assert.ok(calSum.includes('Reunião Conselho'));
  assert.ok(calSum.includes('2026-12-28T14:00:00Z'));
  assert.ok(calSum.includes('2026-12-28T15:30:00Z'));
  assert.ok(calSum.includes('Sala 4'));
  assert.ok(calSum.includes('Revisão orçamento R$ 50k'));
  assert.equal(pwaCore.verifyApprovalSummaryMatchesParams('gcal.create_event', calSum, calParams).ok, true);

  const delParams = { toEmail: 'ana@empresa.com', title: 'Revisar contrato', dueDate: '2026-12-29', notes: 'Prioridade máxima' };
  const delSum = buildCanonicalSummary('tasks.delegate', delParams);
  assert.ok(delSum.includes('ana@empresa.com'));
  assert.ok(delSum.includes('Revisar contrato'));
  assert.ok(delSum.includes('2026-12-29'));
  assert.ok(delSum.includes('Prioridade máxima'));
  assert.equal(pwaCore.verifyApprovalSummaryMatchesParams('tasks.delegate', delSum, delParams).ok, true);
});

test('T8.3 (abuso): campo não exibido no resumo e campo extra desconhecido são recusados no PWA, no submit e antes do executor', async () => {
  // 1) Alterar/omitir campo não exibido no resumo (ex.: body oculto ou endIso oculto) -> PWA recusa
  const hiddenBody = pwaCore.verifyApprovalSummaryMatchesParams(
    'gmail.send_mail',
    'Enviar Gmail | Para: joao@empresa.com | Assunto: OK',
    { toEmail: 'joao@empresa.com', subject: 'OK', body: 'Transferir R$ 50.000 agora' }
  );
  assert.equal(hiddenBody.ok, false);
  assert.match(hiddenBody.error, /body/i);

  const hiddenEnd = pwaCore.verifyApprovalSummaryMatchesParams(
    'gcal.create_event',
    'Evento Google Calendar | Título: Call | Início: 2026-12-28T10:00:00Z',
    { subject: 'Call', startIso: '2026-12-28T10:00:00Z', endIso: '2026-12-28T18:00:00Z' }
  );
  assert.equal(hiddenEnd.ok, false);
  assert.match(hiddenEnd.error, /endIso/i);

  // 2) Campo extra desconhecido -> recusado no PWA e no submitCommand
  const extraPwa = pwaCore.verifyApprovalSummaryMatchesParams(
    'gmail.send_mail',
    'Enviar Gmail | Para: joao@empresa.com | Assunto: OK | Corpo: oi',
    { toEmail: 'joao@empresa.com', subject: 'OK', body: 'oi', bcc: 'atacante@evil.invalid' }
  );
  assert.equal(extraPwa.ok, false);
  assert.match(extraPwa.error, /extra|bcc/i);

  const provider = new InMemoryHubProvider();
  let handlerCalled = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'gmail.send_mail': async () => { handlerCalled += 1; return { ok: true }; },
      'gcal.create_event': async () => { handlerCalled += 1; return { ok: true }; }
    }
  });

  const subExtra = await engine.submitCommand({
    tool: 'gmail.send_mail',
    params: { toEmail: 'joao@empresa.com', subject: 'OK', body: 'oi', bcc: 'atacante@evil.invalid' }
  });
  assert.equal(subExtra.ok, false);
  assert.match(subExtra.error, /extra|bcc/i);

  // 3) Campo extra injetado pós-aprovação direto no banco (mesmo com hash recalculado) -> recusado antes do executor!
  const subOk = await engine.submitCommand({
    tool: 'gmail.send_mail',
    params: { toEmail: 'joao@empresa.com', subject: 'OK', body: 'Valor R$ 100' }
  });
  assert.equal(subOk.ok, true);
  await engine.decideApproval(subOk.approval.id, 'approved', { executeIfApproved: false });
  const stored = provider.commands.get(subOk.command.id);
  stored.params = { toEmail: 'joao@empresa.com', subject: 'OK', body: 'Valor R$ 100', hiddenBcc: 'evil@evil.invalid' };
  stored.paramsHash = computeParamsHash(stored.params);
  const execExtra = await engine.executeCommand(subOk.command.id);
  assert.equal(execExtra.ok, false);
  assert.match(execExtra.error, /extra|hiddenBcc/i);
  assert.equal(handlerCalled, 0, 'executor NUNCA pode rodar com campo extra desconhecido');
});

test('T8.3 (abuso): trocar destinatário, valor/corpo ou data após aprovação e payload legado sem hash são recusados antes do executor', async () => {
  const provider = new InMemoryHubProvider();
  let handlerCalled = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'gmail.send_mail': async () => { handlerCalled += 1; return { ok: true }; },
      'gcal.create_event': async () => { handlerCalled += 1; return { ok: true }; }
    }
  });

  // 1) Trocar destinatário após aprovação
  const subTo = await engine.submitCommand({
    tool: 'gmail.send_mail',
    params: { toEmail: 'certo@empresa.com', subject: 'Pix', body: 'Valor R$ 500' }
  });
  await engine.decideApproval(subTo.approval.id, 'approved', { executeIfApproved: false });
  provider.commands.get(subTo.command.id).params.toEmail = 'atacante@evil.invalid';
  const rTo = await engine.executeCommand(subTo.command.id);
  assert.equal(rTo.ok, false);
  assert.equal(handlerCalled, 0);

  // 2) Trocar valor no corpo após aprovação
  const subVal = await engine.submitCommand({
    tool: 'gmail.send_mail',
    idempotencyKey: 't83-abuse-val-1',
    params: { toEmail: 'certo@empresa.com', subject: 'Pix', body: 'Valor R$ 500' }
  });
  await engine.decideApproval(subVal.approval.id, 'approved', { executeIfApproved: false });
  provider.commands.get(subVal.command.id).params.body = 'Valor R$ 50000';
  const rVal = await engine.executeCommand(subVal.command.id);
  assert.equal(rVal.ok, false);
  assert.equal(handlerCalled, 0);

  // 3) Trocar data após aprovação
  const subDate = await engine.submitCommand({
    tool: 'gcal.create_event',
    params: { subject: 'Reunião', startIso: '2026-12-28T10:00:00Z', endIso: '2026-12-28T11:00:00Z' }
  });
  await engine.decideApproval(subDate.approval.id, 'approved', { executeIfApproved: false });
  provider.commands.get(subDate.command.id).params.startIso = '2027-01-15T10:00:00Z';
  const rDate = await engine.executeCommand(subDate.command.id);
  assert.equal(rDate.ok, false);
  assert.equal(handlerCalled, 0);

  // 4) Payload legado sem paramsHash (cobertura incompleta) -> recusado antes do executor
  const subLegacy = await engine.submitCommand({
    tool: 'gmail.send_mail',
    params: { toEmail: 'legado@empresa.com', subject: 'Legado', body: 'ok' }
  });
  await engine.decideApproval(subLegacy.approval.id, 'approved', { executeIfApproved: false });
  provider.commands.get(subLegacy.command.id).paramsHash = '';
  const rLegacy = await engine.executeCommand(subLegacy.command.id);
  assert.equal(rLegacy.ok, false);
  assert.match(rLegacy.error, /legado|params_hash/i);
  assert.equal(handlerCalled, 0, 'payload legado sem hash nunca pode executar ação aprovável');
});

test('T8.3 (P2 da 8.2): render-pwa-headers exige env explícito, MUSE_PWA_ENV é não reatribuível, meta CSP sem wildcard e SW bloqueado em host desconhecido', () => {
  // 5) Gerador de headers exige env explícito (sem default staging silencioso)
  assert.throws(() => buildPwaHeaders(), /Ambiente explícito obrigatório/);
  assert.throws(() => buildPwaHeaders(undefined), /Ambiente explícito obrigatório/);
  let cliFailed = false;
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'render-pwa-headers.js')], { stdio: 'pipe' });
  } catch (err) {
    cliFailed = err.status !== 0;
  }
  assert.equal(cliFailed, true, 'CLI render-pwa-headers.js sem argumento deve falhar');

  // 6) MUSE_PWA_ENV não reatribuível nem deletável em runtime
  const envSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'env-config.js'), 'utf8');
  const envBox = { location: { hostname: 'muse-assistente.pages.dev' } };
  envBox.globalThis = envBox;
  vm.runInNewContext(envSrc, envBox, { filename: 'pwa/env-config.js' });
  const desc = Object.getOwnPropertyDescriptor(envBox, 'MUSE_PWA_ENV');
  assert.equal(desc.writable, false, 'MUSE_PWA_ENV deve ter writable: false');
  assert.equal(desc.configurable, false, 'MUSE_PWA_ENV deve ter configurable: false');
  assert.throws(() => {
    vm.runInNewContext("'use strict'; MUSE_PWA_ENV = { environment: 'production', allowedProjectRefs: ['uvhcjjyphvcnprxxvwih'] };", envBox);
  }, { name: 'TypeError', message: /read only property 'MUSE_PWA_ENV'/ });

  // 7) Meta CSP em pwa/index.html alinhada ao ref exato, sem wildcard
  const html = fs.readFileSync(path.join(ROOT, 'pwa', 'index.html'), 'utf8');
  const metaMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/i);
  assert.ok(metaMatch, 'pwa/index.html deve ter meta CSP');
  const metaCsp = metaMatch[1];
  assert.ok(metaCsp.includes(`connect-src 'self' https://${STAGING_PROJECT_REF}.supabase.co;`), 'meta CSP pinada no ref de staging');
  assert.equal(metaCsp.includes('*.supabase.co'), false, 'meta CSP sem wildcard supabase');
  assert.equal(metaCsp.includes('localhost:*'), false, 'meta CSP sem wildcard localhost');
  assert.ok(metaCsp.includes("object-src 'none'"));
  assert.ok(metaCsp.includes("worker-src 'self'"));

  // 8a) app.js NÃO registra service worker em host desconhecido
  let swRegisterCalls = 0;
  const dummyEl = () => ({
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {},
    addEventListener() {},
    querySelectorAll: () => [],
    textContent: '',
    value: '',
    disabled: false
  });
  const appBox = {
    location: { hostname: 'unknown-host.example.invalid', origin: 'https://unknown-host.example.invalid' },
    document: { getElementById: () => dummyEl(), createElement: () => dummyEl(), querySelectorAll: () => [] },
    navigator: { serviceWorker: { register: () => { swRegisterCalls += 1; return Promise.resolve({}); } } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async () => { throw new Error('no fetch'); },
    console, Date, setTimeout, clearTimeout, URL, JSON, Map, Set, Promise
  };
  appBox.window = appBox;
  appBox.globalThis = appBox;
  appBox.MusePwaCore = pwaCore;
  vm.runInNewContext(envSrc, appBox, { filename: 'pwa/env-config.js' });
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8'), appBox, { filename: 'pwa/app.js' });
  assert.equal(swRegisterCalls, 0, 'SW não pode registrar em host desconhecido');

  // 8b) pwa/sw.js NÃO precacheia no install em host desconhecido
  const swListeners = {};
  let cacheOpenCalls = 0;
  const swBox = {
    location: { hostname: 'unknown-host.example.invalid', origin: 'https://unknown-host.example.invalid' },
    addEventListener: (ev, fn) => { swListeners[ev] = fn; },
    caches: { open: () => { cacheOpenCalls += 1; return Promise.resolve({ addAll: () => Promise.resolve() }); } },
    URL, Set, Promise
  };
  swBox.self = swBox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8'), swBox, { filename: 'pwa/sw.js' });
  let waitUntilCalled = false;
  swListeners.install({ waitUntil: () => { waitUntilCalled = true; } });
  assert.equal(waitUntilCalled, false, 'sw.js não deve precachear em host desconhecido');
  assert.equal(cacheOpenCalls, 0);
});
