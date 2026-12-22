'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  STAGING_PROJECT_REF,
  STAGING_SUPABASE_URL,
  STAGING_SUPABASE_PUBLISHABLE_KEY,
  PROD_PROJECT_REF,
  isStagingProfileRequested,
  resolveProfilePaths,
  resolveDeviceKey,
  assertStagingSupabaseUrl,
  assertStagingPublishableKey,
  validateStagingPassphrase,
  buildSyntheticStagingApprovals
} = require('../lib/staging-profile.js');
const { createStagingRunnerRuntime, STAGING_ALLOWED_TOOLS } = require('../scripts/staging-desktop-runner.js');
const { buildPwaHeaders } = require('../scripts/render-pwa-headers.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const { CommandEngine, computeParamsHash } = require('../lib/command-engine.js');
const { MuseSupabaseSync } = require('../supabase-sync.js');
const pwaCore = require('../lib/pwa-central.js');

const ROOT = path.join(__dirname, '..');

function makeFakeJwt(role) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ role, ref: STAGING_PROJECT_REF })).toString('base64url');
  return `${h}.${p}.sigfake`;
}

test('Tarefa 5.1 & 5.2 (Perfil staging isolado): caminhos, device_key, origem exata, chave privilegiada, frase forte e SupabaseSync fail-closed', () => {
  assert.equal(isStagingProfileRequested(['node', 'main.js'], {}), false);
  assert.equal(isStagingProfileRequested(['node', 'main.js', '--staging'], {}), true);
  assert.equal(isStagingProfileRequested(['node', 'main.js'], { MUSE_PROFILE: 'staging' }), true);

  const prodDir = path.resolve('C:/Users/fake/AppData/Roaming/muse-avatar-floating');
  const stgDir = resolveProfilePaths(prodDir, { isStaging: true });
  assert.notEqual(stgDir, prodDir, 'staging nunca pode compartilhar userData da produção');
  assert.equal(path.basename(stgDir), 'muse-avatar-floating-staging');
  assert.equal(resolveProfilePaths(prodDir, { isStaging: false }), prodDir);

  assert.equal(resolveDeviceKey('pc_1234', { isStaging: true }), 'staging_pc_1234');
  assert.equal(resolveDeviceKey('staging_pc_1234', { isStaging: true }), 'staging_pc_1234');
  assert.equal(resolveDeviceKey('pc_1234', { isStaging: false }), 'pc_1234');

  // Guard estrito de URL staging: exige origem exata sem userinfo/porta/path/query/hash e bloqueia produção
  assert.equal(assertStagingSupabaseUrl(STAGING_SUPABASE_URL).ok, true);
  assert.equal(assertStagingSupabaseUrl(`https://${PROD_PROJECT_REF}.supabase.co`).ok, false);
  assert.equal(assertStagingSupabaseUrl('https://outro-projeto.supabase.co').ok, false);
  assert.equal(assertStagingSupabaseUrl(`http://${STAGING_PROJECT_REF}.supabase.co`).ok, false);
  assert.equal(assertStagingSupabaseUrl(`https://user:pass@${STAGING_PROJECT_REF}.supabase.co`).ok, false, 'userinfo recusado');
  assert.equal(assertStagingSupabaseUrl(`https://${STAGING_PROJECT_REF}.supabase.co:443`).ok, false, 'porta explícita recusada');
  assert.equal(assertStagingSupabaseUrl(`https://${STAGING_PROJECT_REF}.supabase.co/rest/v1`).ok, false, 'path recusado');
  assert.equal(assertStagingSupabaseUrl(`https://${STAGING_PROJECT_REF}.supabase.co?x=1`).ok, false, 'query recusada');
  assert.equal(assertStagingSupabaseUrl(`https://${STAGING_PROJECT_REF}.supabase.co#frag`).ok, false, 'hash recusado');

  // Guard de chave privilegiada no perfil staging
  assert.equal(assertStagingPublishableKey(STAGING_SUPABASE_PUBLISHABLE_KEY).ok, true);
  assert.equal(assertStagingPublishableKey('sb_secret_fake_privileged_key_12345').ok, false);
  assert.equal(assertStagingPublishableKey(makeFakeJwt('service_role')).ok, false);
  assert.equal(assertStagingPublishableKey(makeFakeJwt('anon')).ok, true);

  // Frase E2EE de teste: mínimo 12 chars, entropia mínima real (>=8 chars distintos, >=2 classes, sem sequências triviais) e sem trim silencioso
  assert.equal(validateStagingPassphrase('curta123').ok, false);
  assert.equal(validateStagingPassphrase('            ').ok, false);
  assert.equal(validateStagingPassphrase('aaaaaaaaaaaa').ok, false, 'baixa entropia repetitiva deve falhar');
  assert.equal(validateStagingPassphrase('123123123123').ok, false, 'poucos caracteres distintos deve falhar');
  assert.equal(validateStagingPassphrase('abcdefghijkl').ok, false, 'classe única / sequência deve falhar');
  assert.equal(validateStagingPassphrase('MyPassword123!').ok, false, 'sequência trivial password deve falhar');
  assert.equal(validateStagingPassphrase('  L!berdade-7429  ').ok, true, 'frase forte com espaços preservados deve passar');

  // SupabaseSync fail-closed: defaultUrl inválida ou chave privilegiada com allowedProjectRef NUNCA cai para produção
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-stg-sync-'));
  try {
    assert.throws(() => new MuseSupabaseSync(tmpDir, {
      defaultUrl: 'https://invalid.example.com',
      defaultPublishableKey: STAGING_SUPABASE_PUBLISHABLE_KEY,
      allowedProjectRef: STAGING_PROJECT_REF
    }), /Configuração inválida para perfil restrito/);

    assert.throws(() => new MuseSupabaseSync(tmpDir, {
      defaultUrl: `https://${PROD_PROJECT_REF}.supabase.co`,
      defaultPublishableKey: STAGING_SUPABASE_PUBLISHABLE_KEY,
      allowedProjectRef: STAGING_PROJECT_REF
    }), /Configuração inválida para perfil restrito/);

    assert.throws(() => new MuseSupabaseSync(tmpDir, {
      defaultUrl: STAGING_SUPABASE_URL,
      defaultPublishableKey: makeFakeJwt('service_role'),
      allowedProjectRef: STAGING_PROJECT_REF
    }), /chave privilegiada/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tarefa 5.2 (Integração real do Staging Runner): Outlook sintético, gcal/tasks sintéticos, instrução, revisão e bloqueio de ferramentas reais', async () => {
  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);
  const runtime = createStagingRunnerRuntime({
    provider,
    engine,
    deviceKey: 'staging_pc_test_01',
    deviceName: 'PC Staging Integracao'
  });

  // 1) Nenhum handler real de arquivo/busca/status está registrado no engine + registerHandler bloqueia sobrescrita silenciosa
  assert.equal(Object.prototype.hasOwnProperty.call(engine.handlers, 'device.request_file'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(engine.handlers, 'device.search_docs'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(engine.handlers, 'device.get_status'), false);
  assert.deepEqual(Object.keys(engine.handlers).sort(), Array.from(STAGING_ALLOWED_TOOLS).sort());
  assert.throws(() => engine.registerHandler('device.open_outlook_draft', async () => ({ ok: true })), /sobrescrita silenciosa bloqueada/i);

  const reg = await runtime.register();
  assert.equal(reg.ok, true);
  assert.ok(runtime.deviceId);

  // 2) Seed das 3 aprovações sintéticas seguras
  const seeded = await runtime.seedApprovals({ runTag: 'int20261222' });
  assert.equal(seeded.length, 3);
  const [outlookSeed, gcalSeed, delegateSeed] = seeded;

  // 3) Aprovar Teste 1 (device.open_outlook_draft) chama handler sintético SEM sobrescrita e sem efeito externo
  const decOutlook = await provider.decideApproval(outlookSeed.res.approval.id, 'approved', { channel: 'pwa' });
  assert.equal(decOutlook.ok, true);
  // Aprovar Teste 2 (gcal.create_event) também executa sintético sem efeito externo
  const decGcal = await provider.decideApproval(gcalSeed.res.approval.id, 'approved', { channel: 'pwa' });
  assert.equal(decGcal.ok, true);

  // 4) Enviar pwa.instruction e pwa.request_revision (atômica via requestApprovalRevision)
  const inst = await engine.submitCommand({
    tool: 'pwa.instruction',
    params: { instruction: 'Testar execução no runner de staging', inputMode: 'text' },
    sourceChannel: 'pwa',
    targetDeviceId: runtime.deviceId,
    idempotencyKey: 'stg-int-inst-1'
  });
  assert.equal(inst.ok, true);

  // Pedido de correção atômico sobre Teste 3 (rejeita aprovação e cria pwa.request_revision)
  const revParams = { approvalId: delegateSeed.res.approval.id, note: 'Ajustar destinatário fictício' };
  const revRes = await provider.requestApprovalRevision(delegateSeed.res.approval.id, {
    params: revParams,
    paramsHash: computeParamsHash(revParams),
    summary: 'Revisão sintética',
    idempotencyKey: 'stg-int-rev-1',
    channel: 'pwa',
    targetDeviceId: runtime.deviceId
  });
  assert.equal(revRes.ok, true);

  // 5) Comando de ferramenta real FORA da allowlist (device.get_status) NÃO é executado pelo runner
  const realTool = await engine.submitCommand({
    tool: 'device.get_status',
    params: {},
    sourceChannel: 'desktop',
    targetDeviceId: runtime.deviceId,
    idempotencyKey: 'stg-int-real-blocked-1'
  });
  assert.equal(realTool.ok, true);

  const poll = await runtime.pollAndExecute();
  assert.equal(poll.ok, true);
  assert.equal(poll.processed, 4, 'deve processar apenas Outlook sintético, gcal sintético, pwa.instruction e pwa.request_revision');
  assert.equal(poll.skippedDisallowed, 1, 'device.get_status fora da allowlist deve ser ignorado');

  const outlookAfter = await provider.getCommandById(outlookSeed.res.command.id);
  const gcalAfter = await provider.getCommandById(gcalSeed.res.command.id);
  const instAfter = await provider.getCommandById(inst.command.id);
  const revAfter = await provider.getCommandById(revRes.revisionCommandId);
  const realAfter = await provider.getCommandById(realTool.command.id);

  assert.equal(outlookAfter.status, 'completed');
  assert.equal(outlookAfter.result.simulated, true);
  assert.equal(gcalAfter.status, 'completed');
  assert.equal(gcalAfter.result.simulated, true);
  assert.equal(instAfter.status, 'completed');
  assert.equal(instAfter.result.simulated, true);
  assert.equal(revAfter.status, 'completed');
  assert.equal(revAfter.result.simulated, true);
  assert.equal(realAfter.status, 'pending', 'ferramenta real fora da allowlist nunca é executada pelo runner');
  const disallowedLogsBefore = runtime.logs.filter((l) => l.includes('Ferramenta fora da allowlist de staging ignorada (device.get_status)')).length;
  assert.equal(disallowedLogsBefore, 1);

  // 6) Segundo polling com o mesmo comando fora da allowlist NÃO gera loop de log;
  //    e comando pwa.instruction sem targetDeviceId é recusado conforme contrato (sem executar)
  provider.commands.set('cmd-pwa-no-target', {
    id: 'cmd-pwa-no-target',
    userId: provider.userId,
    tool: 'pwa.instruction',
    params: { instruction: 'Sem alvo' },
    paramsHash: 'e'.repeat(64),
    sourceChannel: 'pwa',
    targetDeviceId: null,
    status: 'pending',
    idempotencyKey: 'no-target-1'
  });
  const poll2 = await runtime.pollAndExecute();
  assert.equal(poll2.processed, 0);
  assert.equal(poll2.skippedDisallowed, 2);
  const disallowedLogsAfter = runtime.logs.filter((l) => l.includes('Ferramenta fora da allowlist de staging ignorada (device.get_status)')).length;
  assert.equal(disallowedLogsAfter, 1, 'comando fora da allowlist não pode fazer loop de log a cada polling');
  assert.equal((await provider.getCommandById('cmd-pwa-no-target')).status, 'pending', 'pwa.instruction sem targetDeviceId não executa');
  assert.ok(runtime.logs.some((l) => l.includes('Handler sintético executado (device.open_outlook_draft)')));
});

test('Tarefa 5.1 & 5.2 (Aprovações sintéticas seguras + headers staging-only + SW v4 + docs)', () => {
  const list = buildSyntheticStagingApprovals({ targetDeviceId: '11111111-1111-4111-8111-111111111111', runTag: '20261222' });
  assert.equal(list.length, 3);
  for (const item of list) {
    const check = pwaCore.verifyApprovalSummaryMatchesParams(item.tool, item.summary, item.params);
    assert.equal(check.ok, true, `Aprovação sintética ${item.tool} deve passar em verifyApprovalSummaryMatchesParams: ${check.error || ''}`);
    const serialized = JSON.stringify(item.params);
    assert.doesNotMatch(serialized, /@gmail\.com|@outlook\.com/i, 'Aprovações sintéticas devem usar apenas domínios fictícios *.example.invalid');
  }

  const headers = fs.readFileSync(path.join(ROOT, 'pwa', '_headers'), 'utf8');
  assert.equal(headers.replace(/\r\n/g, '\n'), buildPwaHeaders('staging'), 'pwa/_headers deve corresponder byte-a-byte a buildPwaHeaders("staging")');
  const prodHeaders = buildPwaHeaders('production');
  assert.match(prodHeaders, new RegExp(`connect-src 'self' https://${PROD_PROJECT_REF}\\.supabase\\.co;`));
  assert.equal(prodHeaders.includes(STAGING_PROJECT_REF), false, '_headers de produção não pode incluir staging');
  assert.throws(() => buildPwaHeaders('invalid'), /Ambiente inválido/);
  assert.equal(headers.includes(PROD_PROJECT_REF), false, 'CSP deste deploy de staging não deve incluir host de produção');
  assert.equal(headers.includes('wss://'), false, 'CSP staging não abre wss:// sem necessidade');

  const sw = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8');
  assert.match(sw, /const SHELL_CACHE = 'muse-pwa-shell-v5';/);
  assert.match(sw, /NETWORK_FIRST_PATHS/);
  assert.match(sw, /silent: quietOrMuted/);
  assert.doesNotMatch(sw, /if \(notifPrefs\.enabled === false\) return;/, 'SW não pode suprimir evento push silenciosamente');

  const pushSender = fs.readFileSync(path.join(ROOT, 'supabase', 'functions', 'pwa-push-sender', 'index.ts'), 'utf8');
  assert.match(pushSender, /notImplemented:\s*true/);
  assert.match(pushSender, /501/);
  assert.doesNotMatch(pushSender, /ok:\s*true/);

  const ciYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /npm run lint/);
  assert.match(ciYml, /npm test/);

  const guide = fs.readFileSync(path.join(ROOT, 'docs', 'mobile-pwa-staging-test-guide.md'), 'utf8');
  assert.match(guide, /NUNCA.*conecte contas reais/i);
  assert.match(guide, /staging-only.*NÃO.*pode ser promovido para produção/i);
  assert.match(guide, /Pendências ainda NÃO executadas/);
  assert.match(guide, /celular físico/i);
});
