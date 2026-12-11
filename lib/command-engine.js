'use strict';

const crypto = require('node:crypto');

const COMMAND_STATUSES = new Set([
  'pending',
  'awaiting_approval',
  'approved',
  'running',
  'completed',
  'failed',
  'rejected',
  'expired'
]);

const TERMINAL_STATUSES = new Set(['completed', 'rejected', 'expired']);

const ALLOWED_TRANSITIONS = {
  pending: new Set(['running', 'expired', 'failed']),
  awaiting_approval: new Set(['approved', 'rejected', 'expired']),
  approved: new Set(['running', 'expired', 'failed']),
  running: new Set(['completed', 'failed']),
  completed: new Set(),
  failed: new Set(),
  rejected: new Set(),
  expired: new Set()
};

const VALID_CHANNELS = new Set(['desktop', 'whatsapp', 'telegram', 'pwa', 'system']);

const SENSITIVE_META_KEY_RE = /(token|secret|password|passwd|pin|apikey|api_key|auth|cookie|credential|private|recovery|e2ee|cipher|body|content)/i;

const TOOL_REGISTRY = {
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
      const to = String((params && params.toEmail) || 'destinatário').slice(0, 60);
      const subj = String((params && params.subject) || 'sem assunto').slice(0, 60);
      return `Enviar e-mail para ${to} — "${subj}"`;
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
      return `Delegar tarefa "${String(params.title).slice(0, 60)}" para ${String(params.toEmail).slice(0, 60)}`;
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
  'device.request_file': {
    description: 'Solicitar envio cifrado (MUSEF1) de documento registrado no PC',
    riskLevel: 'medium',
    requiresApproval: false,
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
      return `Buscar documento registrado (${String((params && (params.docName || params.docId)) || '').slice(0, 60)}) no PC`;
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
      return `Abrir rascunho (${String(params.draftId).slice(0, 40)}) no Outlook Desktop`;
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
  }
};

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

  registerHandler(tool, fn) {
    if (!TOOL_REGISTRY[tool]) throw new Error(`Ferramenta não registrada: ${tool}`);
    if (typeof fn !== 'function') throw new Error('Handler deve ser função');
    this.handlers[tool] = fn;
  }

  async submitCommand({
    tool,
    params = {},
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
    const validation = spec.validate(params);
    if (!validation.ok) {
      return { ok: false, error: validation.error || 'Parâmetros inválidos.' };
    }

    const idemKey = String(idempotencyKey || '').trim() || computeIdempotencyKey({ tool, params });
    const existing = await this.provider.getCommandByIdempotencyKey(idemKey);
    if (existing) {
      return { ok: true, deduplicated: true, command: existing };
    }

    const nowMs = this.now();
    const expiresAt = new Date(nowMs + spec.ttlMs).toISOString();
    const needsApproval = Boolean(spec.requiresApproval || forceApproval);
    const initialStatus = needsApproval ? 'awaiting_approval' : 'pending';
    const finalSummary = String(summary || spec.summarize(params)).slice(0, 240);

    const created = await this.provider.createCommand({
      tool,
      params,
      summary: finalSummary,
      sourceChannel: channel,
      targetDeviceId,
      status: initialStatus,
      idempotencyKey: idemKey,
      expiresAt
    });

    if (!created || !created.ok) {
      return { ok: false, error: (created && created.error) || 'Falha ao criar comando no Hub.', schemaPending: Boolean(created && created.schemaPending) };
    }

    if (created.deduplicated) {
      return { ok: true, deduplicated: true, command: created.command };
    }

    const command = created.command;
    let approval = null;

    if (needsApproval) {
      const appRes = await this.provider.createApproval({
        commandId: command.id,
        summary: finalSummary,
        riskLevel: spec.riskLevel,
        expiresAt
      });
      if (appRes && appRes.ok) approval = appRes.approval;

      await this.provider.createNotification({
        kind: 'approval_needed',
        title: 'Aprovação pendente',
        body: finalSummary,
        relatedCommandId: command.id
      }).catch(() => {});
    }

    await this.provider.appendAudit({
      commandId: command.id,
      eventType: 'command.created',
      channel,
      metadata: sanitizeAuditMetadata({
        tool,
        status: initialStatus,
        requiresApproval: needsApproval,
        riskLevel: spec.riskLevel
      })
    }).catch(() => {});

    return { ok: true, deduplicated: false, command, approval };
  }

  async decideApproval(approvalId, decision, { channel = 'desktop', executeIfApproved = true } = {}) {
    if (!['approved', 'rejected'].includes(decision)) {
      return { ok: false, error: 'Decisão inválida (use approved ou rejected).' };
    }
    const safeChannel = VALID_CHANNELS.has(channel) ? channel : 'desktop';
    const approval = await this.provider.getApprovalById(approvalId);
    if (!approval) return { ok: false, error: 'Aprovação não encontrada.' };
    if (approval.status !== 'pending') {
      return { ok: false, error: `Aprovação já finalizada (${approval.status}).`, approval };
    }

    const nowMs = this.now();
    if (isExpired(approval.expiresAt, nowMs)) {
      await this.provider.updateApproval(approval.id, { status: 'expired', decidedChannel: safeChannel, decidedAt: new Date(nowMs).toISOString() });
      await this.provider.updateCommand(approval.commandId, { status: 'expired' });
      await this.provider.appendAudit({
        commandId: approval.commandId,
        eventType: 'approval.expired',
        channel: safeChannel,
        metadata: { approvalId: approval.id }
      }).catch(() => {});
      return { ok: false, expired: true, error: 'Esta solicitação expirou e não pode mais ser aprovada.' };
    }

    const decidedAt = new Date(nowMs).toISOString();
    const updApp = await this.provider.updateApproval(approval.id, {
      status: decision,
      decidedChannel: safeChannel,
      decidedAt
    });
    if (!updApp || !updApp.ok) {
      return { ok: false, error: (updApp && updApp.error) || 'Não foi possível atualizar aprovação.' };
    }

    await this.provider.updateCommand(approval.commandId, { status: decision });
    await this.provider.appendAudit({
      commandId: approval.commandId,
      eventType: decision === 'approved' ? 'approval.approved' : 'approval.rejected',
      channel: safeChannel,
      metadata: { approvalId: approval.id }
    }).catch(() => {});

    if (decision === 'approved' && executeIfApproved) {
      const execRes = await this.executeCommand(approval.commandId, { channel: safeChannel });
      return { ok: execRes.ok, decision, approval: updApp.approval, execution: execRes, error: execRes.error };
    }

    return { ok: true, decision, approval: updApp.approval };
  }

  async executeCommand(commandId, { channel = 'desktop' } = {}) {
    const safeChannel = VALID_CHANNELS.has(channel) ? channel : 'desktop';
    const cmd = await this.provider.getCommandById(commandId);
    if (!cmd) return { ok: false, error: 'Comando não encontrado.' };

    if (TERMINAL_STATUSES.has(cmd.status)) {
      return { ok: cmd.status === 'completed', alreadyExecuted: true, command: cmd, error: cmd.status === 'completed' ? undefined : `Comando já está em estado terminal (${cmd.status}).` };
    }
    if (cmd.status === 'awaiting_approval') {
      return { ok: false, error: 'Comando aguardando aprovação humana.' };
    }
    if (cmd.status === 'running') {
      return { ok: false, error: 'Comando já está em execução.' };
    }

    const nowMs = this.now();
    if (isExpired(cmd.expiresAt, nowMs)) {
      await this.provider.updateCommand(cmd.id, { status: 'expired' });
      await this.provider.appendAudit({
        commandId: cmd.id,
        eventType: 'command.expired',
        channel: safeChannel,
        metadata: { tool: cmd.tool }
      }).catch(() => {});
      return { ok: false, expired: true, error: 'Comando expirado.' };
    }

    if (!canTransition(cmd.status, 'running')) {
      return { ok: false, error: `Transição inválida de ${cmd.status} para running.` };
    }

    const handler = this.handlers[cmd.tool];
    if (!handler) {
      return { ok: false, error: `Nenhum executor local registrado para ${cmd.tool}.` };
    }

    await this.provider.updateCommand(cmd.id, { status: 'running' });

    try {
      const result = await handler(cmd.params, cmd);
      const executedAt = new Date(this.now()).toISOString();
      const upd = await this.provider.updateCommand(cmd.id, {
        status: 'completed',
        result: result || { ok: true },
        executedAt
      });
      await this.provider.appendAudit({
        commandId: cmd.id,
        eventType: 'command.completed',
        channel: safeChannel,
        metadata: sanitizeAuditMetadata({ tool: cmd.tool, ok: true })
      }).catch(() => {});
      return { ok: true, command: (upd && upd.command) || { ...cmd, status: 'completed', executedAt }, result };
    } catch (err) {
      const safeErr = String((err && err.message) || 'Erro na execução').slice(0, 240);
      const upd = await this.provider.updateCommand(cmd.id, {
        status: 'failed',
        errorMessage: safeErr
      });
      await this.provider.appendAudit({
        commandId: cmd.id,
        eventType: 'command.failed',
        channel: safeChannel,
        metadata: sanitizeAuditMetadata({ tool: cmd.tool, error: safeErr })
      }).catch(() => {});
      return { ok: false, command: (upd && upd.command) || { ...cmd, status: 'failed' }, error: safeErr };
    }
  }
}

module.exports = {
  COMMAND_STATUSES,
  TERMINAL_STATUSES,
  ALLOWED_TRANSITIONS,
  TOOL_REGISTRY,
  sanitizeAuditMetadata,
  computeIdempotencyKey,
  canTransition,
  isExpired,
  CommandEngine
};
