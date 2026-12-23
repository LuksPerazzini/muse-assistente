'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../lib/pwa-central.js');
const { CommandEngine, computeParamsHash } = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');
const { LocalDeviceAgent } = require('../lib/local-agent.js');
const { SECURITY_HEADERS } = require('../scripts/serve-pwa.js');
const { installElectronMock, makeTempDir, cleanupTempDir } = require('./helpers.js');
installElectronMock();
const { MuseStorage } = require('../storage.js');

const ROOT = path.join(__dirname, '..');

function makeFakeJwt(payloadObj) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${h}.${p}.fakesig123456`;
}

function flushMicrotasks(ms = 25) {
  return new Promise((r) => setTimeout(r, ms));
}

function createAppVmHarness({ hostname = '127.0.0.1', fetchImpl = null, speechResult = null, skipEnvConfig = false } = {}) {
  const elements = new Map();
  function makeEl(id, tag = 'div') {
    const classes = new Set(['demoModeBtn', 'voiceConfirmWrap', 'feedbackBanner', 'e2eeLockBtn', 'desktopSelectorWrap', 'swUpdateBanner'].includes(id) ? ['hidden'] : []);
    const listeners = new Map();
    const children = [];
    let textContent = '';
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      disabled: false,
      style: {},
      dataset: {},
      className: '',
      children,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent: (evObj) => {
        if (evObj.type === 'click' && el.disabled) return Promise.resolve();
        const list = listeners.get(evObj.type) || [];
        return Promise.all(list.map((fn) => fn(evObj)));
      },
      append: (...nodes) => { children.push(...nodes); },
      appendChild: (node) => { children.push(node); return node; },
      querySelectorAll: () => [],
      get textContent() { return textContent; },
      set textContent(v) {
        textContent = String(v);
        if (textContent === '') children.length = 0;
      }
    };
    return el;
  }

  const ids = [
    'connDot', 'modeBadge', 'refreshBtn', 'feedbackBanner', 'swUpdateBanner', 'swUpdateBtn', 'authCard', 'mainArea', 'bottomNav',
    'e2eeStatusPill', 'e2eeUnlockInput', 'e2eeUnlockBtn', 'e2eeLockBtn',
    'loginForm', 'cfgUrl', 'cfgKey', 'loginEmail', 'loginPassword', 'e2eePass', 'demoModeBtn',
    'stBranch', 'stHead', 'stCi', 'stEnv', 'stNext', 'stBlockers', 'approvalsList',
    'timelineFilters', 'timelineList', 'desktopSelectorWrap', 'targetDeviceSelect', 'cmdInput', 'voiceConfirmWrap', 'voiceConfirmChk',
    'voiceDictateBtn', 'cmdSendBtn', 'voiceHint', 'notifMinPriority',
    'quietStart', 'quietEnd', 'saveNotifBtn', 'signOutBtn'
  ];
  for (const id of ids) elements.set(id, makeEl(id));

  const storageMap = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k)
    };
  };

  class FakeSpeechRecognition {
    start() {
      if (this.onresult && speechResult) {
        this.onresult({ results: [[speechResult]] });
      }
    }
  }

  const localStore = storageMap();
  const sessionStore = storageMap();
  const sandbox = {
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    localStorage: localStore,
    sessionStorage: sessionStore,
    location: { hostname, origin: `https://${hostname}` },
    navigator: {
      serviceWorker: {
        register: async () => ({}),
        ready: Promise.resolve({ pushManager: { getSubscription: async () => null } }),
        controller: { postMessage: () => {} }
      }
    },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })),
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl('', tag)
    },
    SpeechRecognition: FakeSpeechRecognition
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const envSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'env-config.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'pwa-core.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  vm.createContext(sandbox);
  if (!skipEnvConfig) vm.runInContext(envSrc, sandbox, { filename: 'env-config.js' });
  vm.runInContext(coreSrc, sandbox, { filename: 'pwa-core.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });

  function findAll(rootEl, pred, out = []) {
    if (!rootEl) return out;
    if (pred(rootEl)) out.push(rootEl);
    for (const c of rootEl.children || []) findAll(c, pred, out);
    return out;
  }

  function collectAllText(el) {
    let acc = el.textContent || '';
    for (const c of el.children || []) acc += ' ' + collectAllText(c);
    return acc;
  }

  async function loginViaDom({ url = 'https://gzihhrnebuzvsbicqnyf.supabase.co', key = 'sb_publishable_fake', email = 'lucas@example.invalid', password = 'fake', e2ee = '' } = {}) {
    elements.get('cfgUrl').value = url;
    elements.get('cfgKey').value = key;
    elements.get('loginEmail').value = email;
    elements.get('loginPassword').value = password;
    elements.get('e2eePass').value = e2ee;
    await elements.get('loginForm').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await flushMicrotasks(15);
  }

  return { sandbox, elements, localStore, sessionStore, findAll, collectAllText, loginViaDom };
}

test('PWA Rev-1 & Rev-2: zero window.__musePwaTestApi no build servido e pwa-core.js idêntico a lib/pwa-central.js', () => {
  const libSrc = fs.readFileSync(path.join(ROOT, 'lib', 'pwa-central.js'), 'utf8');
  const pwaCoreSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'pwa-core.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  assert.equal(pwaCoreSrc, libSrc);
  assert.equal(appSrc.includes('__musePwaTestApi'), false, 'app.js não pode expor __musePwaTestApi');
  const harness = createAppVmHarness();
  assert.equal(harness.sandbox.__musePwaTestApi, undefined);
});

test('PWA Rev-8: editar texto após ditado (mesmo com confiança alta 0.95) invalida confiança e confirmação visual', async () => {
  const rpcCalls = [];
  const secret = 'segredo-e2ee-12345';
  const sampleEnc = await core.encryptE2eeV2('Evento real cifrado no desktop', secret);
  const harness = createAppVmHarness({
    speechResult: { transcript: 'Gerar resumo do CI', confidence: 0.95 },
    fetchImpl: async (url, opts) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/hub_events')) {
        return { ok: true, status: 200, json: async () => [{ id: 'ev-1', source: 'hub', title_enc: sampleEnc, safe_summary_enc: sampleEnc }] };
      }
      if (url.includes('/rest/v1/devices')) {
        return { ok: true, status: 200, json: async () => [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC Teste', status: 'online', last_seen_at: new Date().toISOString(), e2ee_check_enc: sampleEnc, trusted: true }] };
      }
      if (url.includes('/rest/v1/rpc/')) {
        rpcCalls.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await harness.loginViaDom({ e2ee: secret });

  // 1) Dita com confiança alta 0.95
  harness.elements.get('voiceDictateBtn').dispatchEvent({ type: 'click' });
  assert.equal(harness.elements.get('voiceConfirmWrap').classList.contains('hidden'), true);

  // 2) Usuário edita o texto ditado -> DEVE invalidar confiança e exigir confirmação visual
  harness.elements.get('cmdInput').value = 'Gerar resumo do CI e abrir alerta';
  harness.elements.get('cmdInput').dispatchEvent({ type: 'input' });
  assert.equal(harness.elements.get('voiceConfirmWrap').classList.contains('hidden'), false);
  assert.equal(harness.elements.get('voiceConfirmChk').checked, false);

  // 3) Tenta enviar sem marcar confirmação visual -> BLOQUEADO (0 RPCs)
  harness.elements.get('cmdSendBtn').dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  assert.equal(rpcCalls.length, 0);

  // 4) Marca confirmação visual -> envia cifrado e2ee:v2: com params_hash compatível com computeParamsHash
  harness.elements.get('voiceConfirmChk').checked = true;
  harness.elements.get('voiceConfirmChk').dispatchEvent({ type: 'change' });
  harness.elements.get('cmdSendBtn').dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  assert.equal(rpcCalls.length, 1);
  assert.match(rpcCalls[0].body.p_params_enc, /^e2ee:v2:/);
  assert.match(rpcCalls[0].body.p_summary_enc, /^e2ee:v2:/);
  const decParams = await core.decryptE2eeV2(rpcCalls[0].body.p_params_enc, secret);
  assert.equal(decParams.ok, true);
  assert.equal(rpcCalls[0].body.p_params_hash, computeParamsHash(JSON.parse(decParams.text)));
});

test('PWA Rev-3: aprovação informada (E2EE trancado desabilita ações), alto risco exige checkbox reforçado e anti-duplo-clique', async () => {
  const validId = '11111111-1111-4111-8111-111111111111';
  const linkedCmdId = '99999999-9999-4999-8999-999999999999';
  const secret = 'chave-e2ee-teste-aprovacao';
  const paramsObj = { toEmail: 'cliente@example.com', subject: 'Proposta' };
  const paramsEnc = await core.encryptE2eeV2(core.stableStringify(paramsObj), secret);
  const paramsHash = await core.computeCommandParamsHash('gmail.send_mail', paramsObj);
  const summaryEnc = await core.encryptE2eeV2('Enviar e-mail para cliente@example.com — Assunto: Proposta', secret);
  let approveRpcCalls = 0;

  const harness = createAppVmHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/approvals')) {
        return { ok: true, status: 200, json: async () => [{ id: validId, command_id: linkedCmdId, tool: 'gmail.send_mail', risk_level: 'high', params_hash: paramsHash, summary_enc: summaryEnc }] };
      }
      if (url.includes('/rest/v1/commands')) {
        return { ok: true, status: 200, json: async () => [{ id: linkedCmdId, tool: 'gmail.send_mail', params_enc: paramsEnc, params_hash: paramsHash }] };
      }
      if (url.includes('/rest/v1/rpc/hub_decide_approval')) {
        approveRpcCalls += 1;
        await flushMicrotasks(20);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });

  // Login SEM chave E2EE -> resumo cifrado ilegível -> Aprovar e Pedir correção desabilitados; Recusar continua disponível como ação defensiva segura
  await harness.loginViaDom({ e2ee: '' });
  const lockedText = harness.collectAllText(harness.elements.get('approvalsList'));
  assert.equal(lockedText.includes('e2ee:v2:'), false);
  const lockedApprove = harness.findAll(harness.elements.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'approve')[0];
  const lockedFix = harness.findAll(harness.elements.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'request_correction')[0];
  const lockedReject = harness.findAll(harness.elements.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'reject')[0];
  assert.equal(lockedApprove.disabled, true, 'Sem E2EE desbloqueado, Aprovar deve ficar desabilitado');
  assert.equal(lockedFix.disabled, true, 'Sem E2EE desbloqueado, Pedir correção deve ficar desabilitado');
  assert.equal(lockedReject.disabled, false, 'Recusar aprovação ilegível/suspeita deve permanecer disponível');

  // Desbloqueia E2EE pela barra -> resumo legível; alto risco mantém Aprovar desabilitado até marcar checkbox
  harness.elements.get('e2eeUnlockInput').value = secret;
  harness.elements.get('e2eeUnlockBtn').dispatchEvent({ type: 'click' });
  await flushMicrotasks(40);
  const unlockedText = harness.collectAllText(harness.elements.get('approvalsList'));
  assert.match(unlockedText, /Enviar e-mail/);

  const approveBtn = harness.findAll(harness.elements.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'approve')[0];
  const highChk = harness.findAll(harness.elements.get('approvalsList'), (n) => n.dataset && n.dataset.role === 'high-risk-confirm')[0];
  assert.equal(approveBtn.disabled, true, 'Alto risco deve exigir confirmação reforçada antes de habilitar Aprovar');

  // Marca confirmação reforçada -> Aprovar habilita; duplo clique rápido dispara apenas 1 RPC
  highChk.checked = true;
  highChk.dispatchEvent({ type: 'change' });
  assert.equal(approveBtn.disabled, false);
  approveBtn.dispatchEvent({ type: 'click' });
  approveBtn.dispatchEvent({ type: 'click' });
  await flushMicrotasks(60);
  assert.equal(approveRpcCalls, 1, 'Anti-duplo-clique deve enviar apenas 1 RPC');
});

test('PWA Rev-4 & Rev-6: ambiente staging HTTPS permitido via env-config, headers _headers, Push preview honesto e contrato SQL completo', () => {
  // Localhost/127.0.0.1 aceita SOMENTE staging ref (recusa prod); hosts HTTPS não pinados (inclusive nomes genéricos/substrings) falham fechado!
  const localStagingHarness = createAppVmHarness({ hostname: 'localhost' });
  assert.deepEqual(Array.from(localStagingHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs), ['gzihhrnebuzvsbicqnyf']);
  assert.equal(core.validatePwaConfig({
    supabaseUrl: 'https://uvhcjjyphvcnprxxvwih.supabase.co',
    publishableKey: 'sb_publishable_fake',
    allowedProjectRefs: localStagingHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs
  }).ok, false, 'Localhost staging não pode aceitar projeto de produção');

  for (const blockedHost of ['staging.evil.com', 'muse-staging.vercel.app', 'muse-central.vercel.app', 'unknown.example.org', 'feat-mobile-pwa-central.muse-assistente.pages.dev']) {
    const h = createAppVmHarness({ hostname: blockedHost });
    assert.deepEqual(Array.from(h.sandbox.MUSE_PWA_ENV.allowedProjectRefs), [], `Host não pinado ${blockedHost} deve falhar fechado`);
    assert.equal(h.elements.get('demoModeBtn').classList.contains('hidden'), true);
    assert.equal(h.elements.get('cfgUrl').disabled, true);
  }

  // Tarefa 5: host HTTPS oficial de staging muse-assistente.pages.dev pinado EXCLUSIVAMENTE para gzihhrnebuzvsbicqnyf
  const pagesStagingHarness = createAppVmHarness({ hostname: 'muse-assistente.pages.dev' });
  assert.equal(pagesStagingHarness.sandbox.MUSE_PWA_ENV.environment, 'staging');
  assert.deepEqual(Array.from(pagesStagingHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs), ['gzihhrnebuzvsbicqnyf']);
  assert.equal(pagesStagingHarness.elements.get('demoModeBtn').classList.contains('hidden'), true, 'Demo mode nunca aparece em staging HTTPS');
  assert.equal(pagesStagingHarness.elements.get('cfgUrl').disabled, false);
  assert.equal(core.validatePwaConfig({
    supabaseUrl: 'https://uvhcjjyphvcnprxxvwih.supabase.co',
    publishableKey: 'sb_publishable_fake',
    allowedProjectRefs: pagesStagingHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs
  }).ok, false, 'muse-assistente.pages.dev nunca pode aceitar projeto de produção');

  // Validação estrutural canônica e2ee:v2 (RFC 4648) + rollback fora de migrations e autossuficiente
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:iv:ct'), false);
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:AAAAAAAAAAAAAAAA==:BBBBBBBBBBBBBBBBBBBBBBBB'), false);
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBB'), false);
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:AAAAAAAAAAAAAAAA:BB==BBBBBBBBBBBBBBBBBBBB'), false);
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB'), true);

  assert.equal(fs.existsSync(path.join(ROOT, 'supabase', 'migrations', '20261221_mobile_pwa_central.rollback.sql')), false);
  const rollbackSql = fs.readFileSync(path.join(ROOT, 'supabase', 'rollbacks', '20261221_mobile_pwa_central.rollback.sql'), 'utf8');
  assert.match(rollbackSql, /DROP FUNCTION IF EXISTS public\.hub_claim_command\(uuid, text, text, uuid\)/);
  assert.match(rollbackSql, /CREATE OR REPLACE FUNCTION public\.hub_claim_command\(\s*p_command_id uuid,\s*p_channel text/i);
  assert.match(rollbackSql, /CREATE OR REPLACE FUNCTION public\.hub_finish_command\(\s*p_command_id uuid,\s*p_lease uuid/i);
  assert.match(rollbackSql, /DROP TABLE IF EXISTS public\.push_subscriptions CASCADE/);

  // Headers HTTPS de hospedagem (_headers) e servidor local + varredura de zero segredos em pwa/
  const headersFile = fs.readFileSync(path.join(ROOT, 'pwa', '_headers'), 'utf8');
  assert.match(headersFile, /frame-ancestors 'none'/);
  assert.match(headersFile, /X-Content-Type-Options: nosniff/);
  assert.match(headersFile, /Referrer-Policy: no-referrer/);
  assert.match(headersFile, /\/sw\.js[\s\S]*Cache-Control: no-cache, no-store, must-revalidate/);
  assert.match(headersFile, /\/env-config\.js[\s\S]*Cache-Control: no-cache, no-store, must-revalidate/);
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);

  for (const fname of fs.readdirSync(path.join(ROOT, 'pwa'))) {
    const full = path.join(ROOT, 'pwa', fname);
    if (!fs.statSync(full).isFile() || !/\.(js|html|css|webmanifest|txt)$|^_headers$/i.test(fname)) continue;
    const content = fs.readFileSync(full, 'utf8');
    assert.equal(/sb_secret_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}/.test(content), false, `Nenhum segredo pode existir em pwa/${fname}`);
  }

  // Push/status/timeline honestos no HTML e manifest (sem promessa de automação ou push remoto)
  const html = fs.readFileSync(path.join(ROOT, 'pwa', 'index.html'), 'utf8');
  assert.match(html, /Preferências Locais \(Sem Push Remoto\)/);
  assert.match(html, /Status do Projeto \(Manual · Fora do MVP\)/);
  assert.match(html, /Linha do Tempo \(Manual · Fora do MVP\)/);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'pwa', 'manifest.webmanifest'), 'utf8'));
  assert.equal(/status|linha do tempo|push/i.test(manifest.description), false, 'manifest.webmanifest não pode prometer status/timeline/push no MVP');
  const swSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8');
  assert.equal(/install[\s\S]*skipWaiting\(\)/.test(swSrc), false, 'SW não pode chamar skipWaiting() cegamente no install');
  assert.match(swSrc, /SKIP_WAITING/);
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(mainSrc, /onRemoteInstruction:\s*async/);

  // Contrato SQL + grants explícitos + revogação de escrita direta em devices + script versionado de validação RLS
  const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '20261221_mobile_pwa_central.sql'), 'utf8');
  assert.match(sql, /REVOKE ALL ON TABLE public\.devices FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.hub_register_device/);
  assert.match(sql, /p_params_enc !~ v_e2ee_re/);
  assert.match(sql, /p_summary_enc !~ v_e2ee_re/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.hub_claim_command\(uuid, text, text, uuid\) TO authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.push_subscriptions FROM PUBLIC, anon, authenticated/);
  assert.equal(/ALTER TABLE\s+public\.(tasks|reminders|messages|user_files|user_profiles|user_sync_tokens)/i.test(sql), false);

  // Rollback SEM BEGIN/COMMIT internos + evidência versionada + push-sender honesto (501)
  assert.equal(/^\s*COMMIT\s*;/im.test(rollbackSql), false, 'Rollback não pode conter COMMIT interno perigoso');
  const evidenceDoc = fs.readFileSync(path.join(ROOT, 'docs', 'staging-validation-evidence.md'), 'utf8');
  assert.match(evidenceDoc, /PWA_STAGING_RLS_ALL_PASSED/);
  assert.match(evidenceDoc, /OLD_DB_MATRIX_BOTH_DESKTOPS_PASSED/);
  const pushSenderSrc = fs.readFileSync(path.join(ROOT, 'supabase', 'functions', 'pwa-push-sender', 'index.ts'), 'utf8');
  assert.match(pushSenderSrc, /notImplemented:\s*true/);
  assert.match(pushSenderSrc, /501\)/);

  const rlsScript = fs.readFileSync(path.join(ROOT, 'supabase', 'tests', 'pwa_rls_validation.sql'), 'utf8');
  assert.match(rlsScript, /PWA_STAGING_RLS_ALL_PASSED/);
});

test('PWA Funcional (1, 2, 3, 7): deviceId ponta a ponta via SupabaseHubProvider, onRemoteInstruction fail-closed, prova E2EE sem amostra e params_hash verificado', async () => {
  // 1) Prova E2EE sem amostras NÃO pode liberar como validada
  const noSampleVer = await core.verifyE2eeSecretAgainstSamples('chave-qualquer-grande-123', []);
  assert.equal(noSampleVer.ok, false);
  assert.equal(noSampleVer.verifiedByRecord, false);
  assert.equal(noSampleVer.unverifiedNoSamples, true);

  // 2) onRemoteInstruction ausente no LocalDeviceAgent deve falhar fechado (nunca marcar completed)
  const memProv = new InMemoryHubProvider();
  const memEng = new CommandEngine(memProv);
  const agentNoHandler = new LocalDeviceAgent({ deviceKey: 'pc-no-handler', deviceName: 'PC Sem Handler', provider: memProv, engine: memEng });
  const reg0 = await agentNoHandler.register();
  const sub0 = await memEng.submitCommand({
    tool: 'pwa.instruction',
    params: { instruction: 'Teste sem handler', inputMode: 'text' },
    sourceChannel: 'pwa',
    targetDeviceId: reg0.device.id,
    idempotencyKey: 'fn-no-handler-1'
  });
  const poll0 = await agentNoHandler.pollAndExecute();
  assert.equal(poll0.processed, 1);
  assert.equal(poll0.results[0].ok, false);
  assert.equal((await memProv.getCommandById(sub0.command.id)).status, 'failed');

  // 3) Integridade: params_hash divergente dos parâmetros decifrados bloqueia execução antes do handler
  let tamperedHandlerCalled = false;
  memEng.registerHandler('device.get_status', async () => { tamperedHandlerCalled = true; return { ok: true }; }, { allowOverwrite: true });
  const subTamper = await memEng.submitCommand({
    tool: 'device.get_status',
    params: { check: 'ok' },
    sourceChannel: 'desktop',
    targetDeviceId: reg0.device.id,
    idempotencyKey: 'fn-tamper-1'
  });
  const storedCmd = await memProv.getCommandById(subTamper.command.id);
  storedCmd.params = { check: 'adulterado' };
  const execTamper = await memEng.executeCommand(subTamper.command.id, { channel: 'desktop', deviceId: reg0.device.id });
  assert.equal(execTamper.ok, false);
  assert.equal(tamperedHandlerCalled, false);

  // 4) Caminho real desktop: LocalDeviceAgent -> CommandEngine -> SupabaseHubProvider passa p_device_id em claim/finish e usa RPCs para devices
  const rpcLog = [];
  const deviceUuid = '22222222-2222-4222-8222-222222222222';
  const cmdUuid = '33333333-3333-4333-8333-333333333333';
  const leaseUuid = '44444444-4444-4444-8444-444444444444';
  const paramsObj = { instruction: 'Verificar CI', inputMode: 'text' };
  const fakeRow = {
    id: cmdUuid,
    tool: 'pwa.instruction',
    params_enc: JSON.stringify(paramsObj),
    params_hash: computeParamsHash(paramsObj),
    summary_enc: 'Instrução remota',
    source_channel: 'pwa',
    target_device_id: deviceUuid,
    status: 'pending',
    idempotency_key: 'fn-real-path-1'
  };
  const fakeSync = {
    user: { id: 'user-1' },
    e2eeKey: Buffer.alloc(32, 1),
    _encrypt: (s) => String(s),
    _decrypt: (s) => String(s),
    supabase: {
      rpc: async (name, args) => {
        rpcLog.push({ name, args });
        if (name === 'hub_register_device') return { data: { ok: true, device: { id: deviceUuid, status: 'online', last_seen_at: new Date().toISOString() } }, error: null };
        if (name === 'hub_claim_command') return { data: { ok: true, lease: leaseUuid, command: { ...fakeRow, status: 'running' } }, error: null };
        if (name === 'hub_finish_command') return { data: { ok: true, command: { ...fakeRow, status: args.p_status } }, error: null };
        return { data: { ok: true }, error: null };
      },
      from: (table) => ({
        select: () => {
          let wantedStatus = null;
          const q = {
            eq: (col, val) => { if (col === 'status') wantedStatus = val; return q; },
            order: () => q,
            limit: () => q,
            maybeSingle: async () => (table === 'commands' ? { data: fakeRow, error: null } : { data: null, error: null }),
            then: (resolve) => {
              const rows = table === 'commands' && (!wantedStatus || wantedStatus === fakeRow.status) ? [fakeRow] : [];
              return Promise.resolve({ data: rows, error: null }).then(resolve);
            }
          };
          return q;
        },
        insert: () => ({ select: () => ({ single: async () => ({ data: { id: 'n1' }, error: null }) }) })
      })
    }
  };
  const supaProv = new SupabaseHubProvider(fakeSync);
  const supaEng = new CommandEngine(supaProv);
  const agentReal = new LocalDeviceAgent({
    deviceKey: 'pc-real-1',
    deviceName: 'PC Real',
    provider: supaProv,
    engine: supaEng,
    onRemoteInstruction: async (item) => ({ ok: true, received: item.instruction })
  });
  await agentReal.register();
  const pollReal = await agentReal.pollAndExecute();
  assert.equal(pollReal.processed, 1);
  assert.equal(pollReal.results[0].ok, true);

  const regCall = rpcLog.find((c) => c.name === 'hub_register_device');
  const claimCall = rpcLog.find((c) => c.name === 'hub_claim_command');
  const finishCall = rpcLog.find((c) => c.name === 'hub_finish_command');
  assert.ok(regCall, 'registerDevice deve usar RPC hub_register_device');
  assert.equal(claimCall.args.p_device_id, deviceUuid, 'hub_claim_command deve receber p_device_id do LocalDeviceAgent');
  assert.equal(finishCall.args.p_device_id, deviceUuid, 'hub_finish_command deve receber p_device_id do LocalDeviceAgent');

  // 5) Resumo longo de aprovação (>2500 chars) NÃO sofre truncamento decisório na UI do PWA e exibe parâmetros verificados
  const longSecret = 'segredo-longo-aprovacao';
  const tailMarker = 'DESTINATARIO_FINAL_CRITICO_999';
  const longSummary = `Enviar Gmail | Para: final@empresa.com | ${'Detalhe importante '.repeat(140)}${tailMarker}`;
  const longSummaryEnc = await core.encryptE2eeV2(longSummary, longSecret);
  const longParams = { toEmail: 'final@empresa.com', body: tailMarker };
  const longParamsEnc = await core.encryptE2eeV2(core.stableStringify(longParams), longSecret);
  const longParamsHash = await core.computeCommandParamsHash('gmail.send_mail', longParams);
  const longCmdId = '88888888-8888-4888-8888-888888888888';
  const longHarness = createAppVmHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/approvals')) {
        return { ok: true, status: 200, json: async () => [{ id: '11111111-1111-4111-8111-111111111111', command_id: longCmdId, tool: 'gmail.send_mail', risk_level: 'high', params_hash: longParamsHash, summary_enc: longSummaryEnc }] };
      }
      if (url.includes('/rest/v1/commands')) {
        return { ok: true, status: 200, json: async () => [{ id: longCmdId, tool: 'gmail.send_mail', params_enc: longParamsEnc, params_hash: longParamsHash }] };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await longHarness.loginViaDom({ e2ee: longSecret });
  const renderedText = longHarness.collectAllText(longHarness.elements.get('approvalsList'));
  assert.equal(renderedText.includes(tailMarker), true, 'Resumo de aprovação não pode sofrer truncamento decisório');
  assert.equal(renderedText.includes('Parâmetros verificados (SHA-256 OK)'), true);
  assert.equal(renderedText.includes('resumo truncado'), false);
});

test('PWA Rev-1 (Executor Desktop): LocalDeviceAgent processa pwa.instruction e pwa.request_revision via RPC atômica (bloqueando submit direto)', async () => {
  const received = [];
  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);
  const agent = new LocalDeviceAgent({
    deviceKey: 'pc-test-1',
    deviceName: 'PC Lucas',
    provider,
    engine,
    onRemoteInstruction: async (item) => {
      received.push(item);
      return { ok: true, recorded: true };
    }
  });
  await agent.register();

  // pwa.request_revision direto via submitCommand DEVE ser recusado (alinhado ao SQL)
  const directRev = await engine.submitCommand({
    tool: 'pwa.request_revision',
    params: { approvalId: '11111111-1111-4111-8111-111111111111', note: 'Bypass direto' },
    sourceChannel: 'pwa',
    idempotencyKey: 'pwa-rev-bypass'
  });
  assert.equal(directRev.ok, false);

  const sub1 = await engine.submitCommand({
    tool: 'pwa.instruction',
    params: { instruction: 'Gerar resumo do CI', inputMode: 'text' },
    sourceChannel: 'pwa',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 'pwa-inst-1'
  });
  assert.equal(sub1.ok, true);
  assert.equal((await engine.executeCommand(sub1.command.id, { channel: 'desktop', deviceId: agent.deviceId })).ok, true);

  // Revisão criada atomicamente via requestApprovalRevision -> executada pelo agente
  const sens = await engine.submitCommand({
    tool: 'gcal.create_event',
    params: { subject: 'Reunião', startIso: '2026-12-22T10:00:00Z' },
    sourceChannel: 'desktop',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 'pwa-sens-for-rev'
  });
  const revParams = { approvalId: sens.approval.id, note: 'Ajustar destinatário' };
  const rev = await provider.requestApprovalRevision(sens.approval.id, {
    params: revParams,
    paramsHash: computeParamsHash(revParams),
    summary: 'Pedido de correção',
    idempotencyKey: 'pwa-rev-atomic-1',
    channel: 'pwa',
    targetDeviceId: agent.deviceId
  });
  assert.equal(rev.ok, true);
  assert.equal((await engine.executeCommand(rev.revisionCommandId, { channel: 'desktop', deviceId: agent.deviceId })).ok, true);
  assert.equal(received.length, 2);
});

test('PWA P0/P1: env-config fail-closed, seletor multi-desktop, seed E2EE, plaintext rejeitado, scrub decisório, dedup por commandId e compatibilidade bidirecional', async (t) => {
  // P0-4: sem env-config OU host desconhecido -> bloqueia login e NUNCA cai para produção
  const noEnvHarness = createAppVmHarness({ hostname: '127.0.0.1', skipEnvConfig: true });
  assert.equal(noEnvHarness.elements.get('cfgUrl').disabled, true);
  const unknownHostHarness = createAppVmHarness({ hostname: 'evil-or-unknown.example.org' });
  assert.deepEqual(Array.from(unknownHostHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs), []);
  assert.equal(unknownHostHarness.elements.get('cfgUrl').disabled, true);

  // P1-6 & P1-7: bootstrap E2EE via devices.e2ee_check_enc (0 aprovações/eventos) + seletor de desktop quando há 2 online
  const secret = 'chave-seed-bootstrap-123';
  const seedEnc = await core.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const dev1 = '11111111-1111-4111-8111-111111111111';
  const dev2 = '22222222-2222-4222-8222-222222222222';
  const nowIso = new Date().toISOString();
  const sentRpcs = [];
  const multiHarness = createAppVmHarness({
    fetchImpl: async (url, opts) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/devices')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: dev1, name: 'PC Escritorio', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true },
            { id: dev2, name: 'Notebook Casa', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }
          ]
        };
      }
      if (url.includes('/rest/v1/rpc/hub_submit_command')) {
        sentRpcs.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await multiHarness.loginViaDom({ e2ee: secret });
  assert.equal(multiHarness.elements.get('desktopSelectorWrap').classList.contains('hidden'), false, 'Seletor de desktop deve aparecer com 2 online');

  // Sem escolher desktop -> bloqueia envio
  multiHarness.elements.get('cmdInput').value = 'Rodar checklist de staging';
  multiHarness.elements.get('cmdSendBtn').dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  assert.equal(sentRpcs.length, 0);

  // Escolhe dev2 -> envia p_target_device_id = dev2
  multiHarness.elements.get('targetDeviceSelect').value = dev2;
  await multiHarness.elements.get('targetDeviceSelect').dispatchEvent({ type: 'change' });
  await multiHarness.elements.get('cmdSendBtn').dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  assert.equal(sentRpcs.length, 1);
  assert.equal(sentRpcs[0].p_target_device_id, dev2);

  // P1-8 & P1-9: plaintext em cloud NÃO é aprovável; paramsHashOk fail-closed (sem comando vinculado bloqueia); destinatário preservado
  const appPlainId = 'aaaa1111-1111-4111-8111-111111111111';
  const appEncId = 'bbbb2222-2222-4222-8222-222222222222';
  const appMissingCmdId = 'cccc3333-3333-4333-8333-333333333333';
  const encCmdId = 'dddd4444-4444-4444-8444-444444444444';
  const encParamsObj = { toEmail: 'diretor@empresa.com', subject: 'Relatório Q4' };
  const encParamsStr = await core.encryptE2eeV2(core.stableStringify(encParamsObj), secret);
  const encParamsHash = await core.computeCommandParamsHash('gmail.send_mail', encParamsObj);
  const sumRealEnc = await core.encryptE2eeV2('Enviar Gmail para diretor@empresa.com — Assunto: Relatório Q4', secret);
  const plainAppHarness = createAppVmHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/approvals')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: appPlainId, command_id: encCmdId, tool: 'gmail.send_mail', risk_level: 'high', params_hash: encParamsHash, summary_enc: 'Resumo em texto puro malicioso' },
            { id: appEncId, command_id: encCmdId, tool: 'gmail.send_mail', risk_level: 'medium', params_hash: encParamsHash, summary_enc: sumRealEnc },
            { id: appMissingCmdId, command_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: encParamsHash, summary_enc: sumRealEnc }
          ]
        };
      }
      if (url.includes('/rest/v1/commands')) {
        return { ok: true, status: 200, json: async () => [{ id: encCmdId, tool: 'gmail.send_mail', params_enc: encParamsStr, params_hash: encParamsHash }] };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await plainAppHarness.loginViaDom({ e2ee: secret });
  const cards = plainAppHarness.elements.get('approvalsList').children;
  const plainApproveBtn = plainAppHarness.findAll(cards[0], (n) => n.dataset && n.dataset.action === 'approve')[0];
  assert.equal(plainApproveBtn.disabled, true, 'Resumo plaintext em cloud nunca pode habilitar Aprovar');
  const encApproveBtn = plainAppHarness.findAll(cards[1], (n) => n.dataset && n.dataset.action === 'approve')[0];
  assert.equal(encApproveBtn.disabled, false, 'Aprovação com summary+params+hash válidos deve habilitar');
  const encCardText = plainAppHarness.collectAllText(cards[1]);
  assert.equal(encCardText.includes('diretor@empresa.com'), true, 'Destinatário decisório deve ser preservado sem scrub silencioso');
  const missingCmdBtn = plainAppHarness.findAll(cards[2], (n) => n.dataset && n.dataset.action === 'approve')[0];
  assert.equal(missingCmdBtn.disabled, true, 'paramsHashOk fail-closed: comando ausente/erro de busca deve bloquear Aprovar');

  // P1-9: input muito longo ou com segredo é recusado com erro explícito (sem truncar/alterar silenciosamente)
  assert.equal((await core.buildPwaInstructionCommand({ text: 'x'.repeat(650), e2eeSecret: secret })).ok, false);
  assert.equal((await core.buildPwaInstructionCommand({ text: 'usar ghp_1234567890abcdef', e2eeSecret: secret })).ok, false);

  // P1-9: storage.addTask deduplica por commandId mesmo após tarefa concluída
  const tmpDir = makeTempDir();
  t.after(() => cleanupTempDir(tmpDir));
  const st = new MuseStorage(tmpDir);
  st.addTask({ title: '[PWA] Instrução única', priority: 'high', due: 'pwa', commandId: 'cmd-dedup-1' });
  assert.equal(st.getTasks().length, 1);
  st.toggleTask(st.getTasks()[0].id); // marca como concluída
  st.addTask({ title: '[PWA] Instrução única', priority: 'high', due: 'pwa', commandId: 'cmd-dedup-1' });
  assert.equal(st.getTasks().length, 1, 'Retry do mesmo commandId não pode duplicar tarefa mesmo após concluída');

  // P0-1: compatibilidade bidirecional do SupabaseHubProvider contra banco pré-20261221 (42883)
  let legacyUpsertCalled = false;
  let legacy3ArgClaimCalled = false;
  const legacySync = {
    user: { id: 'u1' },
    e2eeKey: Buffer.alloc(32, 2),
    _encrypt: (s) => `e2ee:v2:AAAAAAAAAAAAAAAA:${Buffer.from(String(s).padEnd(24, 'x')).toString('base64')}`,
    _decrypt: (s) => String(s),
    supabase: {
      rpc: async (name, args) => {
        if (name === 'hub_register_device') return { data: null, error: { code: '42883', message: 'function hub_register_device does not exist' } };
        if (name === 'hub_claim_command' && Object.prototype.hasOwnProperty.call(args, 'p_device_id')) {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find the function hub_claim_command(4)' } };
        }
        if (name === 'hub_claim_command') {
          legacy3ArgClaimCalled = true;
          return { data: { ok: true, lease: 'lease-1', command: { id: 'c1', tool: 'device.get_status', status: 'running' } }, error: null };
        }
        return { data: { ok: true }, error: null };
      },
      from: (table) => ({
        upsert: () => {
          if (table === 'devices') legacyUpsertCalled = true;
          return { select: () => ({ single: async () => ({ data: { id: 'dev-leg-1', status: 'online' }, error: null }) }) };
        }
      })
    }
  };
  const legProv = new SupabaseHubProvider(legacySync);
  const legReg = await legProv.registerDevice({ deviceKey: 'pc-leg', name: 'PC Legado' });
  assert.equal(legReg.ok, true);
  assert.equal(legReg.legacyCompat, true);
  assert.equal(legacyUpsertCalled, true);
  const legClaim = await legProv.claimCommand('c1', { channel: 'desktop', expectedParamsHash: 'h1', deviceId: 'dev-leg-1' });
  assert.equal(legClaim.ok, true);
  assert.equal(legacy3ArgClaimCalled, true);

  // P0-3: finish idempotente e renovação de lease no InMemoryHubProvider
  const leaseProv = new InMemoryHubProvider();
  const leaseEng = new CommandEngine(leaseProv);
  const ldev = await leaseProv.registerDevice({ deviceKey: 'pc-l', name: 'PC L' });
  const lsub = await leaseEng.submitCommand({ tool: 'device.get_status', params: {}, sourceChannel: 'desktop', targetDeviceId: ldev.device.id, idempotencyKey: 'lease-test-1' });
  const lcl = await leaseProv.claimCommand(lsub.command.id, { channel: 'desktop', deviceId: ldev.device.id });
  assert.equal((await leaseProv.renewCommandLease(lsub.command.id, lcl.lease, { deviceId: ldev.device.id })).ok, true);
  const lf1 = await leaseProv.finishCommand(lsub.command.id, lcl.lease, { status: 'completed', channel: 'desktop', deviceId: ldev.device.id });
  const lf2 = await leaseProv.finishCommand(lsub.command.id, lcl.lease, { status: 'completed', channel: 'desktop', deviceId: ldev.device.id });
  assert.equal(lf1.ok, true);
  assert.equal(lf2.ok, true);
  assert.equal(lf2.idempotent, true);
});

test('PWA Reconciliação pós-crash & Falha de renew: running expirado faz reclaim seguro de idempotente, marca unknown em sensível/email.confirm_sent e falha de renew não marca completed', async () => {
  let fakeNow = Date.parse('2026-12-21T15:00:00Z');
  const provider = new InMemoryHubProvider({ now: () => fakeNow });
  const engine = new CommandEngine(provider, { now: () => fakeNow });
  let pwaRuns = 0;
  let confirmRuns = 0;
  engine.registerHandler('email.confirm_sent', async () => { confirmRuns += 1; return { ok: true }; });

  const agent = new LocalDeviceAgent({
    deviceKey: 'pc-crash-test',
    deviceName: 'PC Crash',
    provider,
    engine,
    now: () => fakeNow,
    onRemoteInstruction: async () => { pwaRuns += 1; return { ok: true }; }
  });
  await agent.register();

  // 1) Crash pós-claim em pwa.instruction (idempotente) + email.confirm_sent (não-reclaimável)
  const inst = await engine.submitCommand({
    tool: 'pwa.instruction',
    params: { instruction: 'Reconciliar após crash', inputMode: 'text' },
    sourceChannel: 'pwa',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 'crash-inst-1'
  });
  const conf = await engine.submitCommand({
    tool: 'email.confirm_sent',
    params: { draftId: 'draft-99', subject: 'Confirmar' },
    sourceChannel: 'desktop',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 'crash-conf-1'
  });
  await provider.claimCommand(inst.command.id, { channel: 'desktop', deviceId: agent.deviceId });
  await provider.claimCommand(conf.command.id, { channel: 'desktop', deviceId: agent.deviceId });

  // Avança relógio 6 minutos (lease de 5 min expira) -> agente reinicia e roda pollAndExecute()
  fakeNow += 6 * 60 * 1000;
  const poll = await agent.pollAndExecute();
  assert.equal(poll.processed, 2);
  assert.equal((await provider.getCommandById(inst.command.id)).status, 'completed', 'pwa.instruction idempotente deve ser reclaimed e concluída');
  assert.equal(pwaRuns, 1);
  assert.equal((await provider.getCommandById(conf.command.id)).status, 'unknown', 'email.confirm_sent não-reclaimável deve virar unknown sem reexecutar');
  assert.equal(confirmRuns, 0);

  // 2) Falha de renewCommandLease durante handler longo NÃO é ignorada -> marca como unknown (nunca completed)
  const slowEngine = new CommandEngine(provider, { now: () => fakeNow });
  slowEngine.leaseRenewIntervalMs = 20;
  provider.renewCommandLease = async () => ({ ok: false, error: 'lease perdido' });
  slowEngine.registerHandler('device.get_status', async () => {
    await flushMicrotasks(55);
    return { ok: true };
  });
  const slowSub = await slowEngine.submitCommand({
    tool: 'device.get_status',
    params: {},
    sourceChannel: 'desktop',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 'slow-renew-fail-1'
  });
  const slowExec = await slowEngine.executeCommand(slowSub.command.id, { channel: 'desktop', deviceId: agent.deviceId });
  assert.equal(slowExec.ok, false);
  assert.equal(slowExec.unknown, true);
  assert.equal((await provider.getCommandById(slowSub.command.id)).status, 'unknown');
});
