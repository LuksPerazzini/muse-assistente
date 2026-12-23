'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pwaCore = require('../lib/pwa-central.js');

const ROOT = path.join(__dirname, '..');

function createFakeElement(tag, id = '') {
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
  const byId = new Map(ids.map((id) => [id, createFakeElement('div', id)]));
  const storageMap = new Map();
  const sessionMap = new Map();

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => createFakeElement(tag),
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

test('T7.1 (app.js real): fallback trusted funciona por code/status (400/42703/PGRST204) mesmo com mensagem opaca e lista desktops', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const desk1 = '11111111-1111-4111-8111-111111111111';
  const desk2 = '22222222-2222-4222-8222-222222222222';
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
          // Mensagem opaca (sem palavras-chave de regex) -> prova que supaFetch anexou code/status!
          return { ok: false, status: 400, async json() { return { code: '42703', message: 'erro de consulta opaco' }; } };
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

  byId.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
  byId.get('cfgKey').value = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
  byId.get('loginEmail').value = 'staging@example.invalid';
  byId.get('loginPassword').value = 'senha-teste';
  byId.get('e2eePass').value = secret;
  await byId.get('loginForm').trigger('submit');

  assert.equal(deviceUrls.length, 2, 'deve tentar com trusted e fazer fallback sem trusted');
  assert.ok(deviceUrls[0].includes(',trusted'));
  assert.equal(deviceUrls[1].includes(',trusted'), false);
  assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), false, 'desktops listados após fallback sem trusted');
  assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i, 'seed E2EE carregado após fallback sem trusted');
});

test('T7.1 (app.js real): erro forçado (500) em devices NÃO vira lista vazia silenciosa — exibe erro visível e bloqueia aprovações', async () => {
  const secret = 'L!berdade-staging-7429';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const cmdId = '33333333-3333-4333-8333-333333333333';
  const params = { toEmail: 'ana@example.invalid', subject: 'Teste', body: 'ok' };
  const paramsHash = await pwaCore.sha256Hex(pwaCore.stableStringify(params));
  const summaryEnc = await pwaCore.encryptE2eeV2('Enviar e-mail para ana@example.invalid assunto Teste', secret);
  const paramsEnc = await pwaCore.encryptE2eeV2(JSON.stringify(params), secret);

  let forceDevices500 = false;
  const logoutCalls = [];

  const { byId } = bootRealPwaApp({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        logoutCalls.push(u);
        return { ok: true, status: 204, async json() { return {}; } };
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
      if (u.includes('/rest/v1/devices?')) {
        if (forceDevices500) {
          return { ok: false, status: 500, async json() { return { code: 'XX000', message: 'falha forcada em devices' }; } };
        }
        if (u.includes(',trusted')) {
          return { ok: false, status: 400, async json() { return { code: 'PGRST204', message: 'no trusted' }; } };
        }
        return {
          ok: true,
          status: 200,
          async json() { return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc }]; }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  byId.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
  byId.get('cfgKey').value = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
  byId.get('loginEmail').value = 'staging@example.invalid';
  byId.get('loginPassword').value = 'senha-teste';
  byId.get('e2eePass').value = secret;
  await byId.get('loginForm').trigger('submit');

  // Antes do erro: botão Aprovar habilitado
  assert.equal(findButtonsByAction(byId.get('approvalsList'), 'approve')[0].disabled, false);

  // Força HTTP 500 em devices e clica Atualizar -> erro DEVE aparecer visível e desabilitar Aprovar
  forceDevices500 = true;
  await byId.get('refreshBtn').trigger('click');
  assert.match(byId.get('feedbackBanner').textContent, /Erro ao atualizar dados:.*falha forcada em devices/i);
  assert.equal(findButtonsByAction(byId.get('approvalsList'), 'approve')[0].disabled, true, 'erro em devices deve bloquear cards previamente habilitados');

  // Logout usa scope=local (nunca derruba outra sessão)
  await byId.get('signOutBtn').trigger('click');
  assert.equal(logoutCalls.length, 1);
  assert.ok(logoutCalls[0].includes('/auth/v1/logout?scope=local'));
});

test('T7.1 (invariante anti-regressão): pwa/app.js não engole erro de fetchDevices com .catch(() => []) e anexa code/status', () => {
  const src = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  assert.doesNotMatch(src, /fetchDevices\(\)\.catch\s*\(/, 'refreshAll não pode silenciar erro de fetchDevices()');
  assert.match(src, /err\.status\s*=\s*res\.status/);
  assert.match(src, /err\.code\s*=\s*data\.code/);
});
