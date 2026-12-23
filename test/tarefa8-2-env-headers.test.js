'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const pwaCore = require('../lib/pwa-central.js');
const {
  getSecurityHeadersForEnv,
  buildPwaHeaders,
  STAGING_PROJECT_REF,
  PROD_PROJECT_REF
} = require('../scripts/render-pwa-headers.js');
const { SECURITY_HEADERS: LOCAL_SECURITY_HEADERS } = require('../scripts/serve-pwa.js');

const ROOT = path.join(__dirname, '..');

function createFakeElement(tag, id = '') {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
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

function bootEnvAndApp(hostname, fetchImpl) {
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
  byId.get('demoModeBtn').classList.add('hidden');
  const storageMap = new Map();
  const sessionMap = new Map();

  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => createFakeElement(tag),
    querySelectorAll: () => []
  };

  const sandbox = {
    location: { hostname, origin: hostname ? `https://${hostname}` : '' },
    document,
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
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.MusePwaCore = pwaCore;

  const envSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'env-config.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'app.js'), 'utf8');
  vm.runInNewContext(envSrc, sandbox, { filename: 'pwa/env-config.js' });
  vm.runInNewContext(appSrc, sandbox, { filename: 'pwa/app.js' });
  return { byId, env: sandbox.MUSE_PWA_ENV };
}

test('T8.2: host staging (muse-assistente.pages.dev) e localhost/127.0.0.1 pinam somente staging e congelam MUSE_PWA_ENV', () => {
  for (const host of ['muse-assistente.pages.dev', 'localhost', '127.0.0.1']) {
    const { byId, env } = bootEnvAndApp(host, async () => { throw new Error('no network expected'); });
    assert.equal(env.environment, 'staging', `${host}: deve resolver staging`);
    assert.deepEqual([...env.allowedProjectRefs], [STAGING_PROJECT_REF]);
    assert.equal(env.configError, '');
    assert.equal(Object.isFrozen(env), true, `${host}: MUSE_PWA_ENV deve ser frozen`);
    assert.equal(Object.isFrozen(env.allowedProjectRefs), true);
    assert.equal(byId.get('cfgUrl').disabled, false);
    const demoVisible = !byId.get('demoModeBtn').classList.contains('hidden');
    assert.equal(demoVisible, host === 'localhost' || host === '127.0.0.1', `${host}: demo só em localhost/127.0.0.1`);
  }
});

test('T8.2: host desconhecido ou preview não pinado falha fechado sem conectar em nenhum Supabase', async () => {
  const unknownHosts = [
    'evil.example.com',
    'preview-123.muse-assistente.pages.dev',
    'muse-assistente.pages.dev.evil.com',
    'muse-central.vercel.app',
    ''
  ];

  for (const host of unknownHosts) {
    let fetchCalls = 0;
    const { byId, env } = bootEnvAndApp(host, async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, async json() { return {}; } };
    });

    assert.equal(env.environment, 'unconfigured', `${host}: deve ser unconfigured`);
    assert.deepEqual([...env.allowedProjectRefs], []);
    assert.match(env.configError, /fail-closed|não autorizado/i);
    assert.equal(byId.get('cfgUrl').disabled, true);
    assert.equal(byId.get('cfgKey').disabled, true);
    assert.equal(byId.get('loginEmail').disabled, true);
    assert.equal(byId.get('loginPassword').disabled, true);
    assert.equal(byId.get('e2eePass').disabled, true);
    assert.equal(byId.get('demoModeBtn').classList.contains('hidden'), true);

    byId.get('cfgUrl').value = `https://${STAGING_PROJECT_REF}.supabase.co`;
    byId.get('cfgKey').value = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
    byId.get('loginEmail').value = 'user@example.invalid';
    byId.get('loginPassword').value = 'senha';
    await byId.get('loginForm').trigger('submit');

    assert.equal(fetchCalls, 0, `${host}: host desconhecido NÃO pode disparar fetch nenhum`);
    assert.match(byId.get('feedbackBanner').textContent, /fail-closed|não autorizado|bloqueado/i);
  }
});

test('T8.2: tentativa de URL Supabase de produção em host staging ou localhost é recusada antes do fetch', async () => {
  for (const host of ['muse-assistente.pages.dev', 'localhost']) {
    let fetchCalls = 0;
    const { byId } = bootEnvAndApp(host, async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, async json() { return {}; } };
    });

    byId.get('cfgUrl').value = `https://${PROD_PROJECT_REF}.supabase.co`;
    byId.get('cfgKey').value = 'sb_publishable_fake_key_12345678901234567890';
    byId.get('loginEmail').value = 'user@example.invalid';
    byId.get('loginPassword').value = 'senha';
    await byId.get('loginForm').trigger('submit');

    assert.equal(fetchCalls, 0, `${host}: URL de produção deve ser bloqueada sem chamar fetch`);
    assert.match(byId.get('feedbackBanner').textContent, /permitido|projeto|pin|autorizado/i);
  }
});

test('T8.2: headers/CSP por ambiente são restritivos, isolados entre staging e produção e sincronizados com pwa/_headers e serve-pwa.js', () => {
  const stagingSec = getSecurityHeadersForEnv('staging');
  const prodSec = getSecurityHeadersForEnv('production');

  for (const [envName, sec, expectedRef, forbiddenRef] of [
    ['staging', stagingSec, STAGING_PROJECT_REF, PROD_PROJECT_REF],
    ['production', prodSec, PROD_PROJECT_REF, STAGING_PROJECT_REF]
  ]) {
    const csp = sec['Content-Security-Policy'];
    assert.ok(csp.includes(`connect-src 'self' https://${expectedRef}.supabase.co;`), `${envName}: connect-src pinado`);
    assert.equal(csp.includes(forbiddenRef), false, `${envName}: não pode conter ref de outro ambiente`);
    assert.equal(csp.includes('*.supabase.co'), false, `${envName}: sem wildcard supabase`);
    assert.equal(csp.includes('unsafe-inline'), false, `${envName}: sem unsafe-inline`);
    assert.equal(csp.includes('unsafe-eval'), false, `${envName}: sem unsafe-eval`);
    assert.ok(csp.includes("frame-ancestors 'none'"), `${envName}: frame-ancestors none`);
    assert.ok(csp.includes("object-src 'none'"), `${envName}: object-src none`);
    assert.equal(sec['X-Content-Type-Options'], 'nosniff');
    assert.equal(sec['X-Frame-Options'], 'DENY');
    assert.equal(sec['Referrer-Policy'], 'no-referrer');
    assert.match(sec['Permissions-Policy'], /geolocation=\(\)/);
    assert.match(sec['Permissions-Policy'], /camera=\(\)/);
    assert.match(sec['Permissions-Policy'], /payment=\(\)/);
    assert.match(sec['Permissions-Policy'], /usb=\(\)/);
  }

  for (const invalidEnv of ['', 'unknown', 'prod', 'dev']) {
    assert.throws(() => getSecurityHeadersForEnv(invalidEnv), /Ambiente inválido/);
    assert.throws(() => buildPwaHeaders(invalidEnv), /Ambiente inválido|Ambiente explícito obrigatório/);
  }

  const checkedInHeaders = fs.readFileSync(path.join(ROOT, 'pwa', '_headers'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(checkedInHeaders, buildPwaHeaders('staging'), 'pwa/_headers deve bater byte-a-byte com buildPwaHeaders("staging")');
  assert.deepEqual(LOCAL_SECURITY_HEADERS, stagingSec, 'scripts/serve-pwa.js deve usar exatamente os headers de staging sem wildcard');
});
