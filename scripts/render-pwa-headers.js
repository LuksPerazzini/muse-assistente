'use strict';

const STAGING_PROJECT_REF = 'gzihhrnebuzvsbicqnyf';
const PROD_PROJECT_REF = 'uvhcjjyphvcnprxxvwih';

function getSecurityHeadersForEnv(env) {
  const mode = String(env || '').trim().toLowerCase();
  if (mode !== 'staging' && mode !== 'production') {
    throw new Error(`Ambiente inválido para _headers: "${env}" (use "staging" ou "production").`);
  }
  const ref = mode === 'staging' ? STAGING_PROJECT_REF : PROD_PROJECT_REF;
  const connectSrc = `https://${ref}.supabase.co`;
  return Object.freeze({
    'Content-Security-Policy': `default-src 'self'; connect-src 'self' ${connectSrc}; img-src 'self' data:; style-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';`,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(), camera=(), payment=(), usb=()'
  });
}

function buildPwaHeaders(env) {
  if (typeof env !== 'string' || !env.trim()) {
    throw new Error('Ambiente explícito obrigatório para buildPwaHeaders (informe "staging" ou "production").');
  }
  const sec = getSecurityHeadersForEnv(env);
  return [
    '/*',
    `  Content-Security-Policy: ${sec['Content-Security-Policy']}`,
    `  X-Content-Type-Options: ${sec['X-Content-Type-Options']}`,
    `  X-Frame-Options: ${sec['X-Frame-Options']}`,
    `  Referrer-Policy: ${sec['Referrer-Policy']}`,
    `  Permissions-Policy: ${sec['Permissions-Policy']}`,
    '  Cache-Control: no-cache, must-revalidate',
    '',
    '/sw.js',
    '  Cache-Control: no-cache, no-store, must-revalidate',
    '  Service-Worker-Allowed: /',
    '',
    '/env-config.js',
    '  Cache-Control: no-cache, no-store, must-revalidate',
    '',
    '/index.html',
    '  Cache-Control: no-cache, no-store, must-revalidate',
    '',
    '/manifest.webmanifest',
    '  Cache-Control: no-cache, must-revalidate',
    '',
    '/icon-192.png',
    '  Cache-Control: public, max-age=86400, must-revalidate',
    '',
    '/icon-512.png',
    '  Cache-Control: public, max-age=86400, must-revalidate',
    '',
    '/icon.svg',
    '  Cache-Control: public, max-age=86400, must-revalidate',
    ''
  ].join('\n');
}

if (require.main === module) {
  const env = process.argv[2];
  process.stdout.write(buildPwaHeaders(env));
}

module.exports = {
  getSecurityHeadersForEnv,
  buildPwaHeaders,
  STAGING_PROJECT_REF,
  PROD_PROJECT_REF
};
