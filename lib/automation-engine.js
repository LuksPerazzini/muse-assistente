'use strict';

/**
 * Motor de automações e notificações inteligentes (Fase 4).
 * Regras claras:
 * - executionMode = 'auto': apenas leituras/alertas/briefings, respeitando quiet hours e anti-spam.
 * - executionMode = 'approval_required': cria comando no Hub aguardando aprovação humana.
 * - executionMode = 'disabled': não executa.
 */

const DEFAULT_AUTOMATION_RULES = [
  {
    ruleKey: 'daily_briefing',
    name: 'Briefing diário unificado',
    executionMode: 'auto',
    scheduleHhmm: '08:30',
    quietStartHour: 21,
    quietEndHour: 7,
    cooldownMs: 20 * 60 * 60 * 1000 // no máximo 1x ao dia
  },
  {
    ruleKey: 'pending_approvals_reminder',
    name: 'Aviso de aprovações pendentes no Hub',
    executionMode: 'auto',
    scheduleHhmm: '14:00',
    quietStartHour: 21,
    quietEndHour: 7,
    cooldownMs: 4 * 60 * 60 * 1000 // anti-spam: no máximo a cada 4h
  },
  {
    ruleKey: 'cleanup_done_tasks',
    name: 'Limpeza semanal de tarefas concluídas',
    executionMode: 'approval_required',
    scheduleHhmm: '17:00',
    quietStartHour: 21,
    quietEndHour: 7,
    cooldownMs: 6 * 24 * 60 * 60 * 1000
  }
];

function isWithinQuietHours(dateInput = new Date(), quietStartHour = 21, quietEndHour = 7) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const hour = d.getHours();
  if (quietStartHour === quietEndHour) return false;
  if (quietStartHour > quietEndHour) {
    // Janela atravessa meia-noite (ex.: 21h até 07h)
    return hour >= quietStartHour || hour < quietEndHour;
  }
  return hour >= quietStartHour && hour < quietEndHour;
}

function buildUnifiedBriefing({
  profileName = '',
  tasks = [],
  reminders = [],
  pendingApprovals = [],
  memoryItems = []
} = {}) {
  const pendingTasks = tasks.filter((t) => t && !t.done);
  const highTasks = pendingTasks.filter((t) => t.priority === 'high');
  const activeReminders = reminders.filter((r) => r && !r.fired);
  const activeProjects = memoryItems.filter((m) => m && m.active !== false && m.category === 'project').slice(0, 3);

  const greeting = profileName ? `Bom dia, ${profileName}!` : 'Bom dia!';
  const parts = [
    `${greeting} Resumo do seu Hub:`,
    `• Tarefas pendentes: ${pendingTasks.length}${highTasks.length > 0 ? ` (${highTasks.length} prioridade alta)` : ''}`,
    `• Lembretes ativos: ${activeReminders.length}`,
    `• Aprovações pendentes no Hub: ${pendingApprovals.length}`
  ];
  if (activeProjects.length > 0) {
    parts.push(`• Projetos na memória: ${activeProjects.map((p) => p.title || p.content.slice(0, 40)).join(', ')}`);
  }
  return parts.join('\n');
}

class AutomationEngine {
  constructor({ rules = DEFAULT_AUTOMATION_RULES, engine = null, provider = null, onNotify = () => {} } = {}) {
    this.rules = rules.map((r) => ({ ...r, lastRunAt: r.lastRunAt || null }));
    this.engine = engine;
    this.provider = provider;
    this.onNotify = onNotify;
  }

  getRules() {
    return this.rules.map((r) => ({ ...r }));
  }

  setRuleMode(ruleKey, executionMode) {
    if (!['auto', 'approval_required', 'disabled'].includes(executionMode)) {
      return { ok: false, error: 'Modo inválido.' };
    }
    const rule = this.rules.find((r) => r.ruleKey === ruleKey);
    if (!rule) return { ok: false, error: 'Regra não encontrada.' };
    rule.executionMode = executionMode;
    return { ok: true, rule: { ...rule } };
  }

  async runRule(ruleKey, context = {}, nowDate = new Date()) {
    const rule = this.rules.find((r) => r.ruleKey === ruleKey);
    if (!rule) return { ok: false, skipped: true, reason: 'rule_not_found' };
    if (rule.executionMode === 'disabled') {
      return { ok: true, skipped: true, reason: 'disabled' };
    }

    if (isWithinQuietHours(nowDate, rule.quietStartHour, rule.quietEndHour)) {
      return { ok: true, skipped: true, reason: 'quiet_hours' };
    }

    const nowMs = nowDate.getTime();
    if (rule.lastRunAt && (nowMs - rule.lastRunAt) < (rule.cooldownMs || 0)) {
      return { ok: true, skipped: true, reason: 'cooldown_anti_spam' };
    }

    if (rule.executionMode === 'approval_required') {
      if (!this.engine) return { ok: false, error: 'CommandEngine indisponível para solicitar aprovação.' };
      const dayBucket = nowDate.toISOString().slice(0, 10);
      const sub = await this.engine.submitCommand({
        tool: 'tasks.bulk_apply',
        params: { actions: [{ op: 'clear_done' }] },
        sourceChannel: 'system',
        idempotencyKey: `auto_${rule.ruleKey}_${dayBucket}`,
        summary: `${rule.name}: limpar tarefas concluídas (aguardando sua aprovação)`,
        forceApproval: true
      });
      if (sub && sub.ok) rule.lastRunAt = nowMs;
      return { ok: Boolean(sub && sub.ok), requiresApproval: true, command: sub && sub.command, approval: sub && sub.approval };
    }

    // Modo 'auto' — apenas notificações/leituras sem efeitos destrutivos
    if (rule.ruleKey === 'daily_briefing') {
      const briefing = buildUnifiedBriefing(context);
      rule.lastRunAt = nowMs;
      this.onNotify({ kind: 'system', title: '☀️ Briefing do Dia', body: briefing });
      if (this.provider && this.provider.isReady()) {
        await this.provider.createNotification({ kind: 'system', title: 'Briefing do Dia', body: briefing }).catch(() => {});
      }
      return { ok: true, executed: true, briefing };
    }

    if (rule.ruleKey === 'pending_approvals_reminder') {
      const count = Array.isArray(context.pendingApprovals) ? context.pendingApprovals.length : 0;
      if (count === 0) return { ok: true, skipped: true, reason: 'nothing_pending' };
      rule.lastRunAt = nowMs;
      const body = `Você tem ${count} solicitação(ões) aguardando aprovação no Hub.`;
      this.onNotify({ kind: 'approval_needed', title: '🛡️ Aprovações pendentes', body });
      return { ok: true, executed: true, count };
    }

    return { ok: true, skipped: true, reason: 'no_action' };
  }
}

module.exports = {
  DEFAULT_AUTOMATION_RULES,
  isWithinQuietHours,
  buildUnifiedBriefing,
  AutomationEngine
};
