'use strict';

const { isWithinQuietHours } = require('./automation-engine.js');
const { maskSensitiveText, containsSensitiveData } = require('./event-bus.js');
const { buildCanonicalSummary } = require('./command-engine.js');

const EXPLICIT_CONFIRM_RE = /^(confirmar\s+(envio|a[çc][ãa]o|comando|execu[çc][ãa]o)|aprovar\s+(comando|a[çc][ãa]o|envio)|pode\s+aprovar|sim,?\s*confirmar(\s+agora)?)$/i;
const AMBIGUOUS_YES_RE = /^(sim|s|ok|uhum|aham|t[áa]|beleza|pode|vai|hum|\.+|\s*)$/i;
const UNCERTAIN_TRANSCRIPT_RE = /(\[\?\]|\?\?\?|inaud[ií]vel|\[ru[ií]do\])/i;

function buildShortSpokenAlert(event) {
  if (event.sensitivity === 'sensitive' || containsSensitiveData(event.safeSummary) || containsSensitiveData(event.title)) {
    return `Aviso sensível de ${event.source}. Abra o painel para conferir com segurança.`;
  }
  const fact = maskSensitiveText(event.title).replace(/\.+$/, '');
  const actionHint = event.suggestedCommand
    ? 'Posso preparar a ação para você confirmar.'
    : 'Detalhes disponíveis no painel.';
  return `${fact}. ${actionHint}`;
}

/**
 * Orquestrador da Camada de Voz (Parte 3):
 * - Regras de prioridade (urgent / important / info), silêncio, reunião, foco/Pomodoro e tela bloqueada
 * - Mascaramento de dados sensíveis e agrupamento anti-spam
 * - Comandos por voz com confirmação explícita baseada nos parâmetros reais (rejeita "sim" ambíguo)
 * - Interrupção: parar, repetir, depois, abrir no painel, cancelar
 * - Degradação limpa para painel/texto se TTS ou microfone falharem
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
      quietStartHour: 21,
      quietEndHour: 7,
      mutedCategories: [],
      groupCooldownMs: 60_000,
      ...config
    };

    this.deferredQueue = [];
    this.lastSpokenText = '';
    this.lastSpokenEventId = null;
    this.pendingConfirmation = null; // { approvalId, commandId, summary, tool }
    this._recentGroups = new Map();
  }

  updateConfig(patch = {}) {
    this.config = { ...this.config, ...patch };
    return { ...this.config };
  }

  async _safeSpeak(text) {
    try {
      const res = await this.speakFn(text);
      if (res && res.ok === false) {
        return { ok: false, degradedToPanel: true, error: res.error || 'TTS indisponível; exibido no painel.' };
      }
      this.lastSpokenText = text;
      return { ok: true, degradedToPanel: false, spokenText: text };
    } catch (err) {
      return {
        ok: false,
        degradedToPanel: true,
        error: 'Falha no áudio/TTS — aviso mantido no painel.'
      };
    }
  }

  /**
   * Avalia e processa um evento normalizado para entrega por voz.
   */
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

    // 2. Silêncio absoluto ou voz desligada
    if (!this.config.enabled || this.config.absoluteSilence) {
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'muted', { reason: 'voice_muted' });
      return { ok: true, decision: 'muted', spoken: false };
    }

    // 3. Categoria silenciada
    if (Array.isArray(this.config.mutedCategories) && this.config.mutedCategories.includes(event.category)) {
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'discarded', { reason: 'category_muted' });
      return { ok: true, decision: 'category_muted', spoken: false };
    }

    // 4. Contexto inadequado para conteúdo sensível (tela bloqueada ou reunião)
    if (event.sensitivity === 'sensitive' && (screenLocked || inMeeting)) {
      this.deferredQueue.push({ event, reason: screenLocked ? 'screen_locked_sensitive' : 'meeting_sensitive', at: nowMs });
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason: 'sensitive_context_blocked' });
      return { ok: true, decision: 'deferred', reason: 'sensitive_context_blocked', spoken: false };
    }

    // 5. Regras de adiamento para 'important' (reunião, foco/Pomodoro, tela bloqueada, horário silencioso)
    const quiet = isWithinQuietHours(nowDate, this.config.quietStartHour, this.config.quietEndHour);
    if (event.priority === 'important' && (inMeeting || inFocus || screenLocked || quiet)) {
      const reason = inMeeting ? 'in_meeting' : (inFocus ? 'in_focus' : (screenLocked ? 'screen_locked' : 'quiet_hours'));
      this.deferredQueue.push({ event, reason, at: nowMs });
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason });
      return { ok: true, decision: 'deferred', reason, spoken: false };
    }

    // 6. Anti-spam / agrupamento de avisos semelhantes
    const groupKey = `${event.source}:${event.category}:${event.priority}`;
    const lastAt = this._recentGroups.get(groupKey) || 0;
    if (event.priority !== 'urgent' && (nowMs - lastAt) < this.config.groupCooldownMs) {
      this.deferredQueue.push({ event, reason: 'grouped_cooldown', at: nowMs });
      if (this.eventBus) this.eventBus.markDelivery(event.id, 'voice', 'deferred', { reason: 'grouped_cooldown' });
      return { ok: true, decision: 'grouped', spoken: false };
    }
    this._recentGroups.set(groupKey, nowMs);

    // 7. Falar aviso curto (mascarado se sensível)
    const spokenText = buildShortSpokenAlert(event);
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
   * Processa fala/transcrição do usuário com suporte a interrupções,
   * checagem de incerteza e confirmação explícita para ações sensíveis.
   */
  async handleVoiceUtterance({ transcript = '', confidence = 1.0, micError = null, structuredIntent = null } = {}) {
    if (micError) {
      return {
        ok: false,
        degradedToPanel: true,
        error: 'Microfone indisponível — continue digitando no painel.'
      };
    }

    const clean = String(transcript || '').trim();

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

    // 2. Se há confirmação sensível pendente: exige confirmação explícita (recusa "sim" ambíguo / silêncio / ruído)
    if (this.pendingConfirmation && !structuredIntent) {
      if (EXPLICIT_CONFIRM_RE.test(clean)) {
        const pending = this.pendingConfirmation;
        this.pendingConfirmation = null;
        if (!this.commandEngine) return { ok: false, error: 'CommandEngine indisponível.' };
        const dec = await this.commandEngine.decideApproval(pending.approvalId, 'approved', {
          channel: 'desktop',
          executeIfApproved: true
        });
        const msg = dec && dec.ok ? 'Ação confirmada e concluída.' : 'Não foi possível concluir a ação.';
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

    // 3. Checagem de transcrição incerta (nome/número/data/destinatário)
    if (confidence < 0.7 || UNCERTAIN_TRANSCRIPT_RE.test(clean)) {
      const ask = 'Não entendi com certeza todos os detalhes. Pode repetir o nome, data ou destinatário, ou conferir no painel?';
      await this._safeSpeak(ask);
      return { ok: false, needsClarification: true, prompt: ask };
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

      // Comando sensível -> lê resumo derivado dos parâmetros reais e exige confirmação explícita
      if (sub.command && sub.command.status === 'awaiting_approval' && sub.approval) {
        const realSummary = buildCanonicalSummary(tool, params);
        this.pendingConfirmation = {
          approvalId: sub.approval.id,
          commandId: sub.command.id,
          summary: realSummary,
          tool
        };
        const speakPrompt = `Para prosseguir, confirme dizendo "confirmar ação": ${realSummary}`;
        const speakRes = await this._safeSpeak(speakPrompt);
        return {
          ok: true,
          awaitingExplicitConfirmation: true,
          approvalId: sub.approval.id,
          commandId: sub.command.id,
          summary: realSummary,
          degradedToPanel: speakRes.degradedToPanel
        };
      }

      // Comando seguro sem aprovação -> executa diretamente via CommandEngine
      const exec = await this.commandEngine.executeCommand(sub.command.id, { channel: 'desktop' });
      const speakRes = await this._safeSpeak(exec && exec.ok ? 'Pronto, concluído.' : 'Não foi possível concluir.');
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

module.exports = {
  EXPLICIT_CONFIRM_RE,
  AMBIGUOUS_YES_RE,
  buildShortSpokenAlert,
  VoiceOrchestrator
};
