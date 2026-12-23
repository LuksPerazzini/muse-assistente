'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pwaCore = require('../lib/pwa-central.js');

const ROOT = path.join(__dirname, '..');

function createFakeElement(tag, id = '', byId = null) {
  const listeners = new Map();
  const classes = new Set();
  let _textContent = '';
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    get textContent() { return _textContent; },
    set textContent(v) {
      _textContent = String(v ?? '');
      if (_textContent === '') el.children = [];
    },
    dataset: {},
    style: {},
    children: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
      contains: (c) => classes.has(c)
    },
    append: (...nodes) => el.children.push(...nodes),
    appendChild: (node) => { el.children.push(node); return node; },
    insertAdjacentElement: (_pos, node) => {
      if (node && node.id && byId) byId.set(node.id, node);
      return node;
    },
    remove: () => {
      if (el.id && byId) byId.delete(el.id);
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    async trigger(ev, eventObj = {}) {
      const fns = listeners.get(ev) || [];
      for (const fn of fns) {
        await fn({ preventDefault() {}, target: el, ...eventObj });
      }
    },
    querySelectorAll: () => [],
    closest: () => null
  };
  return el;
}

function findButtonsByAction(node, action, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.dataset && node.dataset.action === action) out.push(node);
  if (Array.isArray(node.children)) {
    for (const c of node.children) findButtonsByAction(c, action, out);
  }
  return out;
}

function bootRealPwaApp({ fetchImpl }) {
  const ids = [
    'connDot', 'modeBadge', 'refreshBtn', 'feedbackBanner', 'swUpdateBanner', 'swUpdateBtn',
    'authCard', 'mainArea', 'bottomNav', 'e2eeStatusPill', 'e2eeUnlockInput', 'e2eeUnlockBtn',
    'e2eeLockBtn', 'loginForm', 'cfgUrl', 'cfgKey', 'loginEmail', 'loginPassword', 'e2eePass',
    'demoModeBtn', 'stBranch', 'stHead', 'stCi', 'stEnv', 'stNext', 'stBlockers', 'approvalsList',
    'timelineFilters', 'timelineList', 'desktopSelectorWrap', 'targetDeviceSelect', 'cmdInput',
    'voiceConfirmWrap', 'voiceConfirmChk', 'voiceDictateBtn', 'cmdSendBtn', 'voiceHint',
    'notifMinPriority', 'quietStart', 'quietEnd', 'saveNotifBtn', 'signOutBtn'
  ];
  const byId = new Map();
  for (const id of ids) byId.set(id, createFakeElement('div', id, byId));
  const storageMap = new Map();
  const sessionMap = new Map();

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => createFakeElement(tag, '', byId),
    querySelectorAll: () => []
  };

  const sandbox = {
    window: {
      MusePwaCore: pwaCore,
      MUSE_PWA_ENV: {
        environment: 'staging',
        allowedProjectRefs: ['gzihhrnebuzvsbicqnyf'],
        configError: ''
      }
    },
    document,
    location: { hostname: 'muse-assistente.pages.dev', origin: 'https://muse-assistente.pages.dev' },
    navigator: {},
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    },
    sessionStorage: {
      getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
      setItem: (k, v) => sessionMap.set(k, String(v)),
      removeItem: (k) => sessionMap.delete(k)
    },
    fetch: fetchImpl,
    console,
    Date,
    setTimeout,
    clearTimeout,
    URL,
    JSON,
    Map,
    Set,
    Promise
  };

  const appSource = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  vm.runInNewContext(appSource, sandbox, { filename: 'pwa/app.js' });
  return { byId, sessionMap };
}

async function loginStaging(byId, secret) {
  byId.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
  byId.get('cfgKey').value = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
  byId.get('loginEmail').value = 'staging@example.invalid';
  byId.get('loginPassword').value = 'senha-teste';
  byId.get('e2eePass').value = secret;
  await byId.get('loginForm').trigger('submit');
}

test('T7.3 (app.js real): fallback válido SOMENTE para 42703/PGRST204 da coluna trusted lista desktops e desbloqueia E2EE', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const desk1 = '11111111-1111-4111-8111-111111111111';
  const desk2 = '22222222-2222-4222-8222-222222222222';

  for (const errCase of [
    { label: '42703 trusted', status: 400, body: { code: '42703', message: 'column devices.trusted does not exist' } },
    { label: 'PGRST204 trusted', status: 400, body: { code: 'PGRST204', message: "Could not find the 'trusted' column of 'devices' in the schema cache" } }
  ]) {
    let usePrimaryNow = false;
    const deviceUrls = [];
    const { byId } = bootRealPwaApp({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/auth/v1/token?grant_type=password')) {
          return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
        }
        if (u.includes('/rest/v1/devices?')) {
          deviceUrls.push(u);
          if (u.includes(',trusted')) {
            if (usePrimaryNow) {
              return {
                ok: true,
                status: 200,
                async json() {
                  return [{ id: desk1, name: 'PC Staging 1', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
                }
              };
            }
            return { ok: false, status: errCase.status, async json() { return errCase.body; } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return [
                { id: desk1, name: 'PC Staging 1', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc },
                { id: desk2, name: 'PC Staging 2', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc }
              ];
            }
          };
        }
        return { ok: true, status: 200, async json() { return []; } };
      }
    });

    await loginStaging(byId, secret);
    assert.equal(deviceUrls.length, 2, `${errCase.label}: deve tentar com trusted e fazer fallback sem trusted`);
    assert.ok(deviceUrls[0].includes(',trusted'));
    assert.equal(deviceUrls[1].includes(',trusted'), false);
    assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), false, `${errCase.label}: desktops listados após fallback`);
    assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i, `${errCase.label}: E2EE verificado`);
    assert.ok(byId.get('desktopCompatBanner'), `${errCase.label}: banner de modo compatibilidade deve aparecer`);
    assert.match(byId.get('desktopCompatBanner').textContent, /modo compatibilidade|trusted/i);

    usePrimaryNow = true;
    await byId.get('refreshBtn').trigger('click');
    assert.equal(byId.get('desktopCompatBanner'), undefined, `${errCase.label}: banner de compatibilidade deve sumir quando query primária volta a funcionar`);
  }
});

test('T7.3 (app.js real): negativos (400 alheio, 404 isolado, 403/500 com not found, PGRST205, 42703 outra coluna) NÃO fazem fallback, propagam banner e não selecionam desktop', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const cmdId = '33333333-3333-4333-8333-333333333333';
  const params = { toEmail: 'ana@example.invalid', subject: 'Teste', body: 'ok' };
  const paramsHash = await pwaCore.computeCommandParamsHash('gmail.send_mail', params);
  const summaryEnc = await pwaCore.encryptE2eeV2('Enviar e-mail para ana@example.invalid assunto Teste corpo ok', secret);
  const paramsEnc = await pwaCore.encryptE2eeV2(JSON.stringify(params), secret);

  const negativeCases = [
    { label: '400 alheio', status: 400, body: { code: '22P02', message: 'invalid input syntax for type uuid' } },
    { label: '404 isolado', status: 404, body: { message: 'Not found' } },
    { label: '403 com not found', status: 403, body: { code: '42501', message: 'resource not found or denied' } },
    { label: '500 com not found', status: 500, body: { code: 'XX000', message: 'upstream not found' } },
    { label: 'PGRST205 tabela', status: 404, body: { code: 'PGRST205', message: "Could not find the table 'public.devices' in the schema cache" } },
    { label: '42703 outra coluna', status: 400, body: { code: '42703', message: 'column devices.outra_coluna does not exist' } },
    { label: 'PGRST204 outra coluna', status: 400, body: { code: 'PGRST204', message: "Could not find the 'outra_coluna' column of 'devices' in the schema cache" } }
  ];

  for (const neg of negativeCases) {
    let failNow = false;
    let fallbackAttempted = false;
    let submitCalled = false;

    const { byId } = bootRealPwaApp({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/auth/v1/token?grant_type=password')) {
          return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
        }
        if (u.includes('/rest/v1/approvals?')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{
                id: '44444444-4444-4444-8444-444444444444',
                command_id: cmdId,
                tool: 'gmail.send_mail',
                risk_level: 'medium',
                params_hash: paramsHash,
                summary_enc: summaryEnc
              }];
            }
          };
        }
        if (u.includes('/rest/v1/commands?')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ id: cmdId, tool: 'gmail.send_mail', params_hash: paramsHash, params_enc: paramsEnc }];
            }
          };
        }
        if (u.includes('/rest/v1/rpc/hub_submit_command')) {
          submitCalled = true;
          return { ok: true, status: 200, async json() { return { ok: true }; } };
        }
        if (u.includes('/rest/v1/devices?')) {
          if (failNow) {
            if (!u.includes(',trusted')) fallbackAttempted = true;
            return { ok: false, status: neg.status, async json() { return neg.body; } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC Confiável', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
            }
          };
        }
        return { ok: true, status: 200, async json() { return []; } };
      }
    });

    await loginStaging(byId, secret);
    assert.equal(findButtonsByAction(byId.get('approvalsList'), 'approve')[0].disabled, false, `${neg.label}: sanity antes do erro`);

    failNow = true;
    await byId.get('refreshBtn').trigger('click');

    assert.equal(fallbackAttempted, false, `${neg.label}: NÃO pode acionar fallback sem trusted`);
    assert.match(byId.get('feedbackBanner').textContent, /Erro ao atualizar dados:/i, `${neg.label}: deve exibir banner de erro`);
    assert.equal(findButtonsByAction(byId.get('approvalsList'), 'approve')[0].disabled, true, `${neg.label}: cards devem ficar travados`);

    byId.get('cmdInput').value = 'Tentar enviar após falha de devices';
    await byId.get('cmdSendBtn').trigger('click');
    assert.equal(submitCalled, false, `${neg.label}: nenhum desktop pode permanecer selecionado após erro`);
  }
});

test('T7.3 (app.js real): sem fallback comprovado, device com trusted=false ou trusted ausente NÃO é considerado confiável', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  let submitCalled = false;

  const { byId } = bootRealPwaApp({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/rest/v1/rpc/hub_submit_command')) {
        submitCalled = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        // Query primária COM trusted retorna 200 (sem fallback!) contendo trusted=false e trusted omitido
        return {
          ok: true,
          status: 200,
          async json() {
            return [
              { id: '11111111-1111-4111-8111-111111111111', name: 'PC Nao Confiavel', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: false },
              { id: '22222222-2222-4222-8222-222222222222', name: 'PC Sem Campo', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc }
            ];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, secret);
  byId.get('cmdInput').value = 'Tentar enviar para device sem trusted=true';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalled, false, 'sem fallback comprovado, trusted=false ou ausente deve bloquear envio');
  assert.match(byId.get('feedbackBanner').textContent, /Nenhum desktop online/i);
});

test('T7.4 (app.js real): fallback retornando não-array ou erro HTTP propaga erro visível, trava cards e não seleciona desktop', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const cmdId = '55555555-5555-4555-8555-555555555555';
  const params = { toEmail: 'ana@example.invalid', subject: 'Teste', body: 'ok' };
  const paramsHash = await pwaCore.computeCommandParamsHash('gmail.send_mail', params);
  const summaryEnc = await pwaCore.encryptE2eeV2('Enviar e-mail para ana@example.invalid assunto Teste corpo ok', secret);
  const paramsEnc = await pwaCore.encryptE2eeV2(JSON.stringify(params), secret);

  const badFallbacks = [
    { label: 'fallback objeto não-array', res: { ok: true, status: 200, async json() { return { unexpected: true }; } } },
    { label: 'fallback null', res: { ok: true, status: 200, async json() { return null; } } },
    { label: 'fallback HTTP 500', res: { ok: false, status: 500, async json() { return { message: 'db down on fallback' }; } } }
  ];

  for (const c of badFallbacks) {
    let triggerBadFallback = false;
    let submitCalled = false;
    const { byId } = bootRealPwaApp({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/auth/v1/token?grant_type=password')) {
          return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
        }
        if (u.includes('/rest/v1/approvals?')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ id: '66666666-6666-4666-8666-666666666666', command_id: cmdId, tool: 'gmail.send_mail', risk_level: 'medium', params_hash: paramsHash, summary_enc: summaryEnc }];
            }
          };
        }
        if (u.includes('/rest/v1/commands?')) {
          return { ok: true, status: 200, async json() { return [{ id: cmdId, tool: 'gmail.send_mail', params_hash: paramsHash, params_enc: paramsEnc }]; } };
        }
        if (u.includes('/rest/v1/rpc/hub_submit_command')) {
          submitCalled = true;
          return { ok: true, status: 200, async json() { return { ok: true }; } };
        }
        if (u.includes('/rest/v1/devices?')) {
          if (!triggerBadFallback) {
            return {
              ok: true,
              status: 200,
              async json() {
                return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC Confiável', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
              }
            };
          }
          if (u.includes(',trusted')) {
            return { ok: false, status: 400, async json() { return { code: '42703', message: 'column devices.trusted does not exist' }; } };
          }
          return c.res;
        }
        return { ok: true, status: 200, async json() { return []; } };
      }
    });

    await loginStaging(byId, secret);
    assert.equal(findButtonsByAction(byId.get('approvalsList'), 'approve')[0].disabled, false);

    triggerBadFallback = true;
    await byId.get('refreshBtn').trigger('click');

    assert.match(byId.get('feedbackBanner').textContent, /Erro ao atualizar dados:/i, `${c.label}: deve propagar erro visível`);
    assert.equal(findButtonsByAction(byId.get('approvalsList'), 'approve')[0].disabled, true, `${c.label}: cards travados`);
    assert.equal(byId.get('desktopCompatBanner'), undefined, `${c.label}: sem banner de compatibilidade após falha`);
    assert.equal(byId.get('targetDeviceSelect').value, '', `${c.label}: select.value limpo`);

    byId.get('cmdInput').value = 'Tentar enviar após fallback inválido';
    await byId.get('cmdSendBtn').trigger('click');
    assert.equal(submitCalled, false, `${c.label}: nenhum desktop selecionado`);
  }
});

test('T7.4 (app.js real): catch de refreshAll limpa desktopCompatBanner, desktopTrustBanner, targetDeviceSelect.value e allDevices', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  let phase = 'untrusted_and_trusted';

  const { byId } = bootRealPwaApp({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        if (phase === 'untrusted_and_trusted') {
          return {
            ok: true,
            status: 200,
            async json() {
              return [
                { id: '11111111-1111-4111-8111-111111111111', name: 'PC Confiável', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true },
                { id: '22222222-2222-4222-8222-222222222222', name: 'PC Suspeito', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: false }
              ];
            }
          };
        }
        return { ok: false, status: 500, async json() { return { message: 'devices unreachable' }; } };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, secret);
  assert.ok(byId.get('desktopTrustBanner'), 'sanity: desktopTrustBanner presente antes do erro');
  assert.equal(byId.get('targetDeviceSelect').value, '11111111-1111-4111-8111-111111111111');

  phase = 'error';
  await byId.get('refreshBtn').trigger('click');

  assert.equal(byId.get('desktopTrustBanner'), undefined, 'catch deve limpar desktopTrustBanner');
  assert.equal(byId.get('desktopCompatBanner'), undefined, 'catch deve limpar desktopCompatBanner');
  assert.equal(byId.get('targetDeviceSelect').value, '', 'catch deve limpar targetDeviceSelect.value');
  assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), true);

  // Prova de que allDevices também foi limpo: ao trancar E2EE e tentar destrancar,
  // não existe mais amostra residual vinda de allDevices.
  await byId.get('e2eeLockBtn').trigger('click');
  byId.get('e2eeUnlockInput').value = secret;
  await byId.get('e2eeUnlockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'allDevices limpo impede validação E2EE com seed stale');
});

test('T7.4 (app.js real): sign-out chama /auth/v1/logout?scope=local e limpa banners, seletor, allDevices, sessionStorage e E2EE', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const logoutCalls = [];

  const { byId, sessionMap } = bootRealPwaApp({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        logoutCalls.push({ url: u, method: init.method, auth: init.headers && init.headers.Authorization });
        return { ok: true, status: 204, async json() { return null; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        if (u.includes(',trusted')) {
          return { ok: false, status: 400, async json() { return { code: '42703', message: 'column devices.trusted does not exist' }; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC Compat', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, secret);
  assert.ok(byId.get('desktopCompatBanner'), 'sanity: banner compatibilidade ativo antes do logout');
  assert.equal(byId.get('targetDeviceSelect').value, '11111111-1111-4111-8111-111111111111');
  assert.ok(sessionMap.size > 0, 'sanity: sessão salva antes do logout');

  await byId.get('signOutBtn').trigger('click');

  assert.equal(logoutCalls.length, 1, 'logout deve chamar endpoint remoto');
  assert.ok(logoutCalls[0].url.includes('/auth/v1/logout?scope=local'), 'logout deve usar scope=local');
  assert.equal(logoutCalls[0].method, 'POST');
  assert.equal(logoutCalls[0].auth, 'Bearer jwt-1');
  assert.equal(byId.get('desktopCompatBanner'), undefined, 'logout deve remover desktopCompatBanner');
  assert.equal(byId.get('desktopTrustBanner'), undefined, 'logout deve remover desktopTrustBanner');
  assert.equal(byId.get('targetDeviceSelect').value, '', 'logout deve limpar targetDeviceSelect.value');
  assert.equal(sessionMap.size, 0, 'logout deve limpar sessionStorage');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'logout deve limpar estado E2EE');
  assert.match(byId.get('feedbackBanner').textContent, /scope=local/i);
});

test('T7.3 (invariante anti-regressão): pwa/app.js usa classifyMissingTrustedColumn estrito e não silencia fetchDevices', () => {
  const src = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  assert.doesNotMatch(src, /fetchDevices\(\)\.catch\s*\(/);
  assert.match(src, /function classifyMissingTrustedColumn/);
  assert.match(src, /err\.status\s*=\s*res\.status/);
  assert.match(src, /err\.code\s*=\s*data\.code/);
  assert.match(src, /devicesTrustedCompatFallback/);
  assert.match(src, /desktopCompatBanner/);
});
