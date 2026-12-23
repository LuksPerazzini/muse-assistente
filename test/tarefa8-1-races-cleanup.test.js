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
  const hashA = await pwaCore.sha256Hex(pwaCore.stableStringify(paramsA));
  const sumEncA = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: conta-a@example.invalid | Assunto: Assunto Secreto A', secretA);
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
  const hash = await pwaCore.sha256Hex(pwaCore.stableStringify(params));
  const sumEnc = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: ok@example.invalid | Assunto: Aprovacao Boa', secret);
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
  const hash = await pwaCore.sha256Hex(pwaCore.stableStringify(params));
  const sumEnc = await pwaCore.encryptE2eeV2('Enviar Gmail | Para: ok@example.invalid | Assunto: Teste Stale', secret);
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
