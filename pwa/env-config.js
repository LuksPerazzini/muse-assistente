/* Pin estrito de ambiente por host (NUNCA colocar segredos aqui).
 * FAIL-CLOSED:
 * - Host de staging ou localhost aceita SOMENTE o projeto staging (gzihhrnebuzvsbicqnyf).
 * - Host explicitamente listado em PROD_HOSTS aceita SOMENTE o projeto produção (uvhcjjyphvcnprxxvwih).
 * - Qualquer host desconhecido/não listado bloqueia login (allowedProjectRefs: []) e NUNCA cai para produção.
 */
(function initMusePwaEnv(root) {
  'use strict';
  const PROD_HOSTS = new Set(['muse-central.example.com', 'app.museassistente.com']);
  const host = (typeof location !== 'undefined' && location.hostname ? String(location.hostname).toLowerCase() : '');
  const isStagingHost = host === '127.0.0.1' || host === 'localhost' || host.includes('staging') || host.includes('preview');
  const isProdHost = PROD_HOSTS.has(host);

  if (isStagingHost) {
    root.MUSE_PWA_ENV = { environment: 'staging', allowedProjectRefs: ['gzihhrnebuzvsbicqnyf'], configError: '' };
  } else if (isProdHost) {
    root.MUSE_PWA_ENV = { environment: 'production', allowedProjectRefs: ['uvhcjjyphvcnprxxvwih'], configError: '' };
  } else {
    root.MUSE_PWA_ENV = {
      environment: 'unconfigured',
      allowedProjectRefs: [],
      configError: 'Host não autorizado para este build do Muse Central (fail-closed).'
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
