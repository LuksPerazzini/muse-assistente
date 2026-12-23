/* Pin estrito por hostname EXATO (NUNCA usar substring nem colocar segredos aqui).
 * FAIL-CLOSED:
 * - Staging descartável (gzihhrnebuzvsbicqnyf): localhost, 127.0.0.1 e host HTTPS oficial de staging muse-assistente.pages.dev.
 * - Produção (uvhcjjyphvcnprxxvwih): permanece VAZIO/PENDENTE até Lucas criar e comprovar posse do host de produção.
 * - Qualquer outro host (inclusive previews *.muse-assistente.pages.dev) bloqueia login (allowedProjectRefs: []) e NUNCA cai para produção.
 */
(function initMusePwaEnv(root) {
  'use strict';
  const STAGING_HOSTS = new Set(['127.0.0.1', 'localhost', 'muse-assistente.pages.dev']);
  const PROD_HOSTS = new Set([]);
  const host = (typeof location !== 'undefined' && location.hostname ? String(location.hostname).toLowerCase() : '');

  let envValue;
  if (STAGING_HOSTS.has(host)) {
    envValue = Object.freeze({
      environment: 'staging',
      allowedProjectRefs: Object.freeze(['gzihhrnebuzvsbicqnyf']),
      configError: ''
    });
  } else if (PROD_HOSTS.has(host)) {
    envValue = Object.freeze({
      environment: 'production',
      allowedProjectRefs: Object.freeze(['uvhcjjyphvcnprxxvwih']),
      configError: ''
    });
  } else {
    envValue = Object.freeze({
      environment: 'unconfigured',
      allowedProjectRefs: Object.freeze([]),
      configError: 'Host HTTPS pendente ou não autorizado neste build do Muse Central (fail-closed).'
    });
  }
  Object.defineProperty(root, 'MUSE_PWA_ENV', {
    value: envValue,
    writable: false,
    configurable: false,
    enumerable: true
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
