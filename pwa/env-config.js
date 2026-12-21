/* Pin estrito por hostname EXATO (NUNCA usar substring nem colocar segredos aqui).
 * FAIL-CLOSED:
 * - Apenas localhost / 127.0.0.1 estão pinados localmente para o staging descartável (gzihhrnebuzvsbicqnyf).
 * - Hosts HTTPS de staging e produção permanecem VAZIOS/PENDENTES até Lucas criar e comprovar posse dos domínios.
 * - Qualquer outro host bloqueia login (allowedProjectRefs: []) e NUNCA cai para produção.
 */
(function initMusePwaEnv(root) {
  'use strict';
  const STAGING_HOSTS = new Set(['127.0.0.1', 'localhost']);
  const PROD_HOSTS = new Set([]);
  const host = (typeof location !== 'undefined' && location.hostname ? String(location.hostname).toLowerCase() : '');

  if (STAGING_HOSTS.has(host)) {
    root.MUSE_PWA_ENV = { environment: 'staging', allowedProjectRefs: ['gzihhrnebuzvsbicqnyf'], configError: '' };
  } else if (PROD_HOSTS.has(host)) {
    root.MUSE_PWA_ENV = { environment: 'production', allowedProjectRefs: ['uvhcjjyphvcnprxxvwih'], configError: '' };
  } else {
    root.MUSE_PWA_ENV = {
      environment: 'unconfigured',
      allowedProjectRefs: [],
      configError: 'Host HTTPS pendente ou não autorizado neste build do Muse Central (fail-closed).'
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
