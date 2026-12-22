'use strict';

const STAGING_PROJECT_REF = 'gzihhrnebuzvsbicqnyf';
const PROD_PROJECT_REF = 'uvhcjjyphvcnprxxvwih';

function buildPwaHeaders(env = 'staging') {
  const mode = String(env || '').trim().toLowerCase();
  if (mode !== 'staging' && mode !== 'production') {
    throw new Error(`Ambiente inválido para _headers: "${env}" (use "staging" ou "production").`);
  }
  const ref = mode === 'staging' ? STAGING_PROJECT_REF : PROD_PROJECT_REF;
  const connectSrc = `https://${ref}.supabase.co`;
  return [
    '/*',
    `  Content-Security-Policy: default-src 'self'; connect-src 'self' ${connectSrc}; img-src 'self' data:; style-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';`,
    '  X-Content-Type-Options: nosniff',
    '  X-Frame-Options: DENY',
    '  Referrer-Policy: no-referrer',
    '  Permissions-Policy: geolocation=(), camera=()',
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
  const env = process.argv[2] || 'staging';
  process.stdout.write(buildPwaHeaders(env));
}

module.exports = {
  buildPwaHeaders,
  STAGING_PROJECT_REF,
  PROD_PROJECT_REF
};
