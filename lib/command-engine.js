'use strict';

const crypto = require('node:crypto');
const { getConnector } = require('./connector-registry.js');
const { maskSensitiveText } = require('./event-bus.js');

const COMMAND_STATUSES = new Set([
  'pending',
  'awaiting_approval',
  'approved',
  'running',
  'completed',
  'failed',
  'rejected',
  'expired',
  'unknown'
]);

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'rejected', 'expired', 'unknown']);

const ALLOWED_TRANSITIONS = {
  pending: new Set(['running', 'expired', 'failed']),
  awaiting_approval: new Set(['approved', 'rejected', 'expired']),
  approved: new Set(['running', 'expired', 'failed']),
  running: new Set(['completed', 'failed', 'unknown']),
  completed: new Set(),
  failed: new Set(),
  rejected: new Set(),
  expired: new Set(),
  unknown: new Set()
};

const VALID_CHANNELS = new Set(['desktop', 'whatsapp', 'telegram', 'pwa', 'system']);

const SENSITIVE_META_KEY_RE = /(token|secret|password|passwd|pin|apikey|api_key|auth|cookie|credential|private|recovery|e2ee|cipher|body|content)/i;

// T8.3: allowlist fechada de campos permitidos por operação aprovável.
// Qualquer campo extra desconhecido é recusado (nunca ignorado) tanto no submit quanto antes do executor.
const APPROVABLE_FIELD_SCHEMAS = Object.freeze({
  'gmail.send_mail': Object.freeze({ allowedKeys: Object.freeze(['toEmail', 'subject', 'body']) }),
  'gmail.create_draft': Object.freeze({ allowedKeys: Object.freeze(['toEmail', 'subject', 'body']) }),
  'outlook.create_draft': Object.freeze({ allowedKeys: Object.freeze(['toEmail', 'subject', 'body']) }),
  'email.send_draft': Object.freeze({ allowedKeys: Object.freeze(['draftId', 'toEmail', 'subject']) }),
  'gcal.create_event': Object.freeze({ allowedKeys: Object.freeze(['subject', 'title', 'startIso', 'endIso', 'location', 'description']) }),
  'outlook.create_event': Object.freeze({ allowedKeys: Object.freeze(['subject', 'title', 'startIso', 'endIso', 'location', 'description']) }),
  'tasks.delegate': Object.freeze({ allowedKeys: Object.freeze(['toEmail', 'title', 'dueDate', 'notes']) }),
  'device.request_file': Object.freeze({ allowedKeys: Object.freeze(['docId', 'docName']) }),
  'device.open_outlook_draft': Object.freeze({ allowedKeys: Object.freeze(['draftId', 'toEmail', 'subject', 'body']) }),
  'oauth.revoke': Object.freeze({ allowedKeys: Object.freeze(['provider']) }),
  'tasks.bulk_apply': Object.freeze({ allowedKeys: Object.freeze(['actions']) }),
  'connector.execute_write': Object.freeze({ allowedKeys: Object.freeze(['connectorId', 'toolName', 'toolParams']) }),
  'credentials.rotate': Object.freeze({ allowedKeys: Object.freeze([]) })
});

function validateStrictApprovableParams(tool, params) {
  const spec = TOOL_REGISTRY[tool];
  if (!spec) {
    return { ok: false, error: `Ferramenta desconhecida ou não permitida: ${tool}` };
  }
  if (!spec.requiresApproval) {
    return spec.validate(params);
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false, error: 'Parâmetros da ação aprovável devem ser um objeto válido.' };
  }
  const schema = APPROVABLE_FIELD_SCHEMAS[tool];
  if (!schema) {
    return { ok: false, error: `Ferramenta aprovável "${tool}" sem schema de campos permitido (fail-closed).` };
  }
  const allowed = new Set(schema.allowedKeys);
  const extraKeys = Object.keys(params).filter((k) => !allowed.has(k));
  if (extraKeys.length > 0) {
    return {
      ok: false,
      extraFields: extraKeys,
      error: `Campo(s) extra(s) desconhecido(s) recusado(s) em "${tool}": ${extraKeys.join(', ')}.`
    };
  }
  const baseCheck = spec.validate(params);
  if (!baseCheck || !baseCheck.ok) {
    return { ok: false, error: (baseCheck && baseCheck.error) || 'Parâmetros inválidos.' };
  }
  // Copia apenas os campos allowlisted para o executor
  const cleanParams = {};
  for (const k of schema.allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(params, k)) {
      cleanParams[k] = params[k];
    }
  }
  return { ok: true, cleanParams };
}

const TOOL_REGISTRY = {
  'connector.execute_write': {
    description: 'Executar ação de escrita externa em conector do framework (exige aprovação)',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 30 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.connectorId !== 'string' || !params.connectorId.trim()) {
        return { ok: false, error: 'connectorId obrigatório.' };
      }
      if (typeof params.toolName !== 'string' || !params.toolName.trim()) {
        return { ok: false, error: 'toolName obrigatório.' };
      }
      if (!params.toolParams || typeof params.toolParams !== 'object' || Array.isArray(params.toolParams)) {
        return { ok: false, error: 'toolParams deve ser um objeto válido.' };
      }
      const conn = getConnector(String(params.connectorId).trim().toLowerCase());
      if (!conn) {
        return { ok: false, error: `Conector desconhecido ou não registrado: ${params.connectorId}` };
      }
      const writeSpec = conn.writeTools && conn.writeTools[params.toolName.trim()];
      if (!writeSpec || writeSpec.approvalLevel !== 'required') {
        return { ok: false, error: `Ferramenta não é uma escrita válida com aprovação obrigatória: ${params.toolName}` };
      }
      return { ok: true };
    },
    summarize(params) {
      const cid = String((params && params.connectorId) || 'conector').slice(0, 40);
      const tn = String((params && params.toolName) || 'ação').slice(0, 60);
      const tp = (params && params.toolParams && typeof params.toolParams === 'object' && !Array.isArray(params.toolParams))
        ? params.toolParams
        : {};
      const secretKeyRe = /(token|secret|password|passwd|pin|apikey|api_key|auth|cookie|credential|private|recovery|e2ee|cipher)/i;
      const entries = Object.entries(tp);
      const parts = [];
      for (const [k, v] of entries.slice(0, 8)) {
        if (secretKeyRe.test(k)) {
          parts.push(`${k}=[oculto]`);
        } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          parts.push(`${k}=${maskSensitiveText(String(v)).slice(0, 80)}`);
        } else if (v && typeof v === 'object') {
          parts.push(`${k}=${maskSensitiveText(JSON.stringify(v)).slice(0, 60)}`);
        }
      }
      if (entries.length > 8) {
        parts.push(`+${entries.length - 8} campo(s)`);
      }
      const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
      return `Executar escrita "${tn}" no conector ${cid}${detail}`;
    }
  },
  'tasks.bulk_apply': {
    description: 'Aplicar ações destrutivas ou em lote nas tarefas',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 30 * 60 * 1000,
    validate(params) {
      if (!params || !Array.isArray(params.actions) || params.actions.length === 0) {
        return { ok: false, error: 'Lista de ações de tarefas inválida ou vazia.' };
      }
      if (params.actions.length > 50) {
        return { ok: false, error: 'Limite máximo de 50 ações por comando.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const count = Array.isArray(params && params.actions) ? params.actions.length : 0;
      const ops = Array.from(new Set((params.actions || []).map((a) => String(a && a.op || 'op')))).join(', ');
      return `Aplicar ${count} ação(ões) em tarefas (${ops})`;
    }
  },
  'email.confirm_sent': {
    description: 'Confirmar envio manual de rascunho de e-mail',
    riskLevel: 'low',
    requiresApproval: false,
    ttlMs: 24 * 60 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.draftId !== 'string' || !params.draftId.trim()) {
        return { ok: false, error: 'draftId obrigatório.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const subj = String((params && params.subject) || 'sem assunto').slice(0, 60);
      return `Confirmar envio do e-mail "${subj}"`;
    }
  },
  'email.send_draft': {
    description: 'Enviar e-mail via conector de correio',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 24 * 60 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.draftId !== 'string' || !params.draftId.trim()) {
        return { ok: false, error: 'draftId obrigatório.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const id = String((params && params.draftId) || '').trim().slice(0, 60);
      const to = String((params && params.toEmail) || '').trim().slice(0, 80);
      const subj = String((params && params.subject) || '').trim().slice(0, 80);
      const parts = [`Enviar rascunho de e-mail | Rascunho: ${id || '(ausente)'}`];
      if (to) parts.push(`Para: ${to}`);
      if (subj) parts.push(`Assunto: ${subj}`);
      return parts.join(' | ');
    }
  },
  'tasks.delegate': {
    description: 'Delegar tarefa para colega do setor',
    riskLevel: 'medium',
    requiresApproval: true,
    ttlMs: 24 * 60 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.toEmail !== 'string' || !params.toEmail.includes('@')) {
        return { ok: false, error: 'E-mail do destinatário inválido.' };
      }
      if (typeof params.title !== 'string' || !params.title.trim()) {
        return { ok: false, error: 'Título da tarefa obrigatório.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const parts = [
        `Delegar tarefa "${String(params.title || '').trim().slice(0, 80)}" para ${String(params.toEmail || '').trim().slice(0, 80)}`
      ];
      if (params.dueDate) parts.push(`Prazo: ${String(params.dueDate).trim().slice(0, 40)}`);
      if (params.notes) parts.push(`Notas: ${String(params.notes).replace(/\s+/g, ' ').trim().slice(0, 120)}`);
      return parts.join(' | ');
    }
  },
  'device.get_status': {
    description: 'Consultar status online/offline e capacidades do PC',
    riskLevel: 'low',
    requiresApproval: false,
    ttlMs: 5 * 60 * 1000,
    validate() {
      return { ok: true };
    },
    summarize() {
      return 'Consultar status do PC';
    }
  },
  'device.search_docs': {
    description: 'Buscar documento na lista de Docs registrados do Muse',
    riskLevel: 'low',
    requiresApproval: false,
    ttlMs: 5 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.query !== 'string' || !params.query.trim()) {
        return { ok: false, error: 'Termo de busca (query) obrigatório.' };
      }
      if (params.query.length > 120) return { ok: false, error: 'Termo de busca muito longo.' };
      return { ok: true };
    },
    summarize(params) {
      return `Buscar documento "${String(params.query).slice(0, 60)}" nos Docs do PC`;
    }
  },
  'pwa.instruction': {
    description: 'Registrar instrução remota enviada pelo PWA para o agente desktop (não-destrutiva)',
    riskLevel: 'low',
    requiresApproval: false,
    ttlMs: 24 * 60 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.instruction !== 'string' || params.instruction.trim().length < 2) {
        return { ok: false, error: 'Instrução remota inválida.' };
      }
      return { ok: true };
    },
    summarize(params) {
      return `Instrução remota PWA: ${String((params && params.instruction) || '').slice(0, 100)}`;
    }
  },
  'pwa.request_revision': {
    description: 'Registrar pedido de correção vinculado a uma aprovação recusada no PWA',
    riskLevel: 'low',
    requiresApproval: false,
    ttlMs: 24 * 60 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.approvalId !== 'string' || typeof params.note !== 'string' || params.note.trim().length < 3) {
        return { ok: false, error: 'Pedido de revisão exige approvalId e nota.' };
      }
      return { ok: true };
    },
    summarize(params) {
      return `Pedido de correção PWA: ${String((params && params.note) || '').slice(0, 100)}`;
    }
  },
  'device.request_file': {
    description: 'Solicitar envio cifrado (MUSEF1) de documento registrado no PC',
    riskLevel: 'medium',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      const hasId = params && typeof params.docId === 'string' && params.docId.trim().length > 0;
      const hasName = params && typeof params.docName === 'string' && params.docName.trim().length > 0;
      if (!hasId && !hasName) {
        return { ok: false, error: 'Informe docId ou docName de um documento registrado.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const id = String((params && params.docId) || '').trim().slice(0, 80);
      const name = String((params && params.docName) || '').trim().slice(0, 80);
      const parts = ['Enviar arquivo do PC'];
      if (name) parts.push(`Arquivo: ${name}`);
      if (id) parts.push(`ID: ${id}`);
      return parts.join(' | ');
    }
  },
  'device.open_outlook_draft': {
    description: 'Abrir rascunho no Outlook Desktop local',
    riskLevel: 'medium',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.draftId !== 'string' || !params.draftId.trim()) {
        return { ok: false, error: 'draftId obrigatório.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const parts = [`Abrir rascunho no Outlook Desktop | Rascunho: ${String(params.draftId || '').trim().slice(0, 60)}`];
      if (params.toEmail) parts.push(`Para: ${String(params.toEmail).trim().slice(0, 80)}`);
      if (params.subject) parts.push(`Assunto: ${String(params.subject).trim().slice(0, 80)}`);
      if (params.body) parts.push(`Corpo: ${String(params.body).replace(/\s+/g, ' ').trim().slice(0, 120)}`);
      return parts.join(' | ');
    }
  },
  'credentials.rotate': {
    description: 'Rotacionar chaves de sincronização/E2EE',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate() {
      return { ok: true };
    },
    summarize() {
      return 'Rotacionar chaves de sincronização e recifrar dados na nuvem';
    }
  },
  'gmail.send_mail': {
    description: 'Enviar e-mail pelo Gmail pessoal (exige aprovação de uso único no servidor)',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.toEmail !== 'string' || !params.toEmail.includes('@')) {
        return { ok: false, error: 'Destinatário inválido.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const to = String(params.toEmail || '').trim().slice(0, 80);
      const subj = String(params.subject || 'sem assunto').trim().slice(0, 80);
      const body = String(params.body || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      return `Enviar Gmail | Para: ${to} | Assunto: ${subj} | Corpo: ${body || '(vazio)'}`;
    }
  },
  'gmail.create_draft': {
    description: 'Criar rascunho no Gmail pessoal (exige aprovação no servidor)',
    riskLevel: 'medium',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      if (!params || typeof params !== 'object') return { ok: false, error: 'Parâmetros inválidos.' };
      return { ok: true };
    },
    summarize(params) {
      const to = String(params.toEmail || '(sem destinatário)').trim().slice(0, 80);
      const subj = String(params.subject || 'sem assunto').trim().slice(0, 80);
      const body = String(params.body || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return `Rascunho Gmail | Para: ${to} | Assunto: ${subj} | Corpo: ${body || '(vazio)'}`;
    }
  },
  'outlook.create_draft': {
    description: 'Criar rascunho no Outlook 365 (exige aprovação no servidor)',
    riskLevel: 'medium',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      if (!params || typeof params !== 'object') return { ok: false, error: 'Parâmetros inválidos.' };
      return { ok: true };
    },
    summarize(params) {
      const to = String(params.toEmail || '(sem destinatário)').trim().slice(0, 80);
      const subj = String(params.subject || 'sem assunto').trim().slice(0, 80);
      const body = String(params.body || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return `Rascunho Outlook | Para: ${to} | Assunto: ${subj} | Corpo: ${body || '(vazio)'}`;
    }
  },
  'gcal.create_event': {
    description: 'Criar evento no Google Calendar (exige aprovação no servidor)',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.startIso !== 'string' || !params.startIso.trim()) {
        return { ok: false, error: 'Data/hora de início obrigatória.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const title = String(params.subject || params.title || 'Compromisso').trim().slice(0, 80);
      const start = String(params.startIso || '').trim().slice(0, 40);
      const end = String(params.endIso || '').trim().slice(0, 40);
      const loc = String(params.location || '').trim().slice(0, 80);
      const desc = String(params.description || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const parts = [`Evento Google Calendar | Título: ${title} | Início: ${start}`];
      if (params.subject && params.title && params.subject !== params.title) parts.push(`Subtítulo: ${String(params.title).trim().slice(0, 80)}`);
      if (end) parts.push(`Fim: ${end}`);
      if (loc) parts.push(`Local: ${loc}`);
      if (desc) parts.push(`Descrição: ${desc}`);
      return parts.join(' | ');
    }
  },
  'outlook.create_event': {
    description: 'Criar evento no Outlook 365 (exige aprovação no servidor)',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 15 * 60 * 1000,
    validate(params) {
      if (!params || typeof params.startIso !== 'string' || !params.startIso.trim()) {
        return { ok: false, error: 'Data/hora de início obrigatória.' };
      }
      return { ok: true };
    },
    summarize(params) {
      const title = String(params.subject || params.title || 'Compromisso').trim().slice(0, 80);
      const start = String(params.startIso || '').trim().slice(0, 40);
      const end = String(params.endIso || '').trim().slice(0, 40);
      const loc = String(params.location || '').trim().slice(0, 80);
      const desc = String(params.description || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const parts = [`Evento Outlook 365 | Título: ${title} | Início: ${start}`];
      if (params.subject && params.title && params.subject !== params.title) parts.push(`Subtítulo: ${String(params.title).trim().slice(0, 80)}`);
      if (end) parts.push(`Fim: ${end}`);
      if (loc) parts.push(`Local: ${loc}`);
      if (desc) parts.push(`Descrição: ${desc}`);
      return parts.join(' | ');
    }
  },
  'oauth.revoke': {
    description: 'Revogar conexão e tokens OAuth de um provedor',
    riskLevel: 'high',
    requiresApproval: true,
    ttlMs: 10 * 60 * 1000,
    validate(params) {
      const p = String((params && params.provider) || '').toLowerCase();
      if (!['microsoft', 'google', 'github', 'meta'].includes(p)) {
        return { ok: false, error: 'Provedor OAuth inválido.' };
      }
      return { ok: true };
    },
    summarize(params) {
      return `Revogar conexão OAuth | Provedor: ${String(params.provider || '').toLowerCase()}`;
    }
  }
};

function buildCanonicalSummary(tool, params = {}) {
  const spec = TOOL_REGISTRY[tool];
  if (!spec || typeof spec.summarize !== 'function') {
    return `Ação ${String(tool || 'desconhecida')}`;
  }
  return String(spec.summarize(params || {})).slice(0, 2000);
}

function deriveApprovalDisplaySummary(command) {
  if (!command || !command.tool || !command.params || typeof command.params !== 'object') {
    return '⚠️ Parâmetros indisponíveis — não aprove sem verificar.';
  }
  return buildCanonicalSummary(command.tool, command.params);
}

function sanitizeAuditMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SENSITIVE_META_KEY_RE.test(k)) {
      clean[k] = '[REDACTED]';
      continue;
    }
    if (typeof v === 'string') {
      clean[k] = v.slice(0, 200);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    } else if (Array.isArray(v)) {
      clean[k] = { count: v.length };
    } else if (typeof v === 'object') {
      clean[k] = sanitizeAuditMetadata(v);
    }
  }
  return clean;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function computeParamsHash(params = {}) {
  return crypto.createHash('sha256').update(stableStringify(params || {}), 'utf8').digest('hex');
}

function computeIdempotencyKey({ tool, params = {}, bucketKey = '' }) {
  const payload = `${String(tool || '')}|${String(bucketKey || '')}|${stableStringify(params)}`;
  return `idem_${crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32)}`;
}

function canTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  return Boolean(allowed && allowed.has(toStatus));
}

function isExpired(isoDate, nowMs = Date.now()) {
  if (!isoDate) return false;
  const t = Date.parse(isoDate);
  return Number.isFinite(t) && t <= nowMs;
}

class CommandEngine {
  constructor(provider, { handlers = {}, now = () => Date.now() } = {}) {
    if (!provider) throw new Error('HubProvider obrigatório para CommandEngine');
    this.provider = provider;
    this.handlers = { ...handlers };
    this.now = now;
  }

  registerHandler(tool, fn, { allowOverwrite = false } = {}) {
    if (!TOOL_REGISTRY[tool]) throw new Error(`Ferramenta não registrada: ${tool}`);
    if (typeof fn !== 'function') throw new Error('Handler deve ser função');
    if (Object.prototype.hasOwnProperty.call(this.handlers, tool) && !allowOverwrite) {
      throw new Error(`Handler já registrado para "${tool}"; sobrescrita silenciosa bloqueada (passe { allowOverwrite: true } explicitamente).`);
    }
    this.handlers[tool] = fn;
  }

  async submitCommand({
    tool,
    params = {},
    paramsHash = '',
    provider = null,
    sourceChannel = 'desktop',
    targetDeviceId = null,
    idempotencyKey = '',
    summary = '',
    forceApproval = false
  }) {
    const spec = TOOL_REGISTRY[tool];
    if (!spec) {
      return { ok: false, error: `Ferramenta desconhecida ou não permitida: ${tool}` };
    }
    const channel = VALID_CHANNELS.has(sourceChannel) ? sourceChannel : 'desktop';
    const validation = validateStrictApprovableParams(tool, params);
    if (!validation.ok) {
      return { ok: false, error: validation.error || 'Parâmetros inválidos.' };
    }

    const idemKey = String(idempotencyKey || '').trim() || computeIdempotencyKey({ tool, params });
    const finalParamsHash = String(paramsHash || '').trim() || computeParamsHash(params);
    const nowMs = this.now();
    const expiresAt = new Date(nowMs + spec.ttlMs).toISOString();
    const needsApproval = Boolean(spec.requiresApproval || forceApproval);
    const canonicalSummary = buildCanonicalSummary(tool, params);
    // Resumo livre divergente dos parâmetros reais é recusado (item 7)
    if (typeof summary === 'string' && summary.trim() && summary.trim() !== canonicalSummary) {
      return { ok: false, error: 'Resumo da aprovação diverge dos parâmetros reais.' };
    }
    const finalSummary = canonicalSummary;

    // Fluxo atômico via RPC/provider.submitCommand (nunca aceita status vindo do cliente)
    const created = await this.provider.submitCommand({
      tool,
      params,
      paramsHash: finalParamsHash,
      provider,
      summary: finalSummary,
      sourceChannel: channel,
      targetDeviceId,
      idempotencyKey: idemKey,
      expiresAt,
      requiresApproval: needsApproval,
      riskLevel: spec.riskLevel,
      forceApproval: Boolean(forceApproval)
    });

    if (!created || !created.ok) {
      return { ok: false, error: (created && created.error) || 'Falha ao criar comando no Hub.', schemaPending: Boolean(created && created.schemaPending) };
    }

    if (created.deduplicated) {
      return { ok: true, deduplicated: true, command: created.command };
    }

    if (needsApproval && created.command) {
      await this.provider.createNotification({
        kind: 'approval_needed',
        title: 'Aprovação pendente',
        body: finalSummary,
        relatedCommandId: created.command.id
      }).catch(() => {});
    }

    return { ok: true, deduplicated: false, command: created.command, approval: created.approval || null };
  }

  async decideApproval(approvalId, decision, { channel = 'desktop', executeIfApproved = true } = {}) {
    if (!['approved', 'rejected'].includes(decision)) {
      return { ok: false, error: 'Decisão inválida (use approved ou rejected).' };
    }
    const safeChannel = VALID_CHANNELS.has(channel) ? channel : 'desktop';
    const updApp = await this.provider.decideApproval(approvalId, decision, { channel: safeChannel });
    if (!updApp || !updApp.ok) {
      return {
        ok: false,
        expired: Boolean(updApp && updApp.expired),
        conflict: Boolean(updApp && updApp.conflict),
        error: (updApp && updApp.error) || 'Não foi possível atualizar aprovação.'
      };
    }

    const approval = updApp.approval;
    if (decision === 'approved' && executeIfApproved && approval && approval.commandId) {
      const execRes = await this.executeCommand(approval.commandId, { channel: safeChannel });
      return { ok: execRes.ok, decision, approval, execution: execRes, error: execRes.error };
    }

    return { ok: true, decision, approval };
  }

  async executeCommand(commandId, { channel = 'desktop', expectedParamsHash = null, deviceId = null } = {}) {
    const safeChannel = VALID_CHANNELS.has(channel) ? channel : 'desktop';
    const current = await this.provider.getCommandById(commandId);
    if (!current) return { ok: false, error: 'Comando não encontrado.' };

    if (TERMINAL_STATUSES.has(current.status)) {
      return {
        ok: current.status === 'completed',
        alreadyExecuted: true,
        command: current,
        error: current.status === 'completed' ? undefined : `Comando já está em estado terminal (${current.status}).`
      };
    }
    if (current.status === 'awaiting_approval') {
      return { ok: false, error: 'Comando aguardando aprovação humana.' };
    }

    const handler = this.handlers[current.tool];
    if (!handler) {
      return { ok: false, error: `Nenhum executor local registrado para ${current.tool}.` };
    }

    const spec = TOOL_REGISTRY[current.tool];
    const requiresStrictApproval = Boolean(spec && spec.requiresApproval);

    // T8.3: para operações aprovadas/aprováveis, exige cobertura completa de schema, hash e resumo ANTES do claim/executor.
    let validatedCleanParams = current.params;
    if (requiresStrictApproval) {
      if (!current.paramsHash || String(current.paramsHash).trim().length < 32) {
        return {
          ok: false,
          conflict: true,
          error: 'Integridade recusada: payload legado sem params_hash completo não pode executar ação aprovável.'
        };
      }
      const strictCheck = validateStrictApprovableParams(current.tool, current.params);
      if (!strictCheck.ok) {
        return {
          ok: false,
          conflict: true,
          error: `Integridade recusada antes do executor: ${strictCheck.error}`
        };
      }
      validatedCleanParams = strictCheck.cleanParams;
      if (typeof current.summary === 'string' && current.summary.trim()) {
        const expectedSummary = buildCanonicalSummary(current.tool, validatedCleanParams);
        if (current.summary.trim() !== expectedSummary) {
          return {
            ok: false,
            conflict: true,
            error: 'Integridade recusada antes do executor: resumo aprovado diverge dos parâmetros reais.'
          };
        }
      }
    }

    // Recalcula e vincula params_hash contra os parâmetros decifrados ANTES do claim
    let claimParamsHash = expectedParamsHash;
    if (current.paramsHash && current.params && typeof current.params === 'object') {
      const recomputedHash = computeParamsHash(current.params);
      if (recomputedHash !== current.paramsHash) {
        return {
          ok: false,
          conflict: true,
          error: 'Integridade recusada: params_hash recalculado diverge dos parâmetros registrados/aprovados.'
        };
      }
      if (expectedParamsHash && recomputedHash !== expectedParamsHash) {
        return {
          ok: false,
          conflict: true,
          error: 'Integridade recusada: params_hash diverge do hash esperado na aprovação.'
        };
      }
      if (!claimParamsHash) claimParamsHash = recomputedHash;
    }

    // Claim atômico com compare-and-swap + geração de execution_lease + identidade do dispositivo
    const claim = await this.provider.claimCommand(commandId, {
      channel: safeChannel,
      expectedParamsHash: claimParamsHash,
      deviceId
    });
    if (!claim || !claim.ok) {
      return {
        ok: false,
        expired: Boolean(claim && claim.expired),
        unknown: Boolean(claim && claim.unknown),
        conflict: Boolean(claim && claim.conflict),
        error: (claim && claim.error) || 'Comando indisponível para execução.'
      };
    }

    const cmd = claim.command || current;
    const lease = claim.lease;

    // Renovação periódica de lease enquanto o handler longo executa — falha de renew NÃO é ignorada!
    // Nota de contrato: AbortSignal é cooperativo; não garante abortar efeito externo já iniciado,
    // mas garante que ao retornar o comando seja finalizado como 'unknown' (nunca 'completed').
    let leaseTimer = null;
    let leaseLost = false;
    let leaseLostReason = '';
    const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    if (deviceId && typeof this.provider.renewCommandLease === 'function') {
      const intervalMs = Math.max(20, Number(this.leaseRenewIntervalMs || 120_000));
      leaseTimer = setInterval(() => {
        this.provider.renewCommandLease(cmd.id, lease, { channel: safeChannel, deviceId })
          .then((res) => {
            if (!res || !res.ok) {
              leaseLost = true;
              leaseLostReason = (res && res.error) || 'Falha ao renovar lease durante execução.';
              if (abortCtrl && !abortCtrl.signal.aborted) abortCtrl.abort();
              if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
            }
          })
          .catch((err) => {
            leaseLost = true;
            leaseLostReason = String((err && err.message) || 'Erro de rede ao renovar lease.');
            if (abortCtrl && !abortCtrl.signal.aborted) abortCtrl.abort();
            if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
          });
      }, intervalMs);
      if (typeof leaseTimer.unref === 'function') leaseTimer.unref();
    }

    const resolveLatestCommand = async () => {
      try {
        const latest = await this.provider.getCommandById(cmd.id);
        if (latest) return latest;
      } catch {}
      return cmd;
    };

    // Unifica todos os retornos pós-claim: se finishCommand falhar/conflitar/lançar erro,
    // retorna persisted=false e o último status real conhecido do provider (NUNCA status sintético).
    const finalizeAndReturn = async (targetStatus, { result = null, errorMessage = null, extra = {} } = {}) => {
      let finished = null;
      try {
        finished = await this.provider.finishCommand(cmd.id, lease, {
          status: targetStatus,
          result,
          errorMessage,
          channel: safeChannel,
          deviceId
        });
      } catch (finErr) {
        finished = { ok: false, error: String((finErr && finErr.message) || 'Erro ao finalizar comando.') };
      }
      const persisted = Boolean(finished && finished.ok);
      const finalCmd = persisted && finished.command ? finished.command : await resolveLatestCommand();
      const baseErr = errorMessage || (finished && finished.error) || `Falha ao persistir ${targetStatus}.`;
      return {
        ok: persisted && targetStatus === 'completed',
        persisted,
        unknown: persisted ? finalCmd.status === 'unknown' : false,
        command: finalCmd,
        ...(result !== null ? { result } : {}),
        ...(persisted && targetStatus === 'completed'
          ? {}
          : { error: persisted ? baseErr : `${baseErr} (falha ao persistir ${targetStatus}; status atual: ${finalCmd.status})` }),
        ...extra
      };
    };

    try {
      if (requiresStrictApproval) {
        if (!cmd.paramsHash || String(cmd.paramsHash).trim().length < 32) {
          const failMsg = 'Integridade recusada pós-claim: payload legado sem params_hash completo.';
          return await finalizeAndReturn('failed', { errorMessage: failMsg, extra: { conflict: true } });
        }
        const postStrict = validateStrictApprovableParams(cmd.tool, cmd.params);
        if (!postStrict.ok) {
          const failMsg = `Integridade recusada pós-claim: ${postStrict.error}`;
          return await finalizeAndReturn('failed', { errorMessage: failMsg, extra: { conflict: true } });
        }
        validatedCleanParams = postStrict.cleanParams;
      }
      if (cmd.paramsHash && cmd.params && typeof cmd.params === 'object') {
        const postClaimHash = computeParamsHash(cmd.params);
        if (postClaimHash !== cmd.paramsHash) {
          const failMsg = 'Integridade recusada pós-claim: params_hash diverge dos parâmetros decifrados.';
          return await finalizeAndReturn('failed', { errorMessage: failMsg, extra: { conflict: true } });
        }
      }
      // Nota: expires_at (TTL) é prazo para claim/reclaim; após claim, execução longa é mantida por renew de lease.
      const execParams = requiresStrictApproval ? validatedCleanParams : cmd.params;
      const result = await handler(execParams, cmd, { signal: abortCtrl ? abortCtrl.signal : undefined, isLeaseLost: () => leaseLost });
      // Se a renovação do lease falhou enquanto o handler rodava, NUNCA concluir como completed -> unknown!
      if (leaseLost) {
        const unkMsg = `Lease perdido durante execução (${leaseLostReason}); desfecho marcado como unknown.`;
        return await finalizeAndReturn('unknown', { result, errorMessage: unkMsg, extra: { leaseLost: true } });
      }
      // Handler que devolve { ok: false } NUNCA pode ser marcado como completed
      if (result && typeof result === 'object' && result.ok === false) {
        const failMsg = String(result.error || 'Executor retornou falha.').slice(0, 240);
        return await finalizeAndReturn('failed', { result, errorMessage: failMsg });
      }
      let finished = null;
      try {
        finished = await this.provider.finishCommand(cmd.id, lease, {
          status: 'completed',
          result: result || { ok: true },
          channel: safeChannel,
          deviceId
        });
      } catch (finErr) {
        finished = { ok: false, error: String((finErr && finErr.message) || 'Erro ao finalizar comando.') };
      }
      if (finished && finished.ok) {
        return { ok: true, persisted: true, unknown: false, command: finished.command || (await resolveLatestCommand()), result };
      }
      // Se lease expirou durante execução longa, tenta persistir explicitamente como 'unknown'
      if (finished && finished.conflict) {
        return await finalizeAndReturn('unknown', {
          result,
          errorMessage: 'Lease expirado antes de confirmar conclusão; desfecho marcado como unknown.'
        });
      }
      const latest = await resolveLatestCommand();
      return {
        ok: false,
        persisted: false,
        unknown: false,
        command: latest,
        result,
        error: `${(finished && finished.error) || 'Falha ao persistir conclusão'} (status atual: ${latest.status})`
      };
    } catch (err) {
      const safeErr = String((err && err.message) || 'Erro na execução').slice(0, 240);
      return await finalizeAndReturn(leaseLost ? 'unknown' : 'failed', {
        errorMessage: safeErr,
        extra: leaseLost ? { leaseLost: true } : {}
      });
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
    }
  }
}

module.exports = {
  COMMAND_STATUSES,
  TERMINAL_STATUSES,
  ALLOWED_TRANSITIONS,
  TOOL_REGISTRY,
  APPROVABLE_FIELD_SCHEMAS,
  validateStrictApprovableParams,
  buildCanonicalSummary,
  deriveApprovalDisplaySummary,
  sanitizeAuditMetadata,
  computeParamsHash,
  computeIdempotencyKey,
  canTransition,
  isExpired,
  CommandEngine
};
