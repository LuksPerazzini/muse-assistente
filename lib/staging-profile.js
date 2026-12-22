'use strict';

const path = require('node:path');

const STAGING_PROJECT_REF = 'gzihhrnebuzvsbicqnyf';
const STAGING_SUPABASE_URL = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
// Chave publishable pública do projeto descartável muse-staging-test (protegida por RLS + E2EE; nunca service_role)
const STAGING_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
const PROD_PROJECT_REF = 'uvhcjjyphvcnprxxvwih';
const MIN_STAGING_E2EE_PASSPHRASE_LEN = 12;

function isStagingProfileRequested(argv = process.argv, env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const profileEnv = String((env && env.MUSE_PROFILE) || '').trim().toLowerCase();
  return args.includes('--staging') || profileEnv === 'staging';
}

function resolveProfilePaths(defaultUserDataDir, { isStaging = false } = {}) {
  const base = path.resolve(String(defaultUserDataDir || '.'));
  if (!isStaging) return base;
  return path.join(path.dirname(base), `${path.basename(base)}-staging`);
}

function resolveDeviceKey(baseKey, { isStaging = false } = {}) {
  const clean = String(baseKey || '').trim().slice(0, 100);
  if (!clean) return isStaging ? 'staging_pc_unknown' : 'pc_unknown';
  if (!isStaging) return clean;
  return clean.startsWith('staging_') ? clean.slice(0, 120) : `staging_${clean}`.slice(0, 120);
}

/**
 * Validação estrita de URL de staging:
 * - Exige origem exata https://gzihhrnebuzvsbicqnyf.supabase.co
 * - Proíbe userinfo (user:pass@), porta explícita, path não-vazio, query ou hash
 * - Bloqueia explicitamente o projeto de produção (uvhcjjyphvcnprxxvwih)
 */
function assertStagingSupabaseUrl(rawUrl) {
  const raw = String(rawUrl || '');
  if (!raw || raw !== raw.trim()) {
    return { ok: false, error: 'URL Supabase de staging inválida ou com espaços.' };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: 'URL Supabase de staging inválida.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'URL Supabase de staging exige HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URL Supabase de staging não pode conter userinfo (credenciais).' };
  }
  if (parsed.port || /:\d+/.test(raw.slice('https://'.length))) {
    return { ok: false, error: 'URL Supabase de staging não pode especificar porta.' };
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, error: 'URL Supabase de staging exige origem exata sem path, query ou hash.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host.startsWith(`${PROD_PROJECT_REF}.`)) {
    return { ok: false, error: 'Bloqueado: perfil staging nunca pode apontar para o projeto de produção (muse-sync).' };
  }
  if (host !== `${STAGING_PROJECT_REF}.supabase.co`) {
    return { ok: false, error: `Bloqueado: perfil staging aceita apenas origem exata ${STAGING_SUPABASE_URL}.` };
  }
  return { ok: true, url: STAGING_SUPABASE_URL };
}

function inspectJwtRole(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const payload = JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

/**
 * Recusa chaves privilegiadas (service_role, sb_secret_*, tokens GitHub) no perfil staging.
 */
function assertStagingPublishableKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key || key.length < 16) {
    return { ok: false, error: 'Chave pública Supabase de staging ausente ou inválida.' };
  }
  if (/^sb_secret_/i.test(key) || /service_role/i.test(key) || /^(ghp_|github_pat_)/i.test(key)) {
    return { ok: false, error: 'Bloqueado: chave privilegiada/secreta não é permitida no perfil staging.' };
  }
  const role = inspectJwtRole(key);
  if (role && role.toLowerCase() !== 'anon') {
    return { ok: false, error: `Bloqueado: JWT com role "${role}" não é permitido como chave pública no perfil staging.` };
  }
  return { ok: true, key };
}

/**
 * Valida frase E2EE de teste sem fazer trim silencioso (preserva espaços intencionais)
 * exigindo comprimento >= 12 E entropia mínima real (>= 8 caracteres distintos, >= 2 classes,
 * sem sequências triviais).
 */
function validateStagingPassphrase(passphrase) {
  const val = typeof passphrase === 'string' ? passphrase : '';
  if (val.length < MIN_STAGING_E2EE_PASSPHRASE_LEN) {
    return {
      ok: false,
      error: `Frase E2EE de teste deve ter pelo menos ${MIN_STAGING_E2EE_PASSPHRASE_LEN} caracteres (sem espaços removidos silenciosamente).`
    };
  }
  if (!/\S/.test(val)) {
    return { ok: false, error: 'Frase E2EE de teste não pode conter apenas espaços em branco.' };
  }
  const uniqueChars = new Set(val).size;
  if (uniqueChars < 8) {
    return { ok: false, error: 'Frase E2EE de teste muito repetitiva (exige pelo menos 8 caracteres distintos).' };
  }
  const classes = [
    /[a-z]/.test(val),
    /[A-Z]/.test(val),
    /[0-9]/.test(val),
    /[^a-zA-Z0-9]/.test(val)
  ].filter(Boolean).length;
  if (classes < 2) {
    return { ok: false, error: 'Frase E2EE de teste precisa combinar ao menos 2 classes de caracteres (letras, números ou símbolos).' };
  }
  if (/(12345678|abcdefgh|qwertyui|password|senhateste)/i.test(val)) {
    return { ok: false, error: 'Frase E2EE de teste contém sequência trivial previsível; escolha uma frase mais forte.' };
  }
  return { ok: true };
}

/**
 * Gera 3 aprovações sintéticas seguras para testar Aprovar / Recusar / Pedir correção no PWA de staging.
 * Todos os parâmetros são fictícios (*.example.invalid) e o resumo corresponde exatamente às regras
 * de verifyApprovalSummaryMatchesParams (sem efeito externo real no runner de staging).
 */
function buildSyntheticStagingApprovals({ targetDeviceId = null, runTag = 'v1' } = {}) {
  const { TOOL_REGISTRY } = require('./command-engine.js');
  const tag = String(runTag || 'v1').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'v1';
  const items = [
    {
      label: 'Teste 1 (Aprovar — Risco Médio)',
      tool: 'device.open_outlook_draft',
      params: {
        draftId: `staging-draft-${tag}`,
        toEmail: 'teste-staging@example.invalid',
        subject: '[STAGING] Rascunho sintético para testar Aprovar',
        body: 'Mensagem sintética de staging sem envio real.'
      },
      sourceChannel: 'desktop',
      targetDeviceId,
      idempotencyKey: `staging-synth-approve-${tag}`
    },
    {
      label: 'Teste 2 (Recusar — Risco Alto)',
      tool: 'gcal.create_event',
      params: {
        title: '[STAGING] Evento sintético para testar Recusar',
        startIso: '2026-12-23T15:00:00-03:00',
        endIso: '2026-12-23T15:30:00-03:00'
      },
      sourceChannel: 'desktop',
      targetDeviceId,
      idempotencyKey: `staging-synth-reject-${tag}`
    },
    {
      label: 'Teste 3 (Pedir correção — Risco Médio)',
      tool: 'tasks.delegate',
      params: {
        title: '[STAGING] Tarefa sintética para testar Pedir correção',
        toEmail: 'equipe-staging@example.invalid'
      },
      sourceChannel: 'desktop',
      targetDeviceId,
      idempotencyKey: `staging-synth-revise-${tag}`
    }
  ];
  return items.map((item) => ({
    ...item,
    summary: TOOL_REGISTRY[item.tool].summarize(item.params)
  }));
}

module.exports = {
  STAGING_PROJECT_REF,
  STAGING_SUPABASE_URL,
  STAGING_SUPABASE_PUBLISHABLE_KEY,
  PROD_PROJECT_REF,
  MIN_STAGING_E2EE_PASSPHRASE_LEN,
  isStagingProfileRequested,
  resolveProfilePaths,
  resolveDeviceKey,
  assertStagingSupabaseUrl,
  assertStagingPublishableKey,
  validateStagingPassphrase,
  buildSyntheticStagingApprovals
};
