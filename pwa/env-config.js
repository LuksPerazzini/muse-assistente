/* Pin estrito por hostname EXATO (NUNCA usar substring como includes('staging') nem colocar segredos aqui).
 * FAIL-CLOSED:
 * - Hosts exatos de staging/dev aceitam SOMENTE o projeto staging (gzihhrnebuzvsbicqnyf).
 * - Host exato de produção aceita SOMENTE o projeto produção (uvhcjjyphvcnprxxvwih).
 * - Qualquer outro host (inclusive subdomínios arbitrários como staging.evil.com) bloqueia login (allowedProjectRefs: []).
 */
(function initMusePwaEnv(root) {
  'use strict';
  const STAGING_HOSTS = new Set(['127.0.0.1', 'localhost', 'muse-staging.vercel.app']);
  const PROD_HOSTS = new Set(['muse-central.vercel.app']);
  const host = (typeof location !== 'undefined' && location.hostname ? String(location.hostname).toLowerCase() : '');

  if (STAGING_HOSTS.has(host)) {
    root.MUSE_PWA_ENV = { environment: 'staging', allowedProjectRefs: ['gzihhrnebuzvsbicqnyf'], configError: '' };
  } else if (PROD_HOSTS.has(host)) {
    root.MUSE_PWA_ENV = { environment: 'production', allowedProjectRefs: ['uvhcjjyphvcnprxxvwih'], configError: '' };
  } else {
    root.MUSE_PWA_ENV = {
      environment: 'unconfigured',
      allowedProjectRefs: [],
      configError: 'Host não autorizado para este build do Muse Central (fail-closed).'
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
