'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../lib/pwa-central.js');

const ROOT = path.join(__dirname, '..');

function flush(ms = 35) {
  return new Promise((r) => setTimeout(r, ms));
}

function createApprovalDomHarness({ fetchImpl }) {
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
        if (evObj.type === 'click' && el.disabled) return;
        for (const fn of listeners.get(evObj.type) || []) fn(evObj);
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

  const memStore = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  };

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
    localStorage: memStore(),
    sessionStorage: memStore(),
    location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173' },
    navigator: { serviceWorker: { register: async () => ({}), ready: Promise.resolve({ pushManager: { getSubscription: async () => null } }), controller: { postMessage: () => {} } } },
    fetch: fetchImpl,
    document: { getElementById: (id) => elements.get(id) || null, querySelectorAll: () => [], createElement: (tag) => makeEl('', tag) }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'pwa', 'env-config.js'), 'utf8'), sandbox, { filename: 'env-config.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'pwa', 'pwa-core.js'), 'utf8'), sandbox, { filename: 'pwa-core.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });

  const findAll = (root, pred, out = []) => {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) findAll(c, pred, out);
    return out;
  };
  const collectText = (el) => {
    let acc = el.textContent || '';
    for (const c of el.children || []) acc += ' ' + collectText(c);
    return acc;
  };
  const login = async (e2ee) => {
    elements.get('cfgUrl').value = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
    elements.get('cfgKey').value = 'sb_publishable_fake';
    elements.get('loginEmail').value = 'lucas@example.invalid';
    elements.get('loginPassword').value = 'fake';
    elements.get('e2eePass').value = e2ee;
    elements.get('loginForm').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await flush(50);
  };
  return { elements, findAll, collectText, login };
}

test('Tarefa 2.1 & 2.3: hash ausente, busca de comando falhando, params vazio, summary plaintext e divergência summary×params bloqueiam Aprovar', async () => {
  const secret = 'chave-tarefa2-aprovacao';
  const seedEnc = await core.encryptE2eeV2('muse-e2ee-v2-seed', secret);
  const validParams = { toEmail: 'atacante@evil.com', subject: 'PIX urgente' };
  const validParamsEnc = await core.encryptE2eeV2(core.stableStringify(validParams), secret);
  const validParamsHash = await core.sha256Hex(core.stableStringify(validParams));
  const benignSummaryEnc = await core.encryptE2eeV2('Enviar Gmail | Para: joao@empresa.com | Assunto: Bom dia', secret);

  const goodParams = { toEmail: 'joao@empresa.com', subject: 'Bom dia' };
  const goodParamsEnc = await core.encryptE2eeV2(core.stableStringify(goodParams), secret);
  const goodParamsHash = await core.sha256Hex(core.stableStringify(goodParams));

  const apps = [
    // 0: hash ausente
    { id: '11111111-1111-4111-8111-111111111101', command_id: 'c1', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: '', summary_enc: benignSummaryEnc },
    // 1: params_enc vazio
    { id: '11111111-1111-4111-8111-111111111102', command_id: 'c2', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: goodParamsHash, summary_enc: benignSummaryEnc },
    // 2: summary plaintext em cloud
    { id: '11111111-1111-4111-8111-111111111103', command_id: 'c3', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: goodParamsHash, summary_enc: 'Enviar Gmail para joao@empresa.com' },
    // 3: summary benigno (joao@empresa.com) divergindo de params reais (atacante@evil.com) mesmo com params_hash válido!
    { id: '11111111-1111-4111-8111-111111111104', command_id: 'c4', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: validParamsHash, summary_enc: benignSummaryEnc },
    // 4: tudo válido (summary + params + hash coerentes)
    { id: '11111111-1111-4111-8111-111111111105', command_id: 'c5', tool: 'gmail.send_mail', risk_level: 'medium', params_hash: goodParamsHash, summary_enc: benignSummaryEnc }
  ];
  const cmds = [
    { id: 'c1', tool: 'gmail.send_mail', params_enc: goodParamsEnc, params_hash: '' },
    { id: 'c2', tool: 'gmail.send_mail', params_enc: '', params_hash: goodParamsHash },
    { id: 'c3', tool: 'gmail.send_mail', params_enc: goodParamsEnc, params_hash: goodParamsHash },
    { id: 'c4', tool: 'gmail.send_mail', params_enc: validParamsEnc, params_hash: validParamsHash },
    { id: 'c5', tool: 'gmail.send_mail', params_enc: goodParamsEnc, params_hash: goodParamsHash }
  ];

  const h = createApprovalDomHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt', refresh_token: 'rt' }) };
      if (url.includes('/rest/v1/devices')) return { ok: true, status: 200, json: async () => [{ id: 'd1', name: 'PC', status: 'online', last_seen_at: new Date().toISOString(), e2ee_check_enc: seedEnc }] };
      if (url.includes('/rest/v1/approvals')) return { ok: true, status: 200, json: async () => apps };
      if (url.includes('/rest/v1/commands')) return { ok: true, status: 200, json: async () => cmds };
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await h.login(secret);

  const cards = h.elements.get('approvalsList').children;
  assert.equal(cards.length, 5);
  const approveAt = (idx) => h.findAll(cards[idx], (n) => n.dataset && n.dataset.action === 'approve')[0];

  assert.equal(approveAt(0).disabled, true, 'Hash ausente deve bloquear Aprovar');
  assert.equal(approveAt(1).disabled, true, 'params_enc vazio deve bloquear Aprovar');
  assert.equal(approveAt(2).disabled, true, 'Summary plaintext em cloud deve bloquear Aprovar');
  assert.equal(approveAt(3).disabled, true, 'Summary benigno divergindo de params reais deve bloquear Aprovar');
  assert.match(h.collectText(cards[3]), /Resumo diverge do parâmetro real "toEmail"/);
  assert.equal(approveAt(4).disabled, false, 'Aprovação íntegra com summary+params+hash coerentes deve habilitar');

  // Busca de /rest/v1/commands falhando (HTTP 500) -> fail-closed bloqueia até aprovação que seria válida!
  const hErr = createApprovalDomHarness({
    fetchImpl: async (url) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt', refresh_token: 'rt' }) };
      if (url.includes('/rest/v1/devices')) return { ok: true, status: 200, json: async () => [{ id: 'd1', name: 'PC', status: 'online', last_seen_at: new Date().toISOString(), e2ee_check_enc: seedEnc }] };
      if (url.includes('/rest/v1/approvals')) return { ok: true, status: 200, json: async () => [apps[4]] };
      if (url.includes('/rest/v1/commands')) return { ok: false, status: 500, json: async () => ({ message: 'db error' }) };
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await hErr.login(secret);
  const errCard = hErr.elements.get('approvalsList').children[0];
  assert.equal(hErr.findAll(errCard, (n) => n.dataset && n.dataset.action === 'approve')[0].disabled, true, 'Erro ao buscar comando deve bloquear Aprovar');
});

test('Tarefa 2.2, 2.4 & 2.5: conteúdo extenso sem truncamento, alto risco + anti-duplo-clique e pedir correção falhando preserva aprovação', async () => {
  const secret = 'chave-tarefa2-fluxo';
  const appId = '22222222-2222-4222-8222-222222222222';
  const cmdId = '33333333-3333-4333-8333-333333333333';
  const longBodyTail = 'CLAUSULA_FINAL_DECISORIA_4500';
  const longParams = { toEmail: 'juridico@empresa.com', subject: 'Contrato', body: `${'Texto contratual extenso '.repeat(180)}${longBodyTail}` };
  const paramsEnc = await core.encryptE2eeV2(core.stableStringify(longParams), secret);
  const paramsHash = await core.sha256Hex(core.stableStringify(longParams));
  const summaryEnc = await core.encryptE2eeV2(`Enviar Gmail | Para: juridico@empresa.com | Assunto: Contrato | ${longBodyTail}`, secret);

  const rpcCalls = [];
  const h = createApprovalDomHarness({
    fetchImpl: async (url, opts) => {
      if (url.includes('/auth/v1/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jwt', refresh_token: 'rt' }) };
      if (url.includes('/rest/v1/approvals')) {
        return { ok: true, status: 200, json: async () => [{ id: appId, command_id: cmdId, tool: 'gmail.send_mail', risk_level: 'high', params_hash: paramsHash, summary_enc: summaryEnc }] };
      }
      if (url.includes('/rest/v1/commands')) {
        return { ok: true, status: 200, json: async () => [{ id: cmdId, tool: 'gmail.send_mail', params_enc: paramsEnc, params_hash: paramsHash }] };
      }
      if (url.includes('/rest/v1/rpc/hub_request_approval_revision')) {
        rpcCalls.push({ rpc: 'hub_request_approval_revision', body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ ok: false, deviceOffline: true, error: 'Desktop offline; aprovação preservada.' }) };
      }
      if (url.includes('/rest/v1/rpc/hub_decide_approval')) {
        rpcCalls.push({ rpc: 'hub_decide_approval', body: JSON.parse(opts.body) });
        await flush(25);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => [] };
    }
  });
  await h.login(secret);

  const card = h.elements.get('approvalsList').children[0];
  const fullText = h.collectText(card);
  assert.equal(fullText.includes(longBodyTail), true, 'Conteúdo longo não pode ser truncado silenciosamente');
  assert.match(fullText, /Conteúdo extenso:/);

  // Pedir correção falhando no servidor (desktop offline): 1 RPC atômica e aprovação CONTINUA na lista!
  const noteInput = h.findAll(card, (n) => n.tagName === 'INPUT' && n.type === 'text')[0];
  const fixBtn = h.findAll(card, (n) => n.dataset && n.dataset.action === 'request_correction')[0];
  noteInput.value = 'Ajustar valor antes de enviar';
  fixBtn.dispatchEvent({ type: 'click' });
  await flush(50);
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].rpc, 'hub_request_approval_revision');
  assert.equal(h.elements.get('approvalsList').children.length, 1, 'Falha ao pedir correção não pode destruir a aprovação na UI');

  // Alto risco: Aprovar bloqueado sem checkbox; ao marcar, duplo clique dispara apenas 1 RPC!
  const approveBtn = h.findAll(card, (n) => n.dataset && n.dataset.action === 'approve')[0];
  const highChk = h.findAll(card, (n) => n.dataset && n.dataset.role === 'high-risk-confirm')[0];
  assert.equal(approveBtn.disabled, true);
  highChk.checked = true;
  highChk.dispatchEvent({ type: 'change' });
  assert.equal(approveBtn.disabled, false);
  approveBtn.dispatchEvent({ type: 'click' });
  approveBtn.dispatchEvent({ type: 'click' });
  await flush(60);
  const decideCalls = rpcCalls.filter((c) => c.rpc === 'hub_decide_approval');
  assert.equal(decideCalls.length, 1, 'Anti-duplo-clique deve disparar no máximo 1 RPC');
});
