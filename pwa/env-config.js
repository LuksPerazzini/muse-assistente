/* Configuração pública por ambiente do Muse Central PWA (NUNCA colocar segredos aqui).
 * Em hospedagem de staging HTTPS, ajuste allowedProjectRefs para o ref de staging;
 * em produção, mantenha apenas o ref de produção.
 */
(function initMusePwaEnv(root) {
  'use strict';
  root.MUSE_PWA_ENV = {
    environment: 'staging-or-prod',
    allowedProjectRefs: [
      'uvhcjjyphvcnprxxvwih', // produção muse-sync
      'gzihhrnebuzvsbicqnyf'  // staging descartável muse-staging-test
    ]
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
