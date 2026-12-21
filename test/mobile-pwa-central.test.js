'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../lib/pwa-central.js');
const { CommandEngine } = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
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
  const harness = createAppVmHarness({
    speechResult: { transcript: 'Gerar resumo do CI', confidence: 0.95 },
    fetchImpl: async (url, opts) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt_1', refresh_token: 'rt_1' }) };
      if (url.includes('/rest/v1/rpc/')) {
        rpcCalls.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await harness.loginViaDom({ e2ee: 'segredo-e2ee-12345' });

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

  // 4) Marca confirmação visual -> envia cifrado e2ee:v2:
  harness.elements.get('voiceConfirmChk').checked = true;
  harness.elements.get('voiceConfirmChk').dispatchEvent({ type: 'change' });
  harness.elements.get('cmdSendBtn').dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  assert.equal(rpcCalls.length, 1);
  assert.match(rpcCalls[0].body.p_params_enc, /^e2ee:v2:/);
  assert.match(rpcCalls[0].body.p_summary_enc, /^e2ee:v2:/);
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

  // Validação estrutural e2ee:v2 + arquivo rollback executável
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:iv:ct'), false);
  assert.equal(core.isValidE2eeV2Format('e2ee:v2:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB'), true);
  const rollbackSql = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '20261221_mobile_pwa_central.rollback.sql'), 'utf8');
  assert.match(rollbackSql, /DROP FUNCTION IF EXISTS public\.hub_claim_command\(uuid, text, text, uuid\)/);
  assert.match(rollbackSql, /DROP TABLE IF EXISTS public\.push_subscriptions CASCADE/);

  // Headers HTTPS de hospedagem (_headers) e servidor local
  const headersFile = fs.readFileSync(path.join(ROOT, 'pwa', '_headers'), 'utf8');
  assert.match(headersFile, /frame-ancestors 'none'/);
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);

  // Push honestamente rotulado como Preview local
  const html = fs.readFileSync(path.join(ROOT, 'pwa', 'index.html'), 'utf8');
  assert.match(html, /Notificações Push \(Preview local\)/);

  // Contrato SQL + grants explícitos + script versionado de validação RLS
  const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '20261221_mobile_pwa_central.sql'), 'utf8');
  assert.match(sql, /p_params_enc !~ v_e2ee_re/);
  assert.match(sql, /p_summary_enc !~ v_e2ee_re/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.hub_claim_command\(uuid, text, text, uuid\) TO authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.push_subscriptions FROM PUBLIC, anon, authenticated/);
  assert.equal(/ALTER TABLE\s+public\.(tasks|reminders|messages|user_files|user_profiles|user_sync_tokens)/i.test(sql), false);

  const rlsScript = fs.readFileSync(path.join(ROOT, 'supabase', 'tests', 'pwa_rls_validation.sql'), 'utf8');
  assert.match(rlsScript, /PWA_STAGING_RLS_ALL_PASSED/);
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
