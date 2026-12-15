'use strict';

const crypto = require('node:crypto');

// Envio direto pelo Outlook corporativo é desabilitado no broker:
// regra de produto exige rascunho + abertura no Outlook + confirmação manual.
const DISABLED_BROKER_TOOLS = new Set([
  'microsoft:outlook.send_mail'
]);

// Toda escrita externa exposta pelo broker EXIGE aprovação de uso único
// consumida atomicamente no servidor antes de chamar Google/Microsoft.
const SENSITIVE_BROKER_TOOLS = new Set([
  'google:gmail.send_mail',
  'google:gmail.create_draft',
  'google:gcal.create_event',
  'microsoft:outlook.create_draft',
  'microsoft:outlook.create_event'
]);

// Escopos mínimos de leitura para conexão inicial (menor privilégio).
// Escrita exige consentimento incremental separado no momento da capacidade.
const PROVIDER_MIN_READ_SCOPES = {
  microsoft: [
    'openid',
    'profile',
    'email',
    'offline_access',
    'User.Read',
    'Mail.Read',
    'Calendars.Read',
    'Contacts.Read'
  ],
  google: [
    'openid',
    'email',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/gmail.readonly'
  ],
  github: [
    'read:user'
  ],
  meta: [
    'instagram_basic',
    'pages_show_list'
  ]
};

// Allowlist fechada de escopos OAuth no servidor (TODO provedor OAuth precisa estar aqui).
// Microsoft NÃO pede Mail.Send; GitHub leitura NÃO pede escopo amplo `repo`.
const PROVIDER_ALLOWED_SCOPES = {
  microsoft: [
    'openid',
    'profile',
    'email',
    'offline_access',
    'User.Read',
    'Mail.Read',
    'Calendars.Read',
    'Mail.ReadWrite',
    'Calendars.ReadWrite',
    'Contacts.Read'
  ],
  google: [
    'openid',
    'email',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.send'
  ],
  github: [
    'read:user',
    'public_repo'
  ],
  meta: [
    'instagram_basic',
    'pages_show_list'
  ]
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveAllowedOAuthScopes(provider, requestedScopes, { consentMode = 'initial', hasActiveConnection = false } = {}) {
  const cleanProvider = String(provider || '').toLowerCase();
  const allowed = PROVIDER_ALLOWED_SCOPES[cleanProvider];
  const minRead = PROVIDER_MIN_READ_SCOPES[cleanProvider];
  if (!allowed || !minRead) return { ok: false, status: 400, error: 'Provedor OAuth inválido.' };

  const isIncremental = consentMode === 'incremental';
  if (isIncremental && !hasActiveConnection) {
    return {
      ok: false,
      status: 403,
      error: 'Consentimento incremental exige uma conexão ativa em modo leitura primeiro.'
    };
  }

  // Menor privilégio: quando escopos não são informados, devolve APENAS leitura mínima (nunca a allowlist inteira).
  if (requestedScopes === undefined || requestedScopes === null || (Array.isArray(requestedScopes) && requestedScopes.length === 0)) {
    return { ok: true, scopes: [...minRead], consentMode: isIncremental ? 'incremental' : 'initial' };
  }
  if (!Array.isArray(requestedScopes)) {
    return { ok: false, status: 400, error: 'Lista de escopos inválida.' };
  }
  const allowedSet = new Set(allowed);
  const minReadSet = new Set(minRead);
  const cleanList = [];
  for (const s of requestedScopes) {
    const clean = String(s || '').trim();
    if (!clean || !allowedSet.has(clean)) {
      return { ok: false, status: 400, error: 'Escopo OAuth fora da allowlist do servidor.' };
    }
    // Primeiro consentimento RECUSA escopo de escrita mesmo quando chamado direto no broker
    if (!isIncremental && !minReadSet.has(clean)) {
      return {
        ok: false,
        status: 403,
        error: 'Escopo de escrita recusado no primeiro consentimento. Conecte primeiro em leitura mínima e solicite consentimento incremental separado.'
      };
    }
    if (!cleanList.includes(clean)) cleanList.push(clean);
  }
  return { ok: true, scopes: cleanList, consentMode: isIncremental ? 'incremental' : 'initial' };
}

function canonicalBrokerParams(provider, toolName, params = {}) {
  const key = `${String(provider || '').toLowerCase()}:${String(toolName || '')}`;
  const p = params && typeof params === 'object' ? params : {};

  if (key === 'google:gmail.send_mail' || key === 'google:gmail.create_draft' || key === 'microsoft:outlook.create_draft') {
    return {
      toEmail: String(p.toEmail || '').trim().toLowerCase(),
      subject: String(p.subject || '').trim(),
      body: String(p.body || '')
    };
  }
  if (key === 'google:gcal.create_event') {
    return {
      subject: String(p.subject || 'Compromisso').trim(),
      startIso: String(p.startIso || '').trim(),
      endIso: String(p.endIso || '').trim()
    };
  }
  if (key === 'microsoft:outlook.create_event') {
    return {
      subject: String(p.subject || 'Compromisso').trim(),
      startIso: String(p.startIso || '').trim(),
      endIso: String(p.endIso || '').trim(),
      timeZone: String(p.timeZone || 'America/Sao_Paulo').trim()
    };
  }
  if (toolName === 'oauth.revoke') {
    return {
      provider: String(p.provider || provider || '').trim().toLowerCase()
    };
  }
  return {};
}

function canonicalBrokerParamsHash(provider, toolName, params = {}) {
  const canonical = canonicalBrokerParams(provider, toolName, params);
  const payload = `${String(provider || '').toLowerCase()}|${String(toolName || '')}|${JSON.stringify(canonical)}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function isUnknownOutcomeError(err) {
  if (!err) return false;
  if (err.isUnknownOutcome === true) return true;
  const name = String(err.name || '');
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted') ||
    msg.includes('network')
  );
}

/**
 * Garante fail-closed e desfecho real no broker:
 * 1. Bloqueia ferramentas desabilitadas (ex.: microsoft:outlook.send_mail).
 * 2. Para escritas/ações sensíveis, consome atomicamente aprovação de uso único (status -> running + lease).
 * 3. Executa o provedor e finaliza o comando com o desfecho real:
 *    - completed (sucesso confirmado do provedor)
 *    - failed (erro definitivo do provedor)
 *    - unknown (timeout / perda de resposta — NUNCA consta como sucesso e NUNCA reabre a aprovação)
 */
async function authorizeAndRunBrokerTool({
  userId,
  provider,
  toolName,
  params = {},
  approvalId = '',
  consumeApproval,
  finalizeCommand,
  runProvider
}) {
  const cleanProvider = String(provider || '').toLowerCase();
  const cleanTool = String(toolName || '');
  const key = `${cleanProvider}:${cleanTool}`;

  if (DISABLED_BROKER_TOOLS.has(key)) {
    return {
      ok: false,
      status: 403,
      error: 'Ação desabilitada no servidor. Use o fluxo de rascunho e confirmação manual.'
    };
  }

  const requiresApproval = SENSITIVE_BROKER_TOOLS.has(key) || cleanTool === 'oauth.revoke';
  let leaseInfo = null;

  if (requiresApproval) {
    const cleanApprovalId = String(approvalId || '').trim();
    if (!cleanApprovalId || !UUID_RE.test(cleanApprovalId)) {
      return {
        ok: false,
        status: 403,
        error: 'Aprovação válida e não utilizada é obrigatória para esta ação.'
      };
    }
    if (typeof consumeApproval !== 'function') {
      return { ok: false, status: 500, error: 'Verificação de aprovação indisponível.' };
    }
    const paramsHash = canonicalBrokerParamsHash(cleanProvider, cleanTool, params);
    const consumed = await consumeApproval({
      userId,
      approvalId: cleanApprovalId,
      provider: cleanProvider,
      tool: cleanTool,
      paramsHash
    });
    if (!consumed || !consumed.ok) {
      return {
        ok: false,
        status: 403,
        error: 'Aprovação inválida, expirada, já utilizada ou incompatível com os parâmetros.'
      };
    }
    leaseInfo = { commandId: consumed.commandId, lease: consumed.lease };
  }

  try {
    const data = await runProvider(cleanProvider, cleanTool, params);
    let finalizeFailed = false;
    if (leaseInfo && typeof finalizeCommand === 'function') {
      try {
        const fin = await finalizeCommand({
          userId,
          commandId: leaseInfo.commandId,
          lease: leaseInfo.lease,
          outcome: 'completed'
        });
        if (!fin || !fin.ok) finalizeFailed = true;
      } catch {
        finalizeFailed = true;
      }
    }
    if (finalizeFailed) {
      return {
        ok: false,
        status: 502,
        outcome: 'unknown',
        finalizeFailed: true,
        providerSucceeded: true,
        error: 'Ação executada no provedor, mas falhou ao finalizar o registro de auditoria no servidor.',
        data
      };
    }
    return { ok: true, status: 200, outcome: 'completed', finalizeFailed: false, data };
  } catch (err) {
    const unknown = isUnknownOutcomeError(err);
    const outcome = unknown ? 'unknown' : 'failed';
    const safeMsg = unknown
      ? 'Resultado desconhecido (timeout ou falha de comunicação com o provedor).'
      : 'O provedor recusou ou falhou ao processar a solicitação.';

    let finalizeFailed = false;
    if (leaseInfo && typeof finalizeCommand === 'function') {
      try {
        const fin = await finalizeCommand({
          userId,
          commandId: leaseInfo.commandId,
          lease: leaseInfo.lease,
          outcome,
          errorMessage: safeMsg
        });
        if (!fin || !fin.ok) finalizeFailed = true;
      } catch {
        finalizeFailed = true;
      }
    }
    return {
      ok: false,
      status: unknown ? 504 : 502,
      outcome: finalizeFailed ? 'unknown' : outcome,
      finalizeFailed,
      error: finalizeFailed
        ? `${safeMsg} Além disso, falhou ao finalizar a auditoria no servidor.`
        : safeMsg
    };
  }
}

module.exports = {
  DISABLED_BROKER_TOOLS,
  SENSITIVE_BROKER_TOOLS,
  PROVIDER_MIN_READ_SCOPES,
  PROVIDER_ALLOWED_SCOPES,
  resolveAllowedOAuthScopes,
  canonicalBrokerParams,
  canonicalBrokerParamsHash,
  isUnknownOutcomeError,
  authorizeAndRunBrokerTool
};
