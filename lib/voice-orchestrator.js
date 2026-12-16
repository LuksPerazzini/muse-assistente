'use strict';

const { isWithinQuietHours } = require('./automation-engine.js');
const { maskSensitiveText, containsSensitiveData } = require('./event-bus.js');
const { buildCanonicalSummary } = require('./command-engine.js');

const EXPLICIT_CONFIRM_RE = /^(confirmar\s+(envio|a[çc][ãa]o|comando|execu[çc][ãa]o)|aprovar\s+(comando|a[çc][ãa]o|envio)|pode\s+aprovar|sim,?\s*confirmar(\s+agora)?)$/i;
const AMBIGUOUS_YES_RE = /^(sim|s|ok|uhum|aham|t[áa]|beleza|pode|vai|hum|\.+|\s*)$/i;
const UNCERTAIN_TRANSCRIPT_RE = /(\[\?\]|\?\?\?|inaud[ií]vel|\[ru[ií]do\])/i;

const DEFAULT_PERSONA = {
  style: 'jarvis',
  honorific: 'senhor',
  formal: true
};

function hasValidConfidence(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 1;
}

/**
 * Prompt de sistema da persona formal (estilo J.A.R.V.I.S.), usado tanto pela camada de voz
 * quanto pelo chat Gemini em main.js, evitando dependência exclusiva de templates fixos.
 */
function buildPersonaSystemPrompt(persona = DEFAULT_PERSONA) {
  const p = { ...DEFAULT_PERSONA, ...(persona || {}) };
  if (!p.formal) {
    return 'Tom direto, cordial e objetivo em português. Nunca invente dados do entorno sem fonte real autorizada.';
  }
  return [
    `Adote uma postura formal, serena e precisa (estilo J.A.R.V.I.S.), tratando o usuário como "${p.honorific}" especialmente ao relatar acontecimentos, compromissos e avisos.`,
    'Formule respostas naturais a partir do contexto real sem repetir frases engessadas.',
    'Nunca invente nem presuma informações do entorno físico, câmera, microfone ou agenda sem fonte real explicitamente autorizada; quando não tiver o dado, informe claramente que não possui essa fonte no momento.'
  ].join(' ');
}

/**
 * Constrói formulação formal e contextual no estilo J.A.R.V.I.S. a partir dos dados reais,
 * evitando repetir a mesma abertura consecutivamente e só citando entorno se autorizado/verificado.
 */
function composeContextualUtterance({
  event,
  context = {},
  persona = DEFAULT_PERSONA,
  recentOpenings = []
}) {
  const p = { ...DEFAULT_PERSONA, ...(persona || {}) };
  const addr = p.formal ? p.honorific : '';

  if (event.sensitivity === 'sensitive' || containsSensitiveData(event.safeSummary) || containsSensitiveData(event.title)) {
    return addr
      ? `Com licença, ${addr}. Há uma notificação sensível originada em ${event.source}. Recomendo verificá-la diretamente no painel.`
      : `Aviso sensível de ${event.source}. Confira diretamente no painel.`;
  }

  const fact = maskSensitiveText(event.title).replace(/\.+$/, '');
  const hour = (context.nowDate instanceof Date ? context.nowDate : new Date()).getHours();
  const period = hour < 12 ? 'nesta manhã' : (hour < 18 ? 'nesta tarde' : 'nesta noite');

  const openings = [];
  if (addr) {
    if (event.priority === 'urgent') {
      openings.push(
        `Com licença, ${addr}, assunto prioritário`,
        `Atenção imediata, ${addr}`,
        `${addr[0].toUpperCase() + addr.slice(1)}, registro urgente ${period}`
      );
    } else {
      openings.push(
        `Com licença, ${addr}`,
        `Atualização ${period}, ${addr}`,
        `Apenas para ciência, ${addr}`,
        `Permita-me informar, ${addr}`
      );
    }
  } else {
    openings.push(`Atualização de ${event.source}`, `Aviso ${period}`);
  }

  // Seleciona abertura contextual diferente da última usada (sem frases mecânicas repetidas)
  const last = recentOpenings[recentOpenings.length - 1] || '';
  const chosenOpening = openings.find((o) => o !== last) || openings[0];

  // Só comenta entorno quando houver fonte real e explicitamente autorizada
  const envNote = (context.verifiedEnvironment && context.verifiedEnvironment.authorized && context.verifiedEnvironment.note)
    ? ` Considerando ${maskSensitiveText(context.verifiedEnvironment.note)},`
    : '';

  const actionHint = event.suggestedCommand
    ? 'Posso preparar a ação correspondente mediante sua confirmação.'
    : 'Os detalhes completos já estão disponíveis no painel.';

  return {
    opening: chosenOpening,
    text: `${chosenOpening}:${envNote} ${fact}. ${actionHint}`.replace(/\s{2,}/g, ' ').trim()
  };
}

function buildShortSpokenAlert(event, context = {}, persona = DEFAULT_PERSONA, recentOpenings = []) {
  const res = composeContextualUtterance({ event, context, persona, recentOpenings });
  return typeof res === 'string' ? res : res.text;
}

/**
 * Orquestrador da Camada de Voz (Parte 3):
 * - Persona J.A.R.V.I.S. formal configurável ("senhor" por padrão)
 * - Regras de prioridade, silêncio absoluto, reunião, foco/Pomodoro, tela bloqueada + drainDeferred()
 * - Confirmação por voz exige confiança >= 0.8, dentro do TTL curto (90s) e uso único
 * - Áudio bruto NUNCA é persistido
 */
class VoiceOrchestrator {
  constructor({
    eventBus,
    commandEngine = null,
    speakFn = async () => ({ ok: true }),
    stopFn = () => {},
    openPanelFn = () => {},
    now = () => Date.now(),
    config = {}
  } = {}) {
    this.eventBus = eventBus;
    this.commandEngine = commandEngine;
    this.speakFn = speakFn;
    this.stopFn = stopFn;
    this.openPanelFn = openPanelFn;
    this.now = now;
    this.config = {
      enabled: true,
      absoluteSilence: false,
      allowUrgentDuringAbsoluteSilence: false,
      quietStartHour: 21,
      quietEndHour: 7,
      mutedCategories: [],
      groupCooldownMs: 60_000,
      confirmTtlMs: 90_000,
      minConfirmConfidence: 0.8,
      maxDeferred: 30,
      deferredTtlMs: 30 * 60 * 1000,
      persona: { ...DEFAULT_PERSONA },
      ...config
    };

    this.deferredQueue = [];
    this.lastSpokenText = '';
    this.lastSpokenEventId = null;
    this.pendingConfirmation = null; // { approvalId, commandId, summary, tool, expiresAt }
    this._recentGroups = new Map();
    this._recentOpenings = [];
  }

  updateConfig(patch = {}) {
    this.config = {
      ...this.config,
      ...patch,
      persona: patch.persona ? { ...this.config.persona, ...patch.persona } : this.config.persona
    };
    return { ...this.config };
  }

  getPersonaSystemPrompt() {
    return buildPersonaSystemPrompt(this.config.persona);
  }

  describeEnvironment(context = {}) {
    const env = context && context.verifiedEnvironment;
    if (env && env.authorized === true && typeof env.note === 'string' && env.note.trim()) {
      return {
        ok: true,
        available: true,
        source: String(env.source || 'authorized_source').slice(0, 60),
        message: maskSensitiveText(env.note)
      };
    }
    const addr = this.config.persona && this.config.persona.formal ? `, ${this.config.persona.honorific}` : '';
    return {
      ok: false,
      available: false,
      message: `Não possuo fonte real autorizada sobre o entorno no momento${addr}.`
    };
  }

  _pruneDeferred(nowMs) {
    this.deferredQueue = this.deferredQueue.filter((item) => !item.expiresAt || item.expiresAt > nowMs);
  }

  _enqueueDeferred(event, reason, nowMs) {
    this._pruneDeferred(nowMs);
    const expiresAt = nowMs + (this.config.deferredTtlMs || 30 * 60 * 1000);
    const evKey = (event && (event.dedupKey || event.id)) || '';
    const existing = this.deferredQueue.find((item) => item.event && ((item.event.dedupKey || item.event.id) === evKey));
    if (existing) {
      existing.event = event;
      existing.reason = reason;
      existing.at = nowMs;
      existing.expiresAt = expiresAt;
      return;
    }
    this.deferredQueue.push({ event, reason, at: nowMs, expiresAt });
    const max = this.config.maxDeferred || 30;
    while (this.deferredQueue.length > max) {
      this.deferredQueue.shift();
    }
  }

  async _safeSpeak(text) {
    try {
      const res = await this.speakFn(text);
      if (res && res.ok === false) {
        return { ok: false, degradedToPanel: true, error: res.error || 'TTS indisponível; exibido no painel.' };
      }
      this.lastSpokenText = text;
      return { ok: true, degradedToPanel: false, spokenText: text };
    } catch {
      return {
        ok: false,
        degradedToPanel: true,
        error: 'Falha no áudio/TTS — aviso mantido no painel.'
      };
    }
  }

  async processEvent(event, context = {}) {
    if (!event || !event.id) return { ok: false, error: 'Evento inválido.' };
    const nowDate = context.nowDate instanceof Date ? context.nowDate : new Date(this.now());
    const nowMs = nowDate.getTime();
    const {
      inMeeting = false,
      inFocus = false,
      screenLocked = false
    } = context;

    // 1. info nunca interrompe -> vai para briefing/painel
    if (event.priority === 'info') {
      if (this.eventBus) {
        this.eventBus.markDelivery(event.id, 'voice', 'discarded', { reason: 'priority_info' });
        this.eventBus.markDelivery(event.id, 'briefing', 'pending', { reason: 'priority_info' });
      }
      return { ok: true, decision: 'briefing_only', spoken: false };
    }

    // 2. Voz desligada ou silêncio absoluto (urgente NÃO fura silêncio absoluto sem regra explícita)
    if (!this.config.enabled) {
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'muted', { reason: 'voice_disabled' });
      return { ok: true, decision: 'muted', spoken: false };
    }
    const isAbsoluteSilence = Boolean(this.config.absoluteSilence || context.absoluteSilence);
    if (isAbsoluteSilence && !(event.priority === 'urgent' && this.config.allowUrgentDuringAbsoluteSilence)) {
      this._enqueueDeferred(event, 'absolute_silence', nowMs);
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason: 'absolute_silence' });
      return { ok: true, decision: 'deferred', reason: 'absolute_silence', spoken: false };
    }

    // 3. Categoria silenciada
    if (Array.isArray(this.config.mutedCategories) && this.config.mutedCategories.includes(event.category)) {
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'discarded', { reason: 'category_muted' });
      return { ok: true, decision: 'category_muted', spoken: false };
    }

    // 4. Contexto inadequado para conteúdo sensível (tela bloqueada ou reunião)
    if (event.sensitivity === 'sensitive' && (screenLocked || inMeeting)) {
      this._enqueueDeferred(event, screenLocked ? 'screen_locked_sensitive' : 'meeting_sensitive', nowMs);
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason: 'sensitive_context_blocked' });
      return { ok: true, decision: 'deferred', reason: 'sensitive_context_blocked', spoken: false };
    }

    // 5. Regras de adiamento para 'important'
    const quiet = isWithinQuietHours(nowDate, this.config.quietStartHour, this.config.quietEndHour);
    if (event.priority === 'important' && (inMeeting || inFocus || screenLocked || quiet)) {
      const reason = inMeeting ? 'in_meeting' : (inFocus ? 'in_focus' : (screenLocked ? 'screen_locked' : 'quiet_hours'));
      this._enqueueDeferred(event, reason, nowMs);
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason });
      return { ok: true, decision: 'deferred', reason, spoken: false };
    }

    // 6. Anti-spam / agrupamento de avisos semelhantes
    const groupKey = `${event.source}:${event.category}:${event.priority}`;
    const lastAt = this._recentGroups.get(groupKey) || 0;
    if (event.priority !== 'urgent' && (nowMs - lastAt) < this.config.groupCooldownMs) {
      this._enqueueDeferred(event, 'grouped_cooldown', nowMs);
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason: 'grouped_cooldown' });
      return { ok: true, decision: 'grouped', spoken: false };
    }
    this._recentGroups.set(groupKey, nowMs);

    // 7. Falar aviso contextual curto (persona J.A.R.V.I.S., mascarado se sensível)
    const composed = composeContextualUtterance({
      event,
      context: { ...context, nowDate },
      persona: this.config.persona,
      recentOpenings: this._recentOpenings
    });
    const spokenText = typeof composed === 'string' ? composed : composed.text;
    if (composed && composed.opening) {
      this._recentOpenings.push(composed.opening);
      if (this._recentOpenings.length > 6) this._recentOpenings.shift();
    }

    const speakRes = await this._safeSpeak(spokenText);
    this.lastSpokenEventId = event.id;
    if (this.eventBus) {
      this.eventBus.markDelivery(event.id, 'voice', speakRes.ok ? 'spoken' : 'deferred', {
        reason: speakRes.ok ? 'delivered' : 'tts_failed_panel_fallback'
      });
    }
    return {
      ok: true,
      decision: speakRes.ok ? 'spoken' : 'panel_fallback',
      spoken: speakRes.ok,
      degradedToPanel: speakRes.degradedToPanel,
      spokenText
    };
  }

  /**
   * Drena a fila de avisos adiados assim que o usuário sai de silêncio/reunião/foco/tela bloqueada.
   */
  async drainDeferred(context = {}) {
    const nowDate = context.nowDate instanceof Date ? context.nowDate : new Date(this.now());
    this._pruneDeferred(nowDate.getTime());
    if (this.deferredQueue.length === 0) return { drained: 0, spoken: false };
    const quiet = isWithinQuietHours(nowDate, this.config.quietStartHour, this.config.quietEndHour);
    if (!this.config.enabled || this.config.absoluteSilence || context.absoluteSilence || context.inMeeting || context.inFocus || context.screenLocked || quiet) {
      return { drained: 0, spoken: false, reason: 'context_still_busy' };
    }

    const batch = this.deferredQueue.splice(0, this.deferredQueue.length);
    const addr = this.config.persona && this.config.persona.formal ? this.config.persona.honorific : '';
    const summaries = batch.map((b) => (
      b.event.sensitivity === 'sensitive'
        ? `aviso sensível em ${b.event.source}`
        : maskSensitiveText(b.event.title)
    ));
    const prefix = addr ? `Agora que está livre, ${addr}, ` : 'Resumo dos avisos pendentes: ';
    const text = batch.length === 1
      ? `${prefix}retomando o aviso adiado: ${summaries[0]}.`
      : `${prefix}há ${batch.length} avisos que aguardei para relatar: ${summaries.join('; ')}. Detalhes no painel.`;

    const res = await this._safeSpeak(text);
    for (const item of batch) {
      if (this.eventBus) {
        this.eventBus.markDelivery(item.event.id, 'voice', res.ok ? 'spoken' : 'deferred', {
          reason: res.ok ? 'drained_after_busy' : 'drain_tts_failed'
        });
      }
    }
    if (!res.ok) {
      // Recoloca na fila se o TTS falhou, podando expirados e respeitando maxDeferred
      const nowMs = nowDate.getTime();
      this._pruneDeferred(nowMs);
      for (let i = batch.length - 1; i >= 0; i--) {
        const item = batch[i];
        if (!item.expiresAt || item.expiresAt > nowMs) {
          const evKey = (item.event && (item.event.dedupKey || item.event.id)) || '';
          const dup = this.deferredQueue.some((q) => q.event && ((q.event.dedupKey || q.event.id) === evKey));
          if (!dup) this.deferredQueue.unshift(item);
        }
      }
      const max = this.config.maxDeferred || 30;
      if (this.deferredQueue.length > max) {
        this.deferredQueue.length = max;
      }
    }
    return { drained: res.ok ? batch.length : 0, spoken: res.ok, spokenText: text };
  }

  async handleVoiceUtterance({ transcript = '', confidence = null, micError = null, structuredIntent = null } = {}) {
    if (micError) {
      return {
        ok: false,
        degradedToPanel: true,
        error: 'Microfone indisponível — continue digitando no painel.'
      };
    }

    const clean = String(transcript || '').trim();
    const nowMs = this.now();

    // 1. Interrupções e controles imediatos
    if (/^(parar|pare|sil[êe]ncio|cala|stop)$/i.test(clean)) {
      this.stopFn();
      return { ok: true, action: 'stop' };
    }
    if (/^(repetir|repete|fala de novo)$/i.test(clean)) {
      if (!this.lastSpokenText) return { ok: false, action: 'repeat', error: 'Nada para repetir.' };
      const r = await this._safeSpeak(this.lastSpokenText);
      return { ok: true, action: 'repeat', ...r };
    }
    if (/^(depois|adiar|agora n[ãa]o|mais tarde)$/i.test(clean)) {
      if (this.lastSpokenEventId && this.eventBus) {
        this.eventBus.markDelivery(this.lastSpokenEventId, 'voice', 'deferred', { reason: 'user_deferred' });
      }
      this.stopFn();
      return { ok: true, action: 'defer' };
    }
    if (/^(abrir(\s+no)?\s+painel|mostrar\s+no\s+painel)$/i.test(clean)) {
      this.openPanelFn();
      return { ok: true, action: 'open_panel' };
    }
    if (/^(cancelar|cancela|desistir|esquece)$/i.test(clean)) {
      if (this.pendingConfirmation && this.commandEngine) {
        await this.commandEngine.decideApproval(this.pendingConfirmation.approvalId, 'rejected', { channel: 'desktop', executeIfApproved: false }).catch(() => {});
      }
      this.pendingConfirmation = null;
      this.stopFn();
      return { ok: true, action: 'cancel' };
    }

    // 2. Confirmação sensível pendente: nova intenção NÃO ignora confirmação pendente sensível!
    if (this.pendingConfirmation) {
      if (nowMs >= this.pendingConfirmation.expiresAt) {
        const expiredApprovalId = this.pendingConfirmation.approvalId;
        this.pendingConfirmation = null;
        if (this.commandEngine) {
          await this.commandEngine.decideApproval(expiredApprovalId, 'rejected', { channel: 'desktop', executeIfApproved: false }).catch(() => {});
        }
        if (!structuredIntent) {
          return { ok: false, expired: true, error: 'Confirmação por voz expirou. Solicite a ação novamente.' };
        }
      } else if (structuredIntent) {
        const ask = `Há uma confirmação sensível pendente (${this.pendingConfirmation.summary}). Confirme ou diga "cancelar" antes de iniciar outro comando.`;
        await this._safeSpeak(ask);
        return {
          ok: false,
          pendingConfirmationActive: true,
          awaitingExplicitConfirmation: true,
          prompt: ask,
          error: ask
        };
      }
    }

    if (this.pendingConfirmation && !structuredIntent) {

      if (!hasValidConfidence(confidence)) {
        const ask = 'Sem índice real de confiança do reconhecimento de voz, não posso aprovar esta ação sensível por voz. Por favor, confirme visualmente no painel.';
        await this._safeSpeak(ask);
        return {
          ok: false,
          missingConfidenceRefused: true,
          requiresVisualConfirmation: true,
          awaitingExplicitConfirmation: true,
          prompt: ask
        };
      }

      if (confidence < this.config.minConfirmConfidence || UNCERTAIN_TRANSCRIPT_RE.test(clean)) {
        const ask = 'A confiança da transcrição está baixa para aprovar esta ação sensível. Repita com clareza ou confirme no painel.';
        await this._safeSpeak(ask);
        return { ok: false, lowConfidenceRefused: true, awaitingExplicitConfirmation: true, prompt: ask };
      }

      if (EXPLICIT_CONFIRM_RE.test(clean)) {
        const pending = this.pendingConfirmation;
        this.pendingConfirmation = null; // Uso único: limpa imediatamente antes de executar
        if (!this.commandEngine) return { ok: false, error: 'CommandEngine indisponível.' };
        const dec = await this.commandEngine.decideApproval(pending.approvalId, 'approved', {
          channel: 'desktop',
          executeIfApproved: true
        });
        const addr = this.config.persona && this.config.persona.formal ? `, ${this.config.persona.honorific}` : '';
        const msg = dec && dec.ok ? `Perfeito${addr}. Ação confirmada e concluída.` : `Não foi possível concluir a ação${addr}.`;
        await this._safeSpeak(msg);
        return { ok: Boolean(dec && dec.ok), action: 'approved', decision: dec };
      }

      if (!clean || AMBIGUOUS_YES_RE.test(clean)) {
        const prompt = `Confirmação ambígua recusada. Diga "confirmar ação" para aprovar: ${this.pendingConfirmation.summary}, ou "cancelar".`;
        await this._safeSpeak(prompt);
        return { ok: false, ambiguousRefused: true, awaitingExplicitConfirmation: true, prompt };
      }
      return { ok: false, awaitingExplicitConfirmation: true, error: 'Diga "confirmar ação" ou "cancelar".' };
    }

    // 3. Checagem de transcrição incerta ou confiança ausente/baixa para intenção estruturada
    if ((hasValidConfidence(confidence) && confidence < 0.7) || UNCERTAIN_TRANSCRIPT_RE.test(clean)) {
      const ask = 'Não compreendi todos os detalhes com segurança. Poderia repetir o nome, data ou destinatário, ou conferir no painel?';
      await this._safeSpeak(ask);
      return { ok: false, needsClarification: true, prompt: ask };
    }
    if (structuredIntent && !hasValidConfidence(confidence)) {
      const ask = 'Sem índice real de confiança do reconhecimento de voz, não posso executar este comando automaticamente. Por favor, confirme no painel.';
      await this._safeSpeak(ask);
      return {
        ok: false,
        missingConfidenceRefused: true,
        needsClarification: true,
        requiresVisualConfirmation: true,
        prompt: ask
      };
    }

    // 4. Execução de intenção estruturada via CommandEngine
    if (structuredIntent && this.commandEngine) {
      const { tool, params = {}, provider = null, idempotencyKey = '' } = structuredIntent;
      const sub = await this.commandEngine.submitCommand({
        tool,
        provider,
        params,
        sourceChannel: 'desktop',
        idempotencyKey
      });
      if (!sub || !sub.ok) return { ok: false, error: (sub && sub.error) || 'Comando inválido.' };

      if (sub.command && sub.command.status === 'awaiting_approval' && sub.approval) {
        const realSummary = buildCanonicalSummary(tool, params);
        this.pendingConfirmation = {
          approvalId: sub.approval.id,
          commandId: sub.command.id,
          summary: realSummary,
          tool,
          expiresAt: nowMs + this.config.confirmTtlMs
        };
        const addr = this.config.persona && this.config.persona.formal ? `${this.config.persona.honorific}, ` : '';
        const speakPrompt = `${addr}para prosseguir, confirme dizendo "confirmar ação": ${realSummary}`;
        const speakRes = await this._safeSpeak(speakPrompt);
        return {
          ok: true,
          awaitingExplicitConfirmation: true,
          approvalId: sub.approval.id,
          commandId: sub.command.id,
          summary: realSummary,
          expiresAt: this.pendingConfirmation.expiresAt,
          degradedToPanel: speakRes.degradedToPanel
        };
      }

      const exec = await this.commandEngine.executeCommand(sub.command.id, { channel: 'desktop' });
      const addr = this.config.persona && this.config.persona.formal ? `, ${this.config.persona.honorific}` : '';
      const speakRes = await this._safeSpeak(exec && exec.ok ? `Pronto${addr}, concluído.` : `Não foi possível concluir${addr}.`);
      return {
        ok: Boolean(exec && exec.ok),
        executed: true,
        command: exec && exec.command,
        result: exec && exec.result,
        degradedToPanel: speakRes.degradedToPanel
      };
    }

    return { ok: true, action: 'none', transcript: clean };
  }
}

/**
 * Handler IPC compartilhado para `drawer:voice-command` (usado diretamente em main.js e testado diretamente).
 * Nunca fabrica confiança: se o STT não informar número finito em [0, 1], passa `null`.
 */
function createVoiceCommandIpcHandler({ getOrchestrator, getContext = () => ({}) } = {}) {
  return async (_, payload) => {
    const orch = typeof getOrchestrator === 'function' ? getOrchestrator() : null;
    if (!orch) return { ok: false, error: 'Orquestrador de voz indisponível.' };
    const p = payload && typeof payload === 'object' ? payload : {};
    const realConfidence = hasValidConfidence(p.confidence) ? p.confidence : null;
    return orch.handleVoiceUtterance({
      transcript: String(p.transcript || '').slice(0, 600),
      confidence: realConfidence,
      micError: p.micError || null,
      structuredIntent: (p.structuredIntent && typeof p.structuredIntent === 'object') ? p.structuredIntent : null,
      context: typeof getContext === 'function' ? getContext() : {}
    });
  };
}

module.exports = {
  DEFAULT_PERSONA,
  EXPLICIT_CONFIRM_RE,
  AMBIGUOUS_YES_RE,
  hasValidConfidence,
  buildPersonaSystemPrompt,
  composeContextualUtterance,
  buildShortSpokenAlert,
  createVoiceCommandIpcHandler,
  VoiceOrchestrator
};
