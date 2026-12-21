'use strict';

const crypto = require('node:crypto');

const TIMELINE_SOURCES = new Set(['all', 'github', 'antigravity', 'muse', 'codex', 'hub']);
const NOTIFICATION_PRIORITIES = new Set(['urgent', 'important', 'info']);
const APPROVAL_ACTIONS = new Set(['approve', 'reject', 'request_correction']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Padrões sensíveis que NUNCA podem ir para tela bloqueada, logs ou resumos públicos
const SECRET_SCRUB_RE = /(bearer\s+[a-z0-9._-]+|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|ya29\.[a-zA-Z0-9._-]+|GOCSPX-[a-zA-Z0-9_-]+|sb_secret_[a-zA-Z0-9_-]+|\b\d{6,8}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi;

function scrubSensitiveText(text, maxLen = 140) {
  return String(text || '')
    .replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g, '')
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(SECRET_SCRUB_RE, '[PROTEGIDO]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Decodifica apenas o payload (sem verificar assinatura) de um JWT para detectar
 * se alguém tentou colar por engano uma chave `service_role` no PWA.
 */
function inspectJwtRole(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(b64, 'base64').toString('utf8');
    const payload = JSON.parse(json);
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

/**
 * Valida a configuração do PWA no celular:
 * - Exige HTTPS (exceto localhost/127.0.0.1 em desenvolvimento local).
 * - Recusa categoricamente chaves `service_role`, `sb_secret_*`, tokens GitHub ou OAuth.
 */
function validatePwaConfig({ supabaseUrl = '', publishableKey = '' } = {}) {
  const cleanUrl = String(supabaseUrl || '').trim();
  const cleanKey = String(publishableKey || '').trim();
  if (!cleanUrl || !cleanKey) {
    return { ok: false, error: 'Informe a URL do Supabase e a chave pública (publishable/anon).' };
  }

  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { ok: false, error: 'URL do Supabase inválida.' };
  }

  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
    return { ok: false, error: 'A URL do Supabase deve usar HTTPS.' };
  }

  if (/^sb_secret_/i.test(cleanKey) || /^ghp_|^github_pat_|^ya29\.|^GOCSPX-/i.test(cleanKey)) {
    return { ok: false, error: 'Chave secreta/privada recusada. O PWA aceita apenas chave pública (publishable/anon).' };
  }

  const role = inspectJwtRole(cleanKey);
  if (role && role !== 'anon') {
    return { ok: false, error: `Chave com role "${role}" recusada no PWA. Use somente a chave pública anon/publishable.` };
  }

  return {
    ok: true,
    supabaseUrl: parsed.origin,
    publishableKey: cleanKey
  };
}

/**
 * Avalia se o horário atual está dentro do horário de silêncio configurado (suporta virada de meia-noite, ex. 22:00 -> 07:00).
 */
function isWithinQuietHours(prefs = {}, now = new Date()) {
  if (!prefs || !prefs.quietHoursEnabled) return false;
  const parseHm = (str, fallbackMin) => {
    const m = String(str || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return fallbackMin;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMin;
    return h * 60 + min;
  };
  const startMin = parseHm(prefs.quietStart || '22:00', 22 * 60);
  const endMin = parseHm(prefs.quietEnd || '07:00', 7 * 60);
  const dt = now instanceof Date ? now : new Date(now);
  const currentMin = dt.getHours() * 60 + dt.getMinutes();

  if (startMin === endMin) return false;
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

/**
 * Sanitiza notificação push para tela bloqueada:
 * - Respeita horário de silêncio (bloqueia tudo, exceto `urgent` somente se `allowUrgentInQuietHours === true`).
 * - Respeita prioridade mínima configurada.
 * - NUNCA coloca conteúdo sensível, corpo de e-mail, OTP, token ou dados pessoais na tela bloqueada.
 */
function sanitizeLockScreenNotification(event = {}, prefs = {}, now = new Date()) {
  const priority = NOTIFICATION_PRIORITIES.has(event.priority) ? event.priority : 'info';
  const sensitivity = String(event.sensitivity || 'personal').toLowerCase();
  const minPriority = NOTIFICATION_PRIORITIES.has(prefs.minPriority) ? prefs.minPriority : 'important';
  const rank = { info: 1, important: 2, urgent: 3 };

  if (prefs && prefs.enabled === false) {
    return { deliver: false, reason: 'notifications_disabled' };
  }
  if (rank[priority] < rank[minPriority]) {
    return { deliver: false, reason: 'below_min_priority' };
  }
  if (isWithinQuietHours(prefs, now)) {
    const allowUrgent = Boolean(prefs && prefs.allowUrgentInQuietHours && priority === 'urgent');
    if (!allowUrgent) {
      return { deliver: false, reason: 'quiet_hours' };
    }
  }

  const sourceLabel = scrubSensitiveText(event.source || 'hub', 24) || 'hub';
  const badge = priority === 'urgent' ? 'Urgente' : priority === 'important' ? 'Importante' : 'Atualização';

  // Tela bloqueada: conteúdo sensível vira aviso genérico sem detalhes
  if (sensitivity === 'sensitive' || event.requiresApproval) {
    return {
      deliver: true,
      notification: {
        title: `Muse · ${badge}`,
        body: event.requiresApproval
          ? 'Nova solicitação aguardando sua aprovação no Muse Central.'
          : 'Nova atualização protegida disponível. Abra o Muse para ver.',
        tag: `muse-${sourceLabel}-${priority}`,
        priority,
        url: event.requiresApproval ? './#approvals' : './#timeline'
      }
    };
  }

  const safeTitle = scrubSensitiveText(event.title || 'Atualização do projeto', 72);
  const safeBody = scrubSensitiveText(event.summary || 'Abra o Muse Central para detalhes.', 110);
  return {
    deliver: true,
    notification: {
      title: `Muse · ${badge} (${sourceLabel})`,
      body: safeTitle ? `${safeTitle} — ${safeBody}`.slice(0, 120) : safeBody,
      tag: `muse-${sourceLabel}-${priority}`,
      priority,
      url: './#timeline'
    }
  };
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

/**
 * Monta requisição segura de decisão de aprovação a partir do PWA:
 * - `approve` / `reject`: chama exclusivamente RPC `hub_decide_approval` no servidor.
 * - `request_correction`: recusa a aprovação pendente via `hub_decide_approval('rejected')`
 *   e cria um comando seguro de revisão (`pwa.request_revision`) via `hub_submit_command`
 *   com `params_hash` canônico (nunca executa ação sensível direto do celular).
 */
function buildApprovalDecisionRequest({ approvalId = '', action = '', correctionNote = '' } = {}) {
  const cleanId = String(approvalId || '').trim();
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!UUID_RE.test(cleanId)) {
    return { ok: false, error: 'ID de aprovação inválido.' };
  }
  if (!APPROVAL_ACTIONS.has(cleanAction)) {
    return { ok: false, error: 'Ação de aprovação inválida.' };
  }

  if (cleanAction === 'approve') {
    return {
      ok: true,
      rpc: 'hub_decide_approval',
      args: { p_approval_id: cleanId, p_decision: 'approved', p_channel: 'pwa' },
      followUpCommand: null
    };
  }

  if (cleanAction === 'reject') {
    return {
      ok: true,
      rpc: 'hub_decide_approval',
      args: { p_approval_id: cleanId, p_decision: 'rejected', p_channel: 'pwa' },
      followUpCommand: null
    };
  }

  const cleanNote = scrubSensitiveText(correctionNote, 400);
  if (cleanNote.length < 3) {
    return { ok: false, error: 'Descreva brevemente a correção desejada antes de enviar.' };
  }

  const paramsObj = { approvalId: cleanId, note: cleanNote };
  const paramsHash = sha256Hex(`pwa.request_revision|${JSON.stringify(paramsObj)}`);
  return {
    ok: true,
    rpc: 'hub_decide_approval',
    args: { p_approval_id: cleanId, p_decision: 'rejected', p_channel: 'pwa' },
    followUpCommand: {
      rpc: 'hub_submit_command',
      args: {
        p_tool: 'pwa.request_revision',
        p_params_enc: JSON.stringify(paramsObj),
        p_params_hash: paramsHash,
        p_summary_enc: `Solicitação de correção (PWA): ${cleanNote.slice(0, 120)}`,
        p_source_channel: 'pwa',
        p_idempotency_key: `pwa-rev-${cleanId}-${paramsHash.slice(0, 12)}`
      }
    }
  };
}

/**
 * Monta comando de instrução texto/voz enviado do celular para o hub.
 * - Sempre usa tool segura `pwa.instruction` (nunca executa envio/exclusão direto).
 * - Se vier por voz com confiança STT ausente ou baixa (< 0.8), exige confirmação textual antes de enviar.
 */
function buildPwaInstructionCommand({ text = '', inputMode = 'text', sttConfidence = null, bucketKey = '' } = {}) {
  const mode = inputMode === 'voice' ? 'voice' : 'text';
  const cleanText = scrubSensitiveText(text, 600);
  if (cleanText.length < 2) {
    return { ok: false, error: 'Digite ou dite uma instrução antes de enviar.' };
  }

  if (mode === 'voice') {
    const conf = typeof sttConfidence === 'number' && Number.isFinite(sttConfidence) ? sttConfidence : null;
    if (conf === null || conf < 0.8) {
      return {
        ok: false,
        needsVisualConfirmation: true,
        transcribedText: cleanText,
        error: 'Confiança da transcrição de voz ausente ou baixa. Revise e confirme o texto antes de enviar.'
      };
    }
  }

  const paramsObj = { instruction: cleanText, inputMode: mode };
  const paramsHash = sha256Hex(`pwa.instruction|${JSON.stringify(paramsObj)}`);
  const bucket = String(bucketKey || Math.floor(Date.now() / 15_000));
  return {
    ok: true,
    rpc: 'hub_submit_command',
    args: {
      p_tool: 'pwa.instruction',
      p_params_enc: JSON.stringify(paramsObj),
      p_params_hash: paramsHash,
      p_summary_enc: `Instrução remota (${mode}): ${cleanText.slice(0, 120)}`,
      p_source_channel: 'pwa',
      p_idempotency_key: `pwa-cmd-${bucket}-${paramsHash.slice(0, 12)}`
    }
  };
}

/**
 * Normaliza snapshot de status do projeto para exibição segura no cartão Resumo do PWA.
 */
function formatProjectStatusSummary(snapshot = null) {
  if (!snapshot || typeof snapshot !== 'object') {
    return {
      branch: '—',
      head: '—',
      ciStatus: 'desconhecido',
      stagingStatus: '—',
      prodStatus: '—',
      blockers: [],
      nextStep: 'Aguardando publicação de status pelo hub.',
      updatedAt: null
    };
  }
  const blockersRaw = Array.isArray(snapshot.blockers) ? snapshot.blockers : [];
  return {
    branch: scrubSensitiveText(snapshot.branch || 'main', 80) || 'main',
    head: scrubSensitiveText(snapshot.head || '—', 40) || '—',
    ciStatus: scrubSensitiveText(snapshot.ci_status || snapshot.ciStatus || 'desconhecido', 32),
    stagingStatus: scrubSensitiveText(snapshot.staging_status || snapshot.stagingStatus || '—', 80),
    prodStatus: scrubSensitiveText(snapshot.prod_status || snapshot.prodStatus || '—', 80),
    blockers: blockersRaw.slice(0, 10).map((b) => scrubSensitiveText(b, 140)).filter(Boolean),
    nextStep: scrubSensitiveText(snapshot.next_step || snapshot.nextStep || 'Sem próximo passo registrado.', 180),
    updatedAt: snapshot.updated_at || snapshot.updatedAt || null
  };
}

function normalizeTimelineSource(source) {
  const s = String(source || '').trim().toLowerCase();
  if (s.includes('github') || s.includes('ci')) return 'github';
  if (s.includes('antigravity') || s.includes('agent') || s.includes('local')) return 'antigravity';
  if (s.includes('codex') || s.includes('astra')) return 'codex';
  if (s.includes('muse') || s.includes('google') || s.includes('microsoft')) return 'muse';
  return 'hub';
}

function filterTimelineEvents(events = [], { source = 'all', limit = 40 } = {}) {
  const cleanSource = TIMELINE_SOURCES.has(String(source || '').toLowerCase())
    ? String(source).toLowerCase()
    : 'all';
  const list = Array.isArray(events) ? events : [];
  const out = [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const normalizedSource = normalizeTimelineSource(ev.source);
    if (cleanSource !== 'all' && normalizedSource !== cleanSource) continue;
    const isSensitive = String(ev.sensitivity || '').toLowerCase() === 'sensitive';
    out.push({
      id: String(ev.id || ''),
      source: normalizedSource,
      rawSource: scrubSensitiveText(ev.source || 'hub', 32),
      type: scrubSensitiveText(ev.type || 'event', 64),
      priority: NOTIFICATION_PRIORITIES.has(ev.priority) ? ev.priority : 'info',
      sensitivity: isSensitive ? 'sensitive' : 'personal',
      title: isSensitive ? 'Evento protegido' : scrubSensitiveText(ev.title || ev.title_enc || 'Atualização', 120),
      summary: isSensitive
        ? 'Conteúdo sensível oculto por segurança.'
        : scrubSensitiveText(ev.summary || ev.safe_summary_enc || '', 160),
      occurredAt: ev.occurred_at || ev.occurredAt || ev.received_at || null
    });
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = {
  TIMELINE_SOURCES,
  NOTIFICATION_PRIORITIES,
  APPROVAL_ACTIONS,
  scrubSensitiveText,
  inspectJwtRole,
  validatePwaConfig,
  isWithinQuietHours,
  sanitizeLockScreenNotification,
  buildApprovalDecisionRequest,
  buildPwaInstructionCommand,
  formatProjectStatusSummary,
  normalizeTimelineSource,
  filterTimelineEvents
};
