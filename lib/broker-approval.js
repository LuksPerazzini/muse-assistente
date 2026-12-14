'use strict';

const crypto = require('node:crypto');

// Envio direto pelo Outlook corporativo é desabilitado no broker:
// regra de produto exige rascunho + abertura no Outlook + confirmação manual.
const DISABLED_BROKER_TOOLS = new Set([
  'microsoft:outlook.send_mail'
]);

// Ferramentas sensíveis expostas pelo broker que EXIGEM aprovação de uso único
// consumida atomicamente no servidor antes de chamar Google/Microsoft.
const SENSITIVE_BROKER_TOOLS = new Set([
  'google:gmail.send_mail',
  'google:gcal.create_event',
  'microsoft:outlook.create_event'
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function canonicalBrokerParams(provider, toolName, params = {}) {
  const key = `${String(provider || '').toLowerCase()}:${String(toolName || '')}`;
  const p = params && typeof params === 'object' ? params : {};

  if (key === 'google:gmail.send_mail') {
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
  return {};
}

function canonicalBrokerParamsHash(provider, toolName, params = {}) {
  const canonical = canonicalBrokerParams(provider, toolName, params);
  const payload = `${String(provider || '').toLowerCase()}|${String(toolName || '')}|${JSON.stringify(canonical)}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Garante fail-closed no broker:
 * 1. Bloqueia ferramentas desabilitadas (ex.: microsoft:outlook.send_mail).
 * 2. Para ferramentas sensíveis, ignora qualquer flag do cliente (approved/status),
 *    recalcula o hash canônico dos parâmetros reais e consome atomicamente a aprovação
 *    de uso único no servidor ANTES de chamar o provedor.
 */
async function authorizeAndRunBrokerTool({
  userId,
  provider,
  toolName,
  params = {},
  approvalId = '',
  consumeApproval,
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

  if (SENSITIVE_BROKER_TOOLS.has(key)) {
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
  }

  const data = await runProvider(cleanProvider, cleanTool, params);
  return { ok: true, status: 200, data };
}

module.exports = {
  DISABLED_BROKER_TOOLS,
  SENSITIVE_BROKER_TOOLS,
  canonicalBrokerParams,
  canonicalBrokerParamsHash,
  authorizeAndRunBrokerTool
};
