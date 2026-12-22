'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  STAGING_PROJECT_REF,
  STAGING_SUPABASE_URL,
  PROD_PROJECT_REF,
  isStagingProfileRequested,
  resolveProfilePaths,
  resolveDeviceKey,
  assertStagingSupabaseUrl,
  buildSyntheticStagingApprovals
} = require('../lib/staging-profile.js');
const pwaCore = require('../lib/pwa-central.js');

const ROOT = path.join(__dirname, '..');

test('Tarefa 5.1 (Perfil staging isolado): caminhos, device_key e bloqueio total de produção', () => {
  assert.equal(isStagingProfileRequested(['node', 'main.js'], {}), false);
  assert.equal(isStagingProfileRequested(['node', 'main.js', '--staging'], {}), true);
  assert.equal(isStagingProfileRequested(['node', 'main.js'], { MUSE_PROFILE: 'staging' }), true);

  const prodDir = path.resolve('C:/Users/fake/AppData/Roaming/muse-avatar-floating');
  const stgDir = resolveProfilePaths(prodDir, { isStaging: true });
  assert.notEqual(stgDir, prodDir, 'staging nunca pode compartilhar userData da produção');
  assert.equal(path.basename(stgDir), 'muse-avatar-floating-staging');
  assert.equal(resolveProfilePaths(prodDir, { isStaging: false }), prodDir);

  assert.equal(resolveDeviceKey('pc_1234', { isStaging: true }), 'staging_pc_1234');
  assert.equal(resolveDeviceKey('staging_pc_1234', { isStaging: true }), 'staging_pc_1234');
  assert.equal(resolveDeviceKey('pc_1234', { isStaging: false }), 'pc_1234');

  // Guard de URL staging: permite ONLY gzihhrnebuzvsbicqnyf, bloqueia produção uvhcjjyphvcnprxxvwih e hosts arbitrários
  assert.equal(assertStagingSupabaseUrl(STAGING_SUPABASE_URL).ok, true);
  assert.equal(assertStagingSupabaseUrl(`https://${PROD_PROJECT_REF}.supabase.co`).ok, false);
  assert.equal(assertStagingSupabaseUrl('https://outro-projeto.supabase.co').ok, false);
  assert.equal(assertStagingSupabaseUrl(`http://${STAGING_PROJECT_REF}.supabase.co`).ok, false);
});

test('Tarefa 5.1 (Aprovações sintéticas seguras + headers staging-only + SW v4)', () => {
  const list = buildSyntheticStagingApprovals({ targetDeviceId: '11111111-1111-4111-8111-111111111111', runTag: '20261222' });
  assert.equal(list.length, 3);
  for (const item of list) {
    const check = pwaCore.verifyApprovalSummaryMatchesParams(item.tool, item.summary, item.params);
    assert.equal(check.ok, true, `Aprovação sintética ${item.tool} deve passar em verifyApprovalSummaryMatchesParams: ${check.error || ''}`);
    const serialized = JSON.stringify(item.params);
    assert.doesNotMatch(serialized, /@gmail\.com|@outlook\.com/i, 'Aprovações sintéticas devem usar apenas domínios fictícios *.example.invalid');
  }

  // Ressalvas da revisão corrigidas: CSP connect-src staging-only, cache nos arquivos reais de ícone e SW v4
  const headers = fs.readFileSync(path.join(ROOT, 'pwa', '_headers'), 'utf8');
  assert.match(headers, new RegExp(`connect-src 'self' https://${STAGING_PROJECT_REF}\\.supabase\\.co;`));
  assert.equal(headers.includes(PROD_PROJECT_REF), false, 'CSP deste deploy de staging não deve incluir host de produção');
  assert.match(headers, /\/icon-192\.png[\s\S]*Cache-Control: public, max-age=86400, must-revalidate/);
  assert.match(headers, /\/icon-512\.png[\s\S]*Cache-Control: public, max-age=86400, must-revalidate/);
  assert.match(headers, /\/icon\.svg[\s\S]*Cache-Control: public, max-age=86400, must-revalidate/);
  assert.equal(headers.includes('/icons/*'), false, 'Regra antiga /icons/* deve ser substituída pelos caminhos reais');

  const sw = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8');
  assert.match(sw, /const SHELL_CACHE = 'muse-pwa-shell-v4';/);
});
