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

function createAppVmHarness({ hostname = '127.0.0.1', fetchImpl = null, speechResult = null } = {}) {
  const elements = new Map();
  function makeEl(id, tag = 'div') {
    const classes = new Set(id === 'demoModeBtn' || id === 'voiceConfirmWrap' || id === 'feedbackBanner' ? ['hidden'] : []);
    const listeners = new Map();
    const children = [];
    let textContent = '';
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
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
    'loginForm', 'cfgUrl', 'cfgKey', 'loginEmail', 'loginPassword', 'e2eePass', 'demoModeBtn',
    'stBranch', 'stHead', 'stCi', 'stEnv', 'stNext', 'stBlockers', 'approvalsList',
    'timelineFilters', 'timelineList', 'cmdInput', 'voiceConfirmWrap', 'voiceConfirmChk',
    'voiceDictateBtn', 'cmdSendBtn', 'voiceHint', 'vapidPublicKey', 'notifMinPriority',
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
        ready: Promise.resolve({
          pushManager: {
            subscribe: async () => ({
              endpoint: 'https://push.example.test/sub/1',
              toJSON: () => ({ keys: { p256dh: 'fake_p256dh', auth: 'fake_auth' } })
            }),
            getSubscription: async () => ({ unsubscribe: async () => true })
          }
        }),
        controller: { postMessage: () => {} }
      }
    },
    Notification: { permission: 'granted', requestPermission: async () => 'granted' },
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

  const coreSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'pwa-core.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(coreSrc, sandbox, { filename: 'pwa-core.js' });
  vm.runInContext(appSrc, sandbox, { filename: 'app.js' });

  function collectAllText(el) {
    let acc = el.textContent || '';
    for (const c of el.children || []) acc += ' ' + collectAllText(c);
    return acc;
  }

  return { sandbox, elements, localStore, sessionStore, api: sandbox.__musePwaTestApi, collectAllText };
}

test('PWA P0-1: pwa/pwa-core.js é idêntico a lib/pwa-central.js e app.js exige confirmação visual para voz com confidence null/baixa mesmo após editar', async () => {
  const libSrc = fs.readFileSync(path.join(ROOT, 'lib', 'pwa-central.js'), 'utf8');
  const pwaCoreSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'pwa-core.js'), 'utf8');
  assert.equal(pwaCoreSrc, libSrc, 'pwa/pwa-core.js não pode divergir de lib/pwa-central.js');

  const fetchCalls = [];
  const harness = createAppVmHarness({
    speechResult: { transcript: 'Preparar resumo do CI', confidence: null },
    fetchImpl: async (url, opts) => {
      fetchCalls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });
  const { elements, api } = harness;
  api.state.mode = 'cloud';
  api.state.supabaseUrl = 'https://uvhcjjyphvcnprxxvwih.supabase.co';
  api.state.publishableKey = 'sb_publishable_fake';
  api.state.accessToken = 'fake_jwt';
  api.state.e2eeSecret = 'segredo-e2ee-teste-12345';

  // 1) Dita com confidence null -> origem DEVE ser 'voice' (nunca 'text')
  elements.get('voiceDictateBtn').dispatchEvent({ type: 'click' });
  assert.equal(api.state.commandOrigin, 'voice');
  assert.equal(api.state.voiceConfidence, null);
  assert.equal(elements.get('voiceConfirmWrap').classList.contains('hidden'), false);

  // 2) Edita texto ditado -> origem DEVE continuar 'voice'
  elements.get('cmdInput').value = 'Preparar resumo do CI de hoje';
  elements.get('cmdInput').dispatchEvent({ type: 'input' });
  assert.equal(api.state.commandOrigin, 'voice');

  // 3) Tenta enviar sem confirmação visual -> BLOQUEADO (0 chamadas RPC)
  const blocked = await api.handleSendCommand();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.needsVisualConfirmation, true);
  assert.equal(fetchCalls.length, 0);

  // 4) Marca confirmação visual -> envia cifrado e2ee:v2:
  elements.get('voiceConfirmChk').checked = true;
  elements.get('voiceConfirmChk').dispatchEvent({ type: 'change' });
  const sent = await api.handleSendCommand();
  assert.equal(sent.ok, true);
  const rpcCall = fetchCalls.find((c) => c.url.includes('/rpc/hub_submit_command'));
  assert.ok(rpcCall);
  assert.equal(rpcCall.body.p_tool, 'pwa.instruction');
  assert.match(rpcCall.body.p_params_enc, /^e2ee:v2:/);
  assert.match(rpcCall.body.p_summary_enc, /^e2ee:v2:/);
});

test('PWA P0-2: pedir correção usa RPC atômica e falha {ok:false} preserva aprovação sem falso sucesso', async () => {
  const validId = '11111111-1111-4111-8111-111111111111';
  const calls = [];
  const harness = createAppVmHarness({
    fetchImpl: async (url, opts) => {
      calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: false, error: 'Falha simulada na revisão.' }) };
    }
  });
  const { api, elements } = harness;
  api.state.mode = 'cloud';
  api.state.supabaseUrl = 'https://uvhcjjyphvcnprxxvwih.supabase.co';
  api.state.publishableKey = 'sb_publishable_fake';
  api.state.accessToken = 'fake_jwt';
  api.state.e2eeSecret = 'segredo-e2ee-teste-12345';
  api.state.approvals = [{ id: validId, tool: 'gcal.create_event', risk_level: 'high', summary_enc: 'Resumo' }];

  const res = await api.handleApprovalDecision(validId, 'request_correction', 'Ajustar horário para 16h');
  assert.equal(res.ok, false);
  // Chamou APENAS a RPC atômica hub_request_approval_revision (nunca hub_decide_approval separado)
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/rpc\/hub_request_approval_revision$/);
  assert.match(calls[0].body.p_params_enc, /^e2ee:v2:/);
  // Aprovação preservada na lista local e banner exibe erro (sem falso sucesso)
  assert.equal(api.state.approvals.length, 1);
  assert.match(elements.get('feedbackBanner').textContent, /Falha simulada/i);
});

test('PWA P0-3: contrato e2ee:v2 compatível com desktop; nunca exibe ciphertext cru nem envia texto puro em *_enc', async () => {
  const secret = 'chave-compartilhada-desktop-pwa-2026';
  const encryptedByPwa = await core.encryptE2eeV2('Assunto secreto da reunião', secret);
  assert.match(encryptedByPwa, /^e2ee:v2:/);

  // Decifragem compatível com algoritmo HKDF-SHA256 + AES-256-GCM do desktop (supabase-sync.js)
  const keyDesktop = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from('muse-e2ee-salt-v2', 'utf8'), Buffer.from('muse-e2ee-aes256gcm', 'utf8'), 32));
  const [, , ivB64, combB64] = encryptedByPwa.split(':');
  const iv = Buffer.from(ivB64, 'base64');
  const comb = Buffer.from(combB64, 'base64');
  const dec = crypto.createDecipheriv('aes-256-gcm', keyDesktop, iv);
  dec.setAuthTag(comb.subarray(comb.length - 16));
  const plain = Buffer.concat([dec.update(comb.subarray(0, comb.length - 16)), dec.final()]).toString('utf8');
  assert.equal(plain, 'Assunto secreto da reunião');

  // Sem chave E2EE -> envio bloqueado (não envia texto puro em *_enc)
  const blocked = await core.buildPwaInstructionCommand({ text: 'Comando', inputMode: 'text', e2eeSecret: '' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.needsE2eeUnlock, true);

  // UI sem chave E2EE não exibe ciphertext cru `e2ee:v2:`
  const harness = createAppVmHarness();
  harness.api.state.e2eeSecret = '';
  harness.api.state.approvals = [{ id: '11111111-1111-4111-8111-111111111111', tool: 'gmail.send_mail', risk_level: 'high', summary_enc: encryptedByPwa }];
  await harness.api.renderApprovals();
  const domTextLocked = harness.collectAllText(harness.elements.get('approvalsList'));
  assert.equal(domTextLocked.includes('e2ee:v2:'), false);
  assert.match(domTextLocked, /Conteúdo cifrado/i);

  // UI com chave E2EE em memória decifra corretamente
  harness.api.state.e2eeSecret = secret;
  await harness.api.renderApprovals();
  const domTextUnlocked = harness.collectAllText(harness.elements.get('approvalsList'));
  assert.match(domTextUnlocked, /Assunto secreto da reunião/);
});

test('PWA P0-4: LocalDeviceAgent executa pwa.instruction e pwa.request_revision na allowlist segura', async () => {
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
  const exec1 = await engine.executeCommand(sub1.command.id, { channel: 'desktop' });
  assert.equal(exec1.ok, true);

  const sub2 = await engine.submitCommand({
    tool: 'pwa.request_revision',
    params: { approvalId: '11111111-1111-4111-8111-111111111111', note: 'Ajustar destinatário' },
    sourceChannel: 'pwa',
    idempotencyKey: 'pwa-rev-1'
  });
  assert.equal(sub2.ok, true);
  const exec2 = await engine.executeCommand(sub2.command.id, { channel: 'desktop' });
  assert.equal(exec2.ok, true);

  assert.equal(received.length, 2);
  assert.equal(received[0].kind, 'instruction');
  assert.equal(received[1].kind, 'revision');
});

test('PWA P0-5 & P0-6: 401 dispara refresh_token, signOut revoga dispositivo push, demo oculto fora de localhost e projeto fixado', async () => {
  // Fora de localhost: demoModeBtn fica oculto e projeto divergente é recusado
  const prodHarness = createAppVmHarness({ hostname: 'muse-central.example.com' });
  assert.equal(prodHarness.elements.get('demoModeBtn').classList.contains('hidden'), true);

  const wrongProj = core.validatePwaConfig({
    supabaseUrl: 'https://outro-projeto.supabase.co',
    publishableKey: 'sb_publishable_fake',
    expectedProjectRef: 'uvhcjjyphvcnprxxvwih'
  });
  assert.equal(wrongProj.ok, false);

  const srFail = core.validatePwaConfig({
    supabaseUrl: 'https://uvhcjjyphvcnprxxvwih.supabase.co',
    publishableKey: makeFakeJwt({ role: 'service_role' }),
    expectedProjectRef: 'uvhcjjyphvcnprxxvwih'
  });
  assert.equal(srFail.ok, false);

  // Fluxo 401 -> refresh_token -> retry automático + revogação completa no signOut
  let attempts = 0;
  const calledUrls = [];
  const sessHarness = createAppVmHarness({
    fetchImpl: async (url) => {
      calledUrls.push(url);
      if (url.includes('/auth/v1/token?grant_type=refresh_token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'new_jwt', refresh_token: 'new_rt' }) };
      }
      if (url.includes('/rest/v1/approvals')) {
        attempts += 1;
        if (attempts === 1) return { ok: false, status: 401, json: async () => ({ message: 'JWT expired' }) };
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });
  sessHarness.api.state.mode = 'cloud';
  sessHarness.api.state.supabaseUrl = 'https://uvhcjjyphvcnprxxvwih.supabase.co';
  sessHarness.api.state.publishableKey = 'sb_publishable_fake';
  sessHarness.api.state.accessToken = 'expired_jwt';
  sessHarness.api.state.refreshToken = 'old_rt';
  sessHarness.api.state.subscriptionId = '22222222-2222-4222-8222-222222222222';
  sessHarness.api.state.e2eeSecret = 'segredo-em-memoria';

  const data = await sessHarness.api.supaFetch('/rest/v1/approvals');
  assert.deepEqual(data, []);
  assert.equal(sessHarness.api.state.accessToken, 'new_jwt');

  await sessHarness.api.performSignOut();
  assert.equal(calledUrls.some((u) => u.includes('/rpc/hub_revoke_push_subscription')), true);
  assert.equal(calledUrls.some((u) => u.includes('/auth/v1/logout?scope=local')), true);
  assert.equal(sessHarness.api.state.e2eeSecret, '');
  assert.equal(sessHarness.api.state.accessToken, '');
});

test('PWA P0-7: headers HTTP, ícones PNG/apple, cache v2, quiet hours e contrato SQL endurecido (push_subscriptions sem SELECT)', () => {
  assert.match(SECURITY_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');

  // PNG headers reais
  const png192 = fs.readFileSync(path.join(ROOT, 'pwa', 'icon-192.png'));
  const png512 = fs.readFileSync(path.join(ROOT, 'pwa', 'icon-512.png'));
  assert.deepEqual(Array.from(png192.subarray(0, 4)), [137, 80, 78, 71]);
  assert.deepEqual(Array.from(png512.subarray(0, 4)), [137, 80, 78, 71]);

  const html = fs.readFileSync(path.join(ROOT, 'pwa', 'index.html'), 'utf8');
  assert.match(html, /apple-touch-icon/);
  assert.match(html, /pwa-core\.js/);

  const sw = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8');
  assert.match(sw, /muse-pwa-shell-v2/);
  assert.match(sw, /SET_NOTIF_PREFS/);

  // Quiet hours & lock-screen sanitization
  const blocked = core.sanitizeLockScreenNotification(
    { priority: 'urgent', sensitivity: 'sensitive', title: 'OTP 998877' },
    { enabled: true, minPriority: 'important', quietHoursEnabled: true, quietStart: '22:00', quietEnd: '07:00' },
    new Date('2026-12-21T23:45:00')
  );
  assert.equal(blocked.deliver, false);

  // Contrato SQL endurecido: ZERO SELECT para authenticated em push_subscriptions, RPC atômica, allowlist completa
  const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '20261221_mobile_pwa_central.sql'), 'utf8');
  assert.match(sql, /REVOKE ALL ON TABLE public\.push_subscriptions FROM PUBLIC, anon, authenticated/);
  assert.equal(/GRANT SELECT ON TABLE public\.push_subscriptions/i.test(sql), false);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.hub_list_my_mobile_devices/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.hub_request_approval_revision/);
  assert.match(sql, /'pwa\.instruction',\s*'pwa\.request_revision'/);
  assert.equal(/ALTER TABLE\s+public\.(tasks|reminders|messages|user_files|user_profiles|user_sync_tokens)/i.test(sql), false);
});
