'use strict';

const path = require('node:path');

const STAGING_PROJECT_REF = 'gzihhrnebuzvsbicqnyf';
const STAGING_SUPABASE_URL = 'https://gzihhrnebuzvsbicqnyf.supabase.co';
// Chave publishable pública do projeto descartável muse-staging-test (protegida por RLS + E2EE; nunca service_role)
const STAGING_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_iZBWTSEj7MybwQccf-PPjA_BR0RYQCi';
const PROD_PROJECT_REF = 'uvhcjjyphvcnprxxvwih';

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

function assertStagingSupabaseUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return { ok: false, error: 'URL Supabase de staging inválida.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'URL Supabase de staging exige HTTPS.' };
  }
  if (host.startsWith(`${PROD_PROJECT_REF}.`)) {
    return { ok: false, error: 'Bloqueado: perfil staging nunca pode apontar para o projeto de produção (muse-sync).' };
  }
  if (host !== `${STAGING_PROJECT_REF}.supabase.co`) {
    return { ok: false, error: `Bloqueado: perfil staging aceita apenas ${STAGING_PROJECT_REF}.supabase.co.` };
  }
  return { ok: true, url: clean };
}

/**
 * Gera 3 aprovações sintéticas seguras para testar Aprovar / Recusar / Pedir correção no PWA de staging.
 * Todos os parâmetros são fictícios (*.example.invalid) e o resumo corresponde exatamente às regras
 * de verifyApprovalSummaryMatchesParams (sem efeito externo real no runner de staging).
 */
function buildSyntheticStagingApprovals({ targetDeviceId = null, runTag = 'v1' } = {}) {
  const tag = String(runTag || 'v1').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'v1';
  return [
    {
      label: 'Teste 1 (Aprovar — Risco Médio)',
      tool: 'device.open_outlook_draft',
      params: {
        draftId: `staging-draft-${tag}`,
        toEmail: 'teste-staging@example.invalid',
        subject: '[STAGING] Rascunho sintético para testar Aprovar',
        body: 'Mensagem sintética de staging sem envio real.'
      },
      summary: `Abrir rascunho staging-draft-${tag} no Outlook para teste-staging@example.invalid — assunto: [STAGING] Rascunho sintético para testar Aprovar`,
      sourceChannel: 'desktop',
      targetDeviceId,
      idempotencyKey: `staging-synth-approve-${tag}`
    },
    {
      label: 'Teste 2 (Recusar — Risco Alto)',
      tool: 'gcal.create_event',
      params: {
        summary: '[STAGING] Evento sintético para testar Recusar',
        startIso: '2026-12-23T15:00:00-03:00',
        endIso: '2026-12-23T15:30:00-03:00'
      },
      summary: 'Criar evento [STAGING] Evento sintético para testar Recusar em 2026-12-23T15:00:00-03:00',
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
      summary: 'Delegar tarefa [STAGING] Tarefa sintética para testar Pedir correção para equipe-staging@example.invalid',
      sourceChannel: 'desktop',
      targetDeviceId,
      idempotencyKey: `staging-synth-revise-${tag}`
    }
  ];
}

module.exports = {
  STAGING_PROJECT_REF,
  STAGING_SUPABASE_URL,
  STAGING_SUPABASE_PUBLISHABLE_KEY,
  PROD_PROJECT_REF,
  isStagingProfileRequested,
  resolveProfilePaths,
  resolveDeviceKey,
  assertStagingSupabaseUrl,
  buildSyntheticStagingApprovals
};
