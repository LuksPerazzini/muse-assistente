'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pwaCore = require('../lib/pwa-central.js');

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

function bootPwaApp({ fetchImpl }) {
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

  const windowObj = {
    MusePwaCore: pwaCore,
    MUSE_PWA_ENV: {
      env: 'staging-local',
      allowedProjectRefs: ['gzihhrnebuzvsbicqnyf'],
      configError: null
    }
  };

  const sandbox = {
    window: windowObj,
    document,
    location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173' },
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

  const appSource = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'app.js'), 'utf8');
  vm.runInNewContext(appSource, sandbox, { filename: 'pwa/app.js' });
  return { byId, sessionMap };
}

test('Tarefa 3 (Bootstrap E2EE + Chave errada + Seletor multi-desktop/stale + Logout JWT honesto)', async () => {
  const secret = 'minha-frase-e2ee-tarefa3-segura';
  const wrongSecret = 'chave-totalmente-errada-123';
  const seedEnc = await pwaCore.encryptE2eeV2('muse-e2ee-v2-seed', secret);

  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 25 * 60 * 1000).toISOString();

  const desk1 = '11111111-1111-4111-8111-111111111111';
  const desk2 = '22222222-2222-4222-8222-222222222222';

  let currentDevices = [];
  let currentApprovals = [];
  let currentCommands = [];
  const submitCalls = [];

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/auth/v1/token?grant_type=password')) {
      return { ok: true, status: 200, async json() { return { access_token: 'jwt-valid', refresh_token: 'rt-1' }; } };
    }
    if (u.includes('/auth/v1/logout')) {
      return { ok: true, status: 204, async json() { return {}; } };
    }
    if (u.includes('/rest/v1/approvals?')) {
      return { ok: true, status: 200, async json() { return currentApprovals; } };
    }
    if (u.includes('/rest/v1/commands?')) {
      return { ok: true, status: 200, async json() { return currentCommands; } };
    }
    if (u.includes('/rest/v1/hub_events?')) {
      return { ok: true, status: 200, async json() { return []; } };
    }
    if (u.includes('/rest/v1/project_status_snapshots?')) {
      return { ok: true, status: 200, async json() { return []; } };
    }
    if (u.includes('/rest/v1/devices?')) {
      return { ok: true, status: 200, async json() { return currentDevices; } };
    }
    if (u.includes('/rest/v1/rpc/hub_submit_command')) {
      const body = opts.body ? JSON.parse(opts.body) : {};
      submitCalls.push(body);
      return { ok: true, status: 200, async json() { return { ok: true, command: { id: 'cmd-sent-1' } }; } };
    }
    return { ok: true, status: 200, async json() { return {}; } };
  };

  // 1) Primeiro uso SEM amostra E2EE (desktop sem seed, 0 aprovações, 0 eventos):
  // NÃO libera como validada e bloqueia envio
  currentDevices = [{ id: desk1, name: 'PC Sem Seed', status: 'online', last_seen_at: nowIso, e2ee_check_enc: '', trusted: true }];
  const { byId, sessionMap } = bootPwaApp({ fetchImpl });

  byId.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
  byId.get('cfgKey').value = 'sb_publishable_staging_test_1234567890';
  byId.get('loginEmail').value = 'lucas@example.invalid';
  byId.get('loginPassword').value = 'senha-teste';
  byId.get('e2eePass').value = secret;
  await byId.get('loginForm').trigger('submit');

  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'sem amostra E2EE, não pode liberar como validada');
  assert.match(byId.get('feedbackBanner').textContent, /Sem registros cifrados/i);

  byId.get('cmdInput').value = 'Verificar status do projeto';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, 0, 'envio deve ser bloqueado quando E2EE não está validada');

  // 2) Desktop publica seed legítimo (e2ee_check_enc) -> chave errada continua bloqueada
  currentDevices = [{ id: desk1, name: 'PC Principal', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }];
  await byId.get('refreshBtn').trigger('click');

  byId.get('e2eeUnlockInput').value = wrongSecret;
  await byId.get('e2eeUnlockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'chave errada não desbloqueia');
  assert.match(byId.get('feedbackBanner').textContent, /Chave E2EE incorreta/i);

  byId.get('cmdInput').value = 'Tentar com chave errada';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, 0, 'chave errada bloqueia envio');

  // 3) Com seed legítimo + chave correta -> desbloqueia no primeiro uso (0 aprovações, 0 eventos) e envia
  byId.get('e2eeUnlockInput').value = secret;
  await byId.get('e2eeUnlockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /verificado/i, 'seed legítimo desbloqueia no primeiro uso');

  byId.get('cmdInput').value = 'Primeira instrução após bootstrap';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, 1, 'primeira instrução com seed legítimo deve enviar');
  assert.equal(submitCalls[0].p_target_device_id, desk1);

  // 4) Re-tentar unlock com chave ERRADA quando já estava desbloqueado limpa o estado e trava aprovações
  const cmdId = '33333333-3333-4333-8333-333333333333';
  const params = { toEmail: 'ana@empresa.com', subject: 'Ata', body: 'ok' };
  const paramsHash = await pwaCore.sha256Hex(pwaCore.stableStringify(params));
  currentApprovals = [{
    id: '44444444-4444-4444-8444-444444444444',
    command_id: cmdId,
    tool: 'gmail.send_mail',
    risk_level: 'high',
    params_hash: paramsHash,
    summary_enc: await pwaCore.encryptE2eeV2('Enviar e-mail para ana@empresa.com assunto Ata', secret)
  }];
  currentCommands = [{
    id: cmdId,
    tool: 'gmail.send_mail',
    params_hash: paramsHash,
    params_enc: await pwaCore.encryptE2eeV2(JSON.stringify(params), secret)
  }];
  await byId.get('refreshBtn').trigger('click');
  byId.get('e2eeUnlockInput').value = wrongSecret;
  await byId.get('e2eeUnlockBtn').trigger('click');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i);
  const approveBtns = findButtonsByAction(byId.get('approvalsList'), 'approve');
  assert.equal(approveBtns.length, 1);
  assert.equal(approveBtns[0].disabled, true, 'chave errada deve re-renderizar e bloquear Aprovar');

  // Re-desbloqueia com chave correta para testar seletor de desktops
  byId.get('e2eeUnlockInput').value = secret;
  await byId.get('e2eeUnlockBtn').trigger('click');

  // 5) 0 desktops online (apenas stale/offline) -> bloqueia sem chamar RPC
  currentDevices = [
    { id: desk1, name: 'PC Stale', status: 'online', last_seen_at: staleIso, e2ee_check_enc: seedEnc, trusted: true },
    { id: desk2, name: 'PC Off', status: 'offline', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }
  ];
  await byId.get('refreshBtn').trigger('click');
  const beforeZero = submitCalls.length;
  byId.get('cmdInput').value = 'Enviar com 0 desktops';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, beforeZero, '0 desktops online deve bloquear envio sem chamar RPC');
  assert.match(byId.get('feedbackBanner').textContent, /Nenhum desktop online/i);

  // 6) Múltiplos desktops online (>1) -> exige escolha explícita; após escolher, envia para o escolhido
  currentDevices = [
    { id: desk1, name: 'PC Escritório', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true },
    { id: desk2, name: 'PC Casa', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true }
  ];
  await byId.get('refreshBtn').trigger('click');
  assert.equal(byId.get('desktopSelectorWrap').classList.contains('hidden'), false, 'seletor deve ficar visível com >1 desktop');
  const beforeMulti = submitCalls.length;
  byId.get('cmdInput').value = 'Enviar sem selecionar desktop';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, beforeMulti, '>1 desktop sem seleção explícita deve bloquear');
  assert.match(byId.get('feedbackBanner').textContent, /múltiplos desktops/i);

  byId.get('targetDeviceSelect').value = desk2;
  await byId.get('targetDeviceSelect').trigger('change');
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, beforeMulti + 1, 'com desktop explicitamente escolhido deve enviar');
  assert.equal(submitCalls[submitCalls.length - 1].p_target_device_id, desk2);

  // 7) Desktop selecionado fica stale/offline -> bloqueia sem fallback silencioso para outro desktop
  currentDevices = [
    { id: desk1, name: 'PC Escritório', status: 'online', last_seen_at: nowIso, e2ee_check_enc: seedEnc, trusted: true },
    { id: desk2, name: 'PC Casa', status: 'online', last_seen_at: staleIso, e2ee_check_enc: seedEnc, trusted: true }
  ];
  // Simula usuário clicando Enviar antes mesmo do refresh limpar, mas com targetDeviceSelect apontando para desk2 que ficou stale após refresh
  await byId.get('refreshBtn').trigger('click');
  // Banner avisou que o desktop anterior ficou offline; se tentar enviar apontando manualmente para desk2 stale, bloqueia sem fallback
  byId.get('targetDeviceSelect').value = desk2;
  const beforeStale = submitCalls.length;
  byId.get('cmdInput').value = 'Enviar para desktop que ficou stale';
  await byId.get('cmdSendBtn').trigger('click');
  assert.equal(submitCalls.length, beforeStale, 'alvo stale não pode fazer fallback silencioso para desk1');
  assert.match(byId.get('feedbackBanner').textContent, /offline ou inativo|sem fallback silencioso/i);

  // 8) Logout na fronteira JWT: limpa sessão/E2EE e NÃO finge revogar JWT stateless
  await byId.get('signOutBtn').trigger('click');
  assert.equal(sessionMap.size, 0, 'sessionStorage deve ser limpa ao sair');
  assert.match(byId.get('e2eeStatusPill').textContent, /trancado/i, 'chave E2EE deve ser removida da memória');
  assert.match(byId.get('feedbackBanner').textContent, /não revoga JWT/i, 'mensagem de saída deve ser honesta sobre limite JWT');
});

test('Tarefa 3 (Contrato SQL + Documentação JWT): devices sem escrita direta, seed write-once, platform/device_type imutáveis e revogação documentada', () => {
  const mig = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261221_mobile_pwa_central.sql'), 'utf8');
  const rls = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'tests', 'pwa_rls_validation.sql'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'index.html'), 'utf8');
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'mobile-pwa-scope-freeze.md'), 'utf8');

  // Escrita direta em public.devices fechada
  assert.match(mig, /REVOKE ALL ON TABLE public\.devices FROM PUBLIC, anon, authenticated/);
  assert.match(mig, /GRANT SELECT ON TABLE public\.devices TO authenticated/);

  // Proteção contra envenenamento de seed, troca de platform/device_type e heartbeat/offline falsos
  assert.match(mig, /Somente dispositivos desktop podem registrar amostra inicial e2ee_check_enc/);
  assert.match(mig, /Não é permitido alterar device_type após o registro inicial/);
  assert.match(mig, /Não é permitido alterar platform após o registro inicial/);
  assert.match(mig, /public\.devices\.e2ee_check_enc = '' AND public\.devices\.device_type = 'desktop' AND v_seed IS NOT NULL/);
  assert.match(mig, /CREATE OR REPLACE FUNCTION public\.hub_device_heartbeat/);
  assert.match(mig, /CREATE OR REPLACE FUNCTION public\.hub_mark_device_offline/);

  // Script RLS de staging cobre DELETE em devices, seed em pwa, troca platform/device_type, write-once seed e heartbeat/offline falsos
  assert.match(rls, /DELETE FROM public\.devices/);
  assert.match(rls, /fake-pwa-seed/);
  assert.match(rls, /trocar platform win32->linux/);
  assert.match(rls, /trocar device_type desktop->mobile/);
  assert.match(rls, /seed divergente deveria retornar ok=false e seedConflict=true/);
  assert.match(rls, /hub_device_heartbeat\('dev-nao-existe'\)/);
  assert.match(rls, /hub_device_heartbeat\('dev-b-1'\)/);

  // UI e docs não fingem revogação de JWT stateless
  assert.doesNotMatch(html, /Revogar e Sair/);
  assert.match(html, /Sair deste aparelho/);
  assert.match(doc, /Revogação de dispositivo vs\. sessão na fronteira JWT/);
  assert.match(doc, /sem revogar nenhum JWT/i);
});
