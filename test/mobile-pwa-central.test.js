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

const ROOT = path.join(__dirname, '..');

function makeFakeJwt(payloadObj) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${h}.${p}.fakesig123456`;
}

function flushMicrotasks(ms = 25) {
  return new Promise((r) => setTimeout(r, ms));
}

function createAppVmHarness({ hostname = '127.0.0.1', fetchImpl = null, speechResult = null } = {}) {
  const elements = new Map();
  function makeEl(id, tag = 'div') {
    const classes = new Set(id === 'demoModeBtn' || id === 'voiceConfirmWrap' || id === 'feedbackBanner' || id === 'e2eeLockBtn' ? ['hidden'] : []);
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
        if (evObj.type === 'click' && el.disabled) return;
        const list = listeners.get(evObj.type) || [];
        for (const fn of list) fn(evObj);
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
    'connDot', 'modeBadge', 'refreshBtn', 'feedbackBanner', 'authCard', 'mainArea', 'bottomNav',
    'e2eeStatusPill', 'e2eeUnlockInput', 'e2eeUnlockBtn', 'e2eeLockBtn',
    'loginForm', 'cfgUrl', 'cfgKey', 'loginEmail', 'loginPassword', 'e2eePass', 'demoModeBtn',
    'stBranch', 'stHead', 'stCi', 'stEnv', 'stNext', 'stBlockers', 'approvalsList',
    'timelineFilters', 'timelineList', 'cmdInput', 'voiceConfirmWrap', 'voiceConfirmChk',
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
  vm.runInContext(envSrc, sandbox, { filename: 'env-config.js' });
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
    elements.get('loginForm').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await flushMicrotasks(40);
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
  const secret = 'chave-e2ee-teste-aprovacao';
  const summaryEnc = await core.encryptE2eeV2('Enviar e-mail para cliente@example.com', secret);
  let approveRpcCalls = 0;

  const harness = createAppVmHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/approvals')) {
        return { ok: true, status: 200, json: async () => [{ id: validId, tool: 'gmail.send_mail', risk_level: 'high', summary_enc: summaryEnc }] };
      }
      if (url.includes('/rest/v1/rpc/hub_decide_approval')) {
        approveRpcCalls += 1;
        await flushMicrotasks(20);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });

  // Login SEM chave E2EE -> resumo cifrado ilegível -> TODOS os 3 botões desabilitados
  await harness.loginViaDom({ e2ee: '' });
  const lockedText = harness.collectAllText(harness.elements.get('approvalsList'));
  assert.equal(lockedText.includes('e2ee:v2:'), false);
  const lockedBtns = harness.findAll(harness.elements.get('approvalsList'), (n) => n.tagName === 'BUTTON');
  assert.equal(lockedBtns.length, 3);
  assert.ok(lockedBtns.every((b) => b.disabled === true), 'Sem E2EE desbloqueado, todos os botões devem ficar desabilitados');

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
  const prodHarness = createAppVmHarness({ hostname: 'staging-pwa.example.com' });
  assert.equal(prodHarness.elements.get('demoModeBtn').classList.contains('hidden'), true);

  // Staging host aceita SOMENTE staging ref (recusa prod); prod host aceita SOMENTE prod ref (recusa staging)
  const stagingHarness = createAppVmHarness({ hostname: 'staging-pwa.example.com' });
  assert.deepEqual(Array.from(stagingHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs), ['gzihhrnebuzvsbicqnyf']);
  assert.equal(core.validatePwaConfig({
    supabaseUrl: 'https://uvhcjjyphvcnprxxvwih.supabase.co',
    publishableKey: 'sb_publishable_fake',
    allowedProjectRefs: stagingHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs
  }).ok, false, 'Host de staging não pode aceitar projeto de produção');

  const prodOnlyHarness = createAppVmHarness({ hostname: 'muse-central.example.com' });
  assert.deepEqual(Array.from(prodOnlyHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs), ['uvhcjjyphvcnprxxvwih']);
  assert.equal(core.validatePwaConfig({
    supabaseUrl: 'https://gzihhrnebuzvsbicqnyf.supabase.co',
    publishableKey: 'sb_publishable_fake',
    allowedProjectRefs: prodOnlyHarness.sandbox.MUSE_PWA_ENV.allowedProjectRefs
  }).ok, false, 'Host de produção não pode aceitar projeto de staging');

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

  // Headers HTTPS de hospedagem (_headers) e servidor local
  const headersFile = fs.readFileSync(path.join(ROOT, 'pwa', '_headers'), 'utf8');
  assert.match(headersFile, /frame-ancestors 'none'/);
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);

  // Push honesto (sem promessa de push remoto) + SW sem skipWaiting() cego no install + main.js com onRemoteInstruction
  const html = fs.readFileSync(path.join(ROOT, 'pwa', 'index.html'), 'utf8');
  assert.match(html, /Preferências Locais \(Sem Push Remoto\)/);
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
  memEng.registerHandler('device.get_status', async () => { tamperedHandlerCalled = true; return { ok: true }; });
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

  // 5) Resumo longo de aprovação (>2500 chars) NÃO sofre truncamento decisório na UI do PWA
  const longSecret = 'segredo-longo-aprovacao';
  const tailMarker = 'DESTINATARIO_FINAL_CRITICO_999';
  const longSummary = `${'Detalhe importante '.repeat(140)}${tailMarker}`;
  const longSummaryEnc = await core.encryptE2eeV2(longSummary, longSecret);
  const longHarness = createAppVmHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/approvals')) {
        return { ok: true, status: 200, json: async () => [{ id: '11111111-1111-4111-8111-111111111111', tool: 'gmail.send_mail', risk_level: 'high', summary_enc: longSummaryEnc }] };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await longHarness.loginViaDom({ e2ee: longSecret });
  const renderedText = longHarness.collectAllText(longHarness.elements.get('approvalsList'));
  assert.equal(renderedText.includes(tailMarker), true, 'Resumo de aprovação não pode sofrer truncamento decisório');
  assert.equal(renderedText.includes('resumo truncado'), false);
});

test('PWA Rev-1 (Executor Desktop): LocalDeviceAgent processa pwa.instruction e pwa.request_revision na allowlist segura', async () => {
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
  await agent.heartbeat();

  const sub1 = await engine.submitCommand({
    tool: 'pwa.instruction',
    params: { instruction: 'Gerar resumo do CI', inputMode: 'text' },
    sourceChannel: 'pwa',
    idempotencyKey: 'pwa-inst-1'
  });
  assert.equal(sub1.ok, true);
  assert.equal((await engine.executeCommand(sub1.command.id, { channel: 'desktop' })).ok, true);

  const sub2 = await engine.submitCommand({
    tool: 'pwa.request_revision',
    params: { approvalId: '11111111-1111-4111-8111-111111111111', note: 'Ajustar destinatário' },
    sourceChannel: 'pwa',
    idempotencyKey: 'pwa-rev-1'
  });
  assert.equal(sub2.ok, true);
  assert.equal((await engine.executeCommand(sub2.command.id, { channel: 'desktop' })).ok, true);
  assert.equal(received.length, 2);
});
