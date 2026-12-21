/* Pin estrito de ambiente por host (NUNCA colocar segredos aqui).
 * - Host de staging ou localhost aceita SOMENTE o projeto staging (gzihhrnebuzvsbicqnyf).
 * - Host de produção aceita SOMENTE o projeto produção (uvhcjjyphvcnprxxvwih).
 */
(function initMusePwaEnv(root) {
  'use strict';
  const host = (typeof location !== 'undefined' && location.hostname ? String(location.hostname).toLowerCase() : '');
  const isStagingHost = host === '127.0.0.1' || host === 'localhost' || host.includes('staging') || host.includes('preview');
  root.MUSE_PWA_ENV = {
    environment: isStagingHost ? 'staging' : 'production',
    allowedProjectRefs: isStagingHost ? ['gzihhrnebuzvsbicqnyf'] : ['uvhcjjyphvcnprxxvwih']
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
