'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pwaCore = require('../lib/pwa-central.js');

const ROOT = path.join(__dirname, '..');

function collectText(node) {
  if (!node || typeof node !== 'object') return '';
  let out = String(node.textContent || '');
  if (Array.isArray(node.children)) {
    for (const c of node.children) out += ' ' + collectText(c);
  }
  return out;
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const c of node.children) findAll(c, pred, out);
  }
  return out;
}

function createFakeElement(tag, id = '', byId = null) {
  const listeners = new Map();
  const classes = new Set();
  let _textContent = '';
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id,
    type: '',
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
    triggerFireAndForget(ev, eventObj = {}) {
      const fns = listeners.get(ev) || [];
      return Promise.all(fns.map((fn) => Promise.resolve(fn({ preventDefault() {}, target: el, ...eventObj }))));
    },
    querySelectorAll: (sel) => {
      if (sel === 'input, textarea') {
        return findAll(el, (n) => n !== el && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA'));
      }
      return [];
    },
    closest: () => null
  };
  return el;
}

function bootRealPwaApp({ fetchImpl, initialSession = null, coreOverride = null, SpeechRecognition = null }) {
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
  if (initialSession) {
    sessionMap.set('muse_pwa_session_v2', JSON.stringify(initialSession));
  }

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => createFakeElement(tag, '', byId),
    querySelectorAll: () => []
  };

  const sandbox = {
    window: {
      MusePwaCore: coreOverride || pwaCore,
      SpeechRecognition,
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

async function loginStaging(byId, email, secret) {
  byId.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
  byId.get('cfgKey').value = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
  byId.get('loginEmail').value = email;
  byId.get('loginPassword').value = 'senha-teste';
  byId.get('e2eePass').value = secret;
  await byId.get('loginForm').trigger('submit');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('T8.1 (app.js real): sign-out e relogin com refresh falho limpam inputs sensíveis e DOM/estado da conta anterior', async () => {
  const secretA = 'Chave-Conta-A-8101';
  const seedA = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secretA);
  const nowIso = new Date().toISOString();
  const cmdIdA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const paramsA = { toEmail: 'conta-a@example.invalid', subject: 'Assunto Secreto A', body: 'ok' };
  const hashA = await pwaCore.computeCommandParamsHash('gmail.send_mail', paramsA);
  const sumEncA = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: conta-a@example.invalid | Assunto: Assunto Secreto A | Corpo: ok', secretA);
  const paramsEncA = await pwaCore.encryptE2eeV2(JSON.stringify(paramsA), secretA);
  const evTitleEncA = await pwaCore.encryptE2eeV2('Evento Privado Conta A', secretA);

  let activeAccount = 'A';
  let failRefreshB = false;

  const { byId } = bootRealPwaApp({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: `jwt-${activeAccount}`, refresh_token: `rt-${activeAccount}` }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        return { ok: true, status: 204, async json() { return null; } };
      }
      if (activeAccount === 'B' && failRefreshB) {
        return { ok: false, status: 500, async json() { return { message: 'hub indisponivel no primeiro refresh B' }; } };
      }
      if (u.includes('/rest/v1/approvals?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', command_id: cmdIdA, tool: 'gmail.send_mail', risk_level: 'medium', params_hash: hashA, summary_enc: sumEncA }];
          }
        };
      }
      if (u.includes('/rest/v1/commands?')) {
        return { ok: true, status: 200, async json() { return [{ id: cmdIdA, tool: 'gmail.send_mail', params_hash: hashA, params_enc: paramsEncA }]; } };
      }
      if (u.includes('/rest/v1/hub_events?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: 'ev-a-1', source: 'hub', priority: 'important', sensitivity: 'personal', title_enc: evTitleEncA, safe_summary_enc: evTitleEncA, received_at: nowIso }];
          }
        };
      }
      if (u.includes('/rest/v1/project_status_snapshots?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ branch: 'branch-privada-conta-A', head: 'aaaa111', ci_status: 'verde', staging_status: 'OK', prod_status: 'OK', blockers: ['Bloqueio A'], next_step: 'Passo A', updated_at: nowIso }];
          }
        };
      }
      if (u.includes('/rest/v1/devices?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'Desktop Conta A', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedA, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'conta-a@example.invalid', secretA);
  assert.match(byId.get('stBranch').textContent, /branch-privada-conta-A/);
  assert.match(collectText(byId.get('approvalsList')), /Assunto Secreto A/);
  assert.match(collectText(byId.get('timelineList')), /Evento Privado Conta A/);

  // Simula inputs sensíveis preenchidos na sessão da Conta A
  byId.get('e2eeUnlockInput').value = 'rascunho-chave-sensivel';
  byId.get('cmdInput').value = 'comando confidencial conta A';
  const noteInputs = findAll(byId.get('approvalsList'), (n) => n.tagName === 'INPUT' && n.type === 'text');
  assert.equal(noteInputs.length, 1);
  noteInputs[0].value = 'nota confidencial conta A';

  // Sign-out deve limpar inputs sensíveis e todo o DOM/estado
  await byId.get('signOutBtn').trigger('click');
  assert.equal(byId.get('e2eeUnlockInput').value, '', 'e2eeUnlockInput limpo no sign-out');
  assert.equal(byId.get('cmdInput').value, '', 'cmdInput limpo no sign-out');
  assert.equal(noteInputs[0].value, '', 'nota de aprovação limpa no sign-out');
  assert.equal(byId.get('targetDeviceSelect').value, '');
  assert.doesNotMatch(byId.get('stBranch').textContent, /branch-privada-conta-A/);
  assert.doesNotMatch(collectText(byId.get('approvalsList')), /Assunto Secreto A/);
  assert.doesNotMatch(collectText(byId.get('timelineList')), /Evento Privado Conta A/);

  // Relogin como Conta B com primeiro refresh FALHANDO: nada da Conta A pode reaparecer
  activeAccount = 'B';
  failRefreshB = true;
  await loginStaging(byId, 'conta-b@example.invalid', secretA);
  assert.match(byId.get('feedbackBanner').textContent, /Erro ao atualizar dados:/i);
  assert.doesNotMatch(byId.get('stBranch').textContent, /branch-privada-conta-A/);
  assert.doesNotMatch(collectText(byId.get('approvalsList')), /Assunto Secreto A/);
  assert.doesNotMatch(collectText(byId.get('timelineList')), /Evento Privado Conta A/);
  assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), true);
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i);
});

test('T8.1 (app.js real): race de refresh em voo resolvendo depois do sign-out não repovoa devices, banner, seletor nem approvals', async () => {
  const secret = 'Chave-Race-SignOut-8102';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  let holdSecondRefresh = false;
  const gate = deferred();

  const { byId } = bootRealPwaApp({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        return { ok: true, status: 204, async json() { return null; } };
      }
      if (holdSecondRefresh && u.includes('/rest/v1/devices?')) {
        await gate.promise;
        if (u.includes(',trusted')) {
          return { ok: false, status: 400, async json() { return { code: '42703', message: 'column devices.trusted does not exist' }; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'Desktop Zumbi', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc }];
          }
        };
      }
      if (holdSecondRefresh && u.includes('/rest/v1/approvals?')) {
        await gate.promise;
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', command_id: 'cmd-z', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: 'a'.repeat(64), summary_enc: seedEnc }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);
  holdSecondRefresh = true;

  // Dispara refresh em voo e faz sign-out antes dele resolver
  const inFlightRefresh = byId.get('refreshBtn').triggerFireAndForget('click');
  await byId.get('signOutBtn').trigger('click');

  // Agora libera o refresh antigo
  gate.resolve();
  await inFlightRefresh;

  assert.equal(byId.get('modeBadge').textContent, 'Offline');
  assert.equal(byId.get('desktopCompatBanner'), undefined, 'refresh pós-signout não pode recriar desktopCompatBanner');
  assert.equal(byId.get('desktopTrustBanner'), undefined, 'refresh pós-signout não pode recriar desktopTrustBanner');
  assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), true, 'seletor deve continuar oculto');
  assert.equal(byId.get('targetDeviceSelect').value, '', 'select.value deve continuar vazio');
  assert.match(collectText(byId.get('approvalsList')), /Nenhuma aprovação pendente/i, 'approvals não podem ser repovoadas pós-signout');
});

test('T8.1 (app.js real): race de refresh antigo falhando depois de um sucesso novo não apaga estado bom nem trava aprovações', async () => {
  const secret = 'Chave-Race-Order-8103';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const cmdId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const params = { toEmail: 'ok@example.invalid', subject: 'Aprovacao Boa', body: 'ok' };
  const hash = await pwaCore.computeCommandParamsHash('gmail.send_mail', params);
  const sumEnc = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: ok@example.invalid | Assunto: Aprovacao Boa | Corpo: ok', secret);
  const paramsEnc = await pwaCore.encryptE2eeV2(JSON.stringify(params), secret);

  let devicesCallCount = 0;
  const slowFailGate = deferred();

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
            return [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', command_id: cmdId, tool: 'gmail.send_mail', risk_level: 'medium', params_hash: hash, summary_enc: sumEnc }];
          }
        };
      }
      if (u.includes('/rest/v1/commands?')) {
        return { ok: true, status: 200, async json() { return [{ id: cmdId, tool: 'gmail.send_mail', params_hash: hash, params_enc: paramsEnc }]; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        devicesCallCount += 1;
        if (devicesCallCount === 2) {
          // Refresh #1 (antigo): atrasa e falha com 500
          await slowFailGate.promise;
          return { ok: false, status: 500, async json() { return { message: 'erro tardio do refresh antigo' }; } };
        }
        // Login (call 1) e Refresh #2 (call 3): sucesso com desktop confiável
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '22222222-2222-4222-8222-222222222222', name: 'Desktop Novo Bom', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);

  // Dispara Refresh #1 (lento, vai falhar) e logo em seguida Refresh #2 (rápido, sucede)
  const oldSlowRefresh = byId.get('refreshBtn').triggerFireAndForget('click');
  await byId.get('refreshBtn').trigger('click');

  // Estado bom do Refresh #2 está ativo
  assert.equal(byId.get('targetDeviceSelect').value, '22222222-2222-4222-8222-222222222222');
  const approveBefore = findAll(byId.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'approve');
  assert.equal(approveBefore.length, 1);
  assert.equal(approveBefore[0].disabled, false);

  // Agora o Refresh #1 antigo falha tardiamente
  slowFailGate.resolve();
  await oldSlowRefresh;

  // Estado bom NÃO pode ser apagado nem travado pelo erro do refresh antigo
  assert.equal(byId.get('targetDeviceSelect').value, '22222222-2222-4222-8222-222222222222');
  assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), false);
  const approveAfter = findAll(byId.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'approve');
  assert.equal(approveAfter.length, 1);
  assert.equal(approveAfter[0].disabled, false, 'erro de refresh antigo não pode travar aprovações válidas');
  assert.doesNotMatch(byId.get('feedbackBanner').textContent, /erro tardio do refresh antigo/i);
});

test('T8.1 (app.js real): catch de refresh não deixa samples stale de approvals/events verificáveis para unlock E2EE', async () => {
  const secret = 'Chave-Stale-Samples-8104';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const cmdId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const params = { toEmail: 'ok@example.invalid', subject: 'Teste Stale', body: 'ok' };
  const hash = await pwaCore.computeCommandParamsHash('gmail.send_mail', params);
  const sumEnc = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: ok@example.invalid | Assunto: Teste Stale | Corpo: ok', secret);
  const paramsEnc = await pwaCore.encryptE2eeV2(JSON.stringify(params), secret);
  const evEnc = await pwaCore.encryptE2eeV2('Evento Cifrado Stale', secret);

  let failNow = false;

  const { byId } = bootRealPwaApp({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (failNow) {
        return { ok: false, status: 500, async json() { return { message: 'hub down' }; } };
      }
      if (u.includes('/rest/v1/approvals?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '99999999-9999-4999-8999-999999999999', command_id: cmdId, tool: 'gmail.send_mail', risk_level: 'medium', params_hash: hash, summary_enc: sumEnc }];
          }
        };
      }
      if (u.includes('/rest/v1/commands?')) {
        return { ok: true, status: 200, async json() { return [{ id: cmdId, tool: 'gmail.send_mail', params_hash: hash, params_enc: paramsEnc }]; } };
      }
      if (u.includes('/rest/v1/hub_events?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: 'ev-1', source: 'hub', priority: 'important', sensitivity: 'personal', title_enc: evEnc, safe_summary_enc: evEnc, received_at: nowIso }];
          }
        };
      }
      if (u.includes('/rest/v1/devices?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);
  assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i);

  // Refresh falha -> cards travados, eventos limpos, amostras stale NÃO podem desbloquear E2EE
  failNow = true;
  await byId.get('refreshBtn').trigger('click');
  const approveBtns = findAll(byId.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'approve');
  assert.equal(approveBtns[0].disabled, true);

  await byId.get('e2eeLockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i);

  byId.get('e2eeUnlockInput').value = secret;
  await byId.get('e2eeUnlockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'amostras stale de approvals/events não podem liberar E2EE após falha de refresh');
});

test('T8.1.1 (app.js real): refreshSessionToken antigo resolvendo após sign-out não repovoa tokens nem persiste sessão', async () => {
  const secret = 'Chave-TokenRefresh-8111';
  const refreshGate = deferred();
  let trigger401 = false;
  const authHeadersSeen = [];

  const { byId, sessionMap } = bootRealPwaApp({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (init.headers && init.headers.Authorization) authHeadersSeen.push(init.headers.Authorization);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
        await refreshGate.promise;
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-zumbi', refresh_token: 'rt-zumbi' }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        return { ok: true, status: 204, async json() { return null; } };
      }
      if (trigger401 && u.includes('/rest/v1/approvals?')) {
        return { ok: false, status: 401, async json() { return { message: 'jwt expired' }; } };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);
  assert.equal(sessionMap.size, 1);

  trigger401 = true;
  const inFlight = byId.get('refreshBtn').triggerFireAndForget('click');
  // Aguarda entrar em refreshSessionToken
  await new Promise((r) => setTimeout(r, 15));

  // Sign-out antes do refresh_token resolver
  await byId.get('signOutBtn').trigger('click');
  assert.equal(sessionMap.size, 0);
  assert.equal(byId.get('loginEmail').value, '', 'sign-out deve limpar loginEmail');

  // Agora o refresh_token antigo resolve com tokens novos
  refreshGate.resolve();
  await inFlight;

  assert.equal(sessionMap.size, 0, 'refreshSessionToken pós-signout NÃO pode persistir sessão');
  assert.equal(byId.get('modeBadge').textContent, 'Offline');
  assert.equal(authHeadersSeen.includes('Bearer jwt-zumbi'), false, 'não pode fazer retry com token zumbi');
});

test('T8.1.1 (app.js real): 401 de requisição antiga após relogin não rotaciona token nem derruba a conta nova', async () => {
  const secretB = 'Chave-ContaB-8112';
  const seedB = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secretB);
  const nowIso = new Date().toISOString();
  const oldReqGate = deferred();
  let holdOldReq = false;
  let activeAccount = 'A';
  let refreshTokenCalls = 0;

  const { byId, sessionMap } = bootRealPwaApp({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: `jwt-${activeAccount}`, refresh_token: `rt-${activeAccount}` }; } };
      }
      if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
        refreshTokenCalls += 1;
        return { ok: false, status: 401, async json() { return { message: 'invalid refresh' }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        return { ok: true, status: 204, async json() { return null; } };
      }
      if (holdOldReq && init.headers && init.headers.Authorization === 'Bearer jwt-A' && u.includes('/rest/v1/approvals?')) {
        await oldReqGate.promise;
        return { ok: false, status: 401, async json() { return { message: 'jwt-A expired' }; } };
      }
      if (u.includes('/rest/v1/devices?') && init.headers && init.headers.Authorization === 'Bearer jwt-B') {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '22222222-2222-4222-8222-222222222222', name: 'Desktop B', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedB, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'conta-a@example.invalid', 'chave-a');
  holdOldReq = true;
  const oldRefresh = byId.get('refreshBtn').triggerFireAndForget('click');
  await new Promise((r) => setTimeout(r, 15));

  // Troca de conta: sign-out e login na Conta B
  await byId.get('signOutBtn').trigger('click');
  activeAccount = 'B';
  await loginStaging(byId, 'conta-b@example.invalid', secretB);
  assert.equal(byId.get('modeBadge').textContent, 'Hub Online');
  assert.equal(byId.get('targetDeviceSelect').value, '22222222-2222-4222-8222-222222222222');

  // Agora a requisição antiga da Conta A devolve 401
  oldReqGate.resolve();
  await oldRefresh;

  assert.equal(refreshTokenCalls, 0, '401 da conta antiga NÃO pode chamar refreshSessionToken');
  assert.equal(byId.get('modeBadge').textContent, 'Hub Online', '401 da conta antiga NÃO pode derrubar a conta nova');
  assert.equal(byId.get('targetDeviceSelect').value, '22222222-2222-4222-8222-222222222222');
  const savedSess = JSON.parse(sessionMap.get('muse_pwa_session_v2') || '{}');
  assert.equal(savedSess.refreshToken, 'rt-B', 'sessão da conta B deve permanecer intacta');
});

test('T8.1.1 (app.js real): restore de sessão concorrente com login manual — vence o login manual (restore ok ou falho)', async () => {
  const nowIso = new Date().toISOString();
  const secretManual = 'Chave-Manual-8113';
  const seedManual = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secretManual);

  for (const restoreSucceeds of [true, false]) {
    const restoreGate = deferred();
    const { byId, sessionMap } = bootRealPwaApp({
      initialSession: {
        url: 'https://gzihhrnebuzvsbicqnyf.supabase.co',
        key: 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi',
        refreshToken: 'rt-restore-old',
        subscriptionId: 'sub-old'
      },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
          await restoreGate.promise;
          if (restoreSucceeds) {
            return { ok: true, status: 200, async json() { return { access_token: 'jwt-restore', refresh_token: 'rt-restore-new' }; } };
          }
          return { ok: false, status: 401, async json() { return { message: 'expired' }; } };
        }
        if (u.includes('/auth/v1/token?grant_type=password')) {
          return { ok: true, status: 200, async json() { return { access_token: 'jwt-manual', refresh_token: 'rt-manual' }; } };
        }
        if (u.includes('/rest/v1/devices?') && init.headers && init.headers.Authorization === 'Bearer jwt-manual') {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ id: '33333333-3333-4333-8333-333333333333', name: 'Desktop Manual', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedManual, trusted: true }];
            }
          };
        }
        return { ok: true, status: 200, async json() { return []; } };
      }
    });

    // Enquanto o restore está pendente, o usuário faz login manual
    await loginStaging(byId, 'manual@example.invalid', secretManual);
    assert.equal(byId.get('targetDeviceSelect').value, '33333333-3333-4333-8333-333333333333');

    // Agora o restore antigo termina
    restoreGate.resolve();
    await new Promise((r) => setTimeout(r, 20));

    const savedSess = JSON.parse(sessionMap.get('muse_pwa_session_v2') || '{}');
    assert.equal(savedSess.refreshToken, 'rt-manual', `restore=${restoreSucceeds}: login manual deve vencer e manter rt-manual`);
    assert.equal(savedSess.subscriptionId, '', `restore=${restoreSucceeds}: subscriptionId antigo não pode vazar no login manual`);
    assert.equal(byId.get('targetDeviceSelect').value, '33333333-3333-4333-8333-333333333333');
  }
});

test('T8.1.1 (app.js real): unlock E2EE em voo não desfaz lock nem marca secret verificado após sign-out', async () => {
  const secret = 'Chave-UnlockRace-8114';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();

  for (const interruptAction of ['lock', 'signout']) {
    let verifyGate = null;
    const wrappedCore = {
      ...pwaCore,
      async verifyE2eeSecretAgainstSamples(sec, samples) {
        if (verifyGate) await verifyGate.promise;
        return pwaCore.verifyE2eeSecretAgainstSamples(sec, samples);
      }
    };

    const { byId } = bootRealPwaApp({
      coreOverride: wrappedCore,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/auth/v1/token?grant_type=password')) {
          return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
        }
        if (u.includes('/auth/v1/logout')) {
          return { ok: true, status: 204, async json() { return null; } };
        }
        if (u.includes('/rest/v1/devices?')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
            }
          };
        }
        return { ok: true, status: 200, async json() { return []; } };
      }
    });

    await loginStaging(byId, 'staging@example.invalid', '');
    assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i);

    verifyGate = deferred();
    byId.get('e2eeUnlockInput').value = secret;
    const inFlightUnlock = byId.get('e2eeUnlockBtn').triggerFireAndForget('click');
    await new Promise((r) => setTimeout(r, 10));

    if (interruptAction === 'lock') {
      await byId.get('e2eeLockBtn').trigger('click');
    } else {
      await byId.get('signOutBtn').trigger('click');
    }

    verifyGate.resolve();
    await inFlightUnlock;

    assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, `${interruptAction}: unlock em voo não pode reabrir E2EE`);
    if (interruptAction === 'signout') {
      assert.equal(byId.get('modeBadge').textContent, 'Offline');
    }
  }
});

test('T8.1.1 (app.js real): double-submit de login não mistura contas e voz em voo não escreve após sign-out', async () => {
  const nowIso = new Date().toISOString();
  const secretB = 'Chave-DoubleSubmit-B-8115';
  const seedB = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secretB);
  const loginAGate = deferred();
  let lastRec = null;

  class FakeSpeechRecognition {
    start() { lastRec = this; }
    abort() { this.aborted = true; }
  }

  const { byId, sessionMap } = bootRealPwaApp({
    SpeechRecognition: FakeSpeechRecognition,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        const body = JSON.parse(init.body || '{}');
        if (body.email === 'conta-a@example.invalid') {
          await loginAGate.promise;
          return { ok: true, status: 200, async json() { return { access_token: 'jwt-A', refresh_token: 'rt-A' }; } };
        }
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-B', refresh_token: 'rt-B' }; } };
      }
      if (u.includes('/auth/v1/logout')) {
        return { ok: true, status: 204, async json() { return null; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        const isA = init.headers && init.headers.Authorization === 'Bearer jwt-A';
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: isA ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222', name: isA ? 'PC A' : 'PC B', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedB, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  // Submete login A (lento) e imediatamente submete login B (rápido)
  byId.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
  byId.get('cfgKey').value = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
  byId.get('loginEmail').value = 'conta-a@example.invalid';
  byId.get('loginPassword').value = 'senha-a';
  byId.get('e2eePass').value = '';
  const submitA = byId.get('loginForm').triggerFireAndForget('submit');

  byId.get('loginEmail').value = 'conta-b@example.invalid';
  byId.get('loginPassword').value = 'senha-b';
  byId.get('e2eePass').value = secretB;
  await byId.get('loginForm').trigger('submit');

  // Agora login A resolve tardiamente: não pode misturar nem sobrescrever Conta B
  loginAGate.resolve();
  await submitA;

  const savedSess = JSON.parse(sessionMap.get('muse_pwa_session_v2') || '{}');
  assert.equal(savedSess.refreshToken, 'rt-B', 'double-submit deve manter a última conta (B)');
  assert.equal(byId.get('targetDeviceSelect').value, '22222222-2222-4222-8222-222222222222');

  // Inicia ditado por voz, faz sign-out, e dispara onresult tardio
  await byId.get('voiceDictateBtn').trigger('click');
  assert.ok(lastRec, 'reconhecimento de voz iniciado');
  assert.match(byId.get('voiceHint').textContent, /Ouvindo/i);

  await byId.get('signOutBtn').trigger('click');
  assert.equal(byId.get('voiceHint').textContent, '', 'sign-out deve limpar voiceHint');
  assert.equal(lastRec.aborted, true, 'sign-out deve abortar reconhecimento ativo');

  lastRec.onresult({ results: [[{ transcript: 'comando fantasma', confidence: 0.95 }]] });
  assert.equal(byId.get('cmdInput').value, '', 'resultado tardio de voz não pode escrever após sign-out');
  assert.equal(byId.get('voiceHint').textContent, '', 'resultado tardio de voz não pode alterar voiceHint após sign-out');
});

test('T8.1.2 (app.js real): lock E2EE durante refresh de token não invalida sessão nem descarta rotação de token', async () => {
  const secret = 'Chave-LockRefresh-8121';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const refreshGate = deferred();
  let expiredJwt1 = false;

  const { byId, sessionMap } = bootRealPwaApp({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
        await refreshGate.promise;
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-2', refresh_token: 'rt-2' }; } };
      }
      if (expiredJwt1 && init.headers && init.headers.Authorization === 'Bearer jwt-1') {
        return { ok: false, status: 401, async json() { return { message: 'jwt expired' }; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC Renovado', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);
  assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i);

  expiredJwt1 = true;
  const inFlightRefresh = byId.get('refreshBtn').triggerFireAndForget('click');
  await new Promise((r) => setTimeout(r, 15));

  // Lock E2EE enquanto o refresh_token está em voo
  await byId.get('e2eeLockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i);

  // Libera o refresh_token: sessão deve continuar Hub Online com rt-2 persistido
  refreshGate.resolve();
  await inFlightRefresh;

  assert.equal(byId.get('modeBadge').textContent, 'Hub Online', 'lock não pode derrubar sessão durante refresh de token');
  const savedSess = JSON.parse(sessionMap.get('muse_pwa_session_v2') || '{}');
  assert.equal(savedSess.refreshToken, 'rt-2', 'rotação rt-2 deve ser preservada após lock');
  assert.equal(byId.get('targetDeviceSelect').value, '11111111-1111-4111-8111-111111111111');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'E2EE deve continuar trancado');
});

test('T8.1.2 (app.js real): lock E2EE durante decisão de aprovação e durante envio de comando mostra resultado confirmado e atualiza tela', async () => {
  const secret = 'Chave-LockDecide-8122';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  const cmdId = '12121212-1212-4121-8121-121212121212';
  const params = { toEmail: 'ok@example.invalid', subject: 'Aprovar Durante Lock', body: 'ok' };
  const hash = await pwaCore.computeCommandParamsHash('gmail.send_mail', params);
  const sumEnc = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: ok@example.invalid | Assunto: Aprovar Durante Lock | Corpo: ok', secret);
  const paramsEnc = await pwaCore.encryptE2eeV2(JSON.stringify(params), secret);

  let approvalPending = true;
  const decideGate = deferred();
  const sendGate = deferred();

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
            return approvalPending
              ? [{ id: '34343434-3434-4343-8343-343434343434', command_id: cmdId, tool: 'gmail.send_mail', risk_level: 'medium', params_hash: hash, summary_enc: sumEnc }]
              : [];
          }
        };
      }
      if (u.includes('/rest/v1/commands?')) {
        return { ok: true, status: 200, async json() { return [{ id: cmdId, tool: 'gmail.send_mail', params_hash: hash, params_enc: paramsEnc }]; } };
      }
      if (u.includes('/rest/v1/rpc/hub_decide_approval')) {
        await decideGate.promise;
        approvalPending = false;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
      if (u.includes('/rest/v1/rpc/hub_submit_command')) {
        await sendGate.promise;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);
  const approveBtns = findAll(byId.get('approvalsList'), (n) => n.dataset && n.dataset.action === 'approve');
  assert.equal(approveBtns.length, 1);
  assert.equal(approveBtns[0].disabled, false);

  // Dispara aprovação e tranca E2EE enquanto RPC está em voo
  const decidePromise = approveBtns[0].triggerFireAndForget('click');
  await new Promise((r) => setTimeout(r, 15));
  await byId.get('e2eeLockBtn').trigger('click');

  decideGate.resolve();
  await decidePromise;

  assert.match(byId.get('feedbackBanner').textContent, /Decisão registrada/i, 'resultado de decisão não pode ser silencioso após lock');
  assert.match(collectText(byId.get('approvalsList')), /Nenhuma aprovação pendente/i, 'tela deve atualizar e remover card já decidido');

  // Destranca novamente para testar envio de comando com lock em voo
  byId.get('e2eeUnlockInput').value = secret;
  await byId.get('e2eeUnlockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i);

  byId.get('cmdInput').value = 'Verificar status do projeto';
  const sendPromise = byId.get('cmdSendBtn').triggerFireAndForget('click');
  await new Promise((r) => setTimeout(r, 15));
  await byId.get('e2eeLockBtn').trigger('click');

  sendGate.resolve();
  await sendPromise;

  assert.equal(byId.get('cmdInput').value, '', 'cmdInput limpo após confirmação do servidor');
  assert.match(byId.get('feedbackBanner').textContent, /Comando cifrado enviado/i, 'resultado de envio não pode ser silencioso após lock');
});

test('T8.1.2 (app.js real): 401 concorrente em Promise.all faz dedup de refresh_token com mock estrito de rotação/reuse', async () => {
  const secret = 'Chave-DedupRefresh-8123';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();

  let currentRefreshToken = 'rt-1';
  let currentAccessToken = 'jwt-1';
  let expiredJwt1 = false;
  let refreshTokenCalls = 0;
  let reuseDetected = false;
  const usedRefreshTokens = new Set();

  const { byId, sessionMap } = bootRealPwaApp({
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/auth/v1/token?grant_type=refresh_token')) {
        refreshTokenCalls += 1;
        const body = JSON.parse(init.body || '{}');
        // Simula latência de rede para garantir concorrência dos 4 requests do Promise.all
        await new Promise((r) => setTimeout(r, 20));
        if (usedRefreshTokens.has(body.refresh_token) || body.refresh_token !== currentRefreshToken) {
          reuseDetected = true;
          return { ok: false, status: 400, async json() { return { error: 'invalid_grant', message: 'refresh token reuse detected' }; } };
        }
        usedRefreshTokens.add(body.refresh_token);
        currentRefreshToken = 'rt-2';
        currentAccessToken = 'jwt-2';
        return { ok: true, status: 200, async json() { return { access_token: currentAccessToken, refresh_token: currentRefreshToken }; } };
      }
      if (expiredJwt1 && init.headers && init.headers.Authorization === 'Bearer jwt-1') {
        return { ok: false, status: 401, async json() { return { message: 'jwt expired' }; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC Dedup', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', secret);
  expiredJwt1 = true;

  // Dispara refreshAll -> Promise.all com 4 chamadas simultâneas que todas levam 401
  await byId.get('refreshBtn').trigger('click');

  assert.equal(refreshTokenCalls, 1, '401 concorrente em Promise.all deve disparar EXATAMENTE 1 refresh_token');
  assert.equal(reuseDetected, false, 'nenhum refresh token pode ser reutilizado');
  assert.equal(byId.get('modeBadge').textContent, 'Hub Online', 'sessão renovada não pode ser derrubada');
  assert.equal(byId.get('targetDeviceSelect').value, '11111111-1111-4111-8111-111111111111');
  const savedSess = JSON.parse(sessionMap.get('muse_pwa_session_v2') || '{}');
  assert.equal(savedSess.refreshToken, 'rt-2');
});

test('T8.1.2 (app.js real): anti-double-send no comando e anti-double-unlock no E2EE', async () => {
  const secret = 'Chave-DoubleGuard-8124';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const nowIso = new Date().toISOString();
  let submitCalls = 0;
  let verifyCalls = 0;
  let verifyGate = null;
  const submitGate = deferred();

  const wrappedCore = {
    ...pwaCore,
    async verifyE2eeSecretAgainstSamples(sec, samples) {
      verifyCalls += 1;
      if (verifyGate) await verifyGate.promise;
      return pwaCore.verifyE2eeSecretAgainstSamples(sec, samples);
    }
  };

  const { byId } = bootRealPwaApp({
    coreOverride: wrappedCore,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/auth/v1/token?grant_type=password')) {
        return { ok: true, status: 200, async json() { return { access_token: 'jwt-1', refresh_token: 'rt-1' }; } };
      }
      if (u.includes('/rest/v1/rpc/hub_submit_command')) {
        submitCalls += 1;
        await submitGate.promise;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
      if (u.includes('/rest/v1/devices?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return [{ id: '11111111-1111-4111-8111-111111111111', name: 'PC', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
          }
        };
      }
      return { ok: true, status: 200, async json() { return []; } };
    }
  });

  await loginStaging(byId, 'staging@example.invalid', '');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i);

  // Double-unlock: dois cliques simultâneos enquanto verify está em voo
  verifyGate = deferred();
  byId.get('e2eeUnlockInput').value = secret;
  const u1 = byId.get('e2eeUnlockBtn').triggerFireAndForget('click');
  // Simula segundo toque imediato (inclusive com input alterado/limpo)
  byId.get('e2eeUnlockInput').value = '';
  const u2 = byId.get('e2eeUnlockBtn').triggerFireAndForget('click');
  verifyGate.resolve();
  await Promise.all([u1, u2]);

  assert.equal(verifyCalls, 1, 'segundo toque em unlock deve ser ignorado enquanto primeiro está em voo');
  assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i, 'double-unlock não pode trancar unlock válido');

  // Double-send: dois cliques simultâneos em cmdSendBtn enquanto primeiro RPC está em voo
  byId.get('cmdInput').value = 'Executar tarefa única';
  const s1 = byId.get('cmdSendBtn').triggerFireAndForget('click');
  const s2 = byId.get('cmdSendBtn').triggerFireAndForget('click');
  await new Promise((r) => setTimeout(r, 15));
  submitGate.resolve();
  await Promise.all([s1, s2]);

  assert.equal(submitCalls, 1, 'double-send deve disparar EXATAMENTE 1 RPC hub_submit_command');
});
