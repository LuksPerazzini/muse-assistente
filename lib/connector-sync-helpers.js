'use strict';

/**
 * Extrai lista de itens retornados pelo oauth-broker de forma segura.
 * O broker retorna Array diretamente para gcal.list_events, gmail.list_inbox,
 * outlook.list_events e outlook.list_inbox; também aceita { items } e { value } por compatibilidade.
 */
function extractProviderItems(resData) {
  if (Array.isArray(resData)) return resData;
  if (resData && Array.isArray(resData.items)) return resData.items;
  if (resData && Array.isArray(resData.value)) return resData.value;
  return [];
}

function sanitizeLine(value, maxLen = 140) {
  return String(value || '')
    .replace(/<<<|>>>/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Adapter somente leitura para Google (Google Calendar + Gmail Inbox).
 * - Usa exclusivamente gcal.list_events e gmail.list_inbox (escopos readonly).
 * - Nunca persiste corpo/snippet de e-mail no barramento de eventos.
 * - Atualiza readCache em memória para a aba Mail/Agenda e contexto da IA (texto/voz).
 */
function createGoogleReadAdapter({ hubConnectors, isCloudConnected, readCache = new Map() } = {}) {
  return {
    sync: async () => {
      if (!hubConnectors || (typeof isCloudConnected === 'function' && !isCloudConnected())) {
        return { events: [], nextCursor: null };
      }

      const [calRes, mailRes] = await Promise.all([
        hubConnectors.invokeTool('google', 'gcal.list_events', { maxResults: 5 }),
        hubConnectors.invokeTool('google', 'gmail.list_inbox', { limit: 5 })
      ]);

      const calOk = Boolean(calRes && calRes.ok);
      const mailOk = Boolean(mailRes && mailRes.ok);
      if (!calOk && !mailOk) {
        throw new Error(
          (calRes && calRes.error) ||
          (mailRes && mailRes.error) ||
          'Falha na sincronização somente leitura do Google.'
        );
      }

      const calItems = calOk ? extractProviderItems(calRes.data).slice(0, 5) : [];
      const mailItems = mailOk ? extractProviderItems(mailRes.data).slice(0, 5) : [];

      const calendarSummary = calItems.map((item) => ({
        id: String((item && item.id) || ''),
        title: sanitizeLine((item && (item.summary || item.subject)) || 'Compromisso na agenda', 120),
        start: sanitizeLine((item && item.start && (item.start.dateTime || item.start.date)) || '', 40),
        updatedAt: sanitizeLine((item && (item.updated || item.lastModifiedDateTime)) || '', 40)
      }));

      const gmailSummary = mailItems.map((item) => ({
        id: String((item && item.id) || ''),
        subject: sanitizeLine((item && item.subject) || '(sem assunto)', 120),
        from: sanitizeLine((item && item.from) || '', 100),
        date: sanitizeLine((item && item.date) || '', 48)
      }));

      readCache.set('google', {
        fetchedAt: new Date().toISOString(),
        calendar: calendarSummary,
        gmail: gmailSummary,
        calendarError: calOk ? null : sanitizeLine((calRes && calRes.error) || 'Falha ao ler agenda.', 140),
        gmailError: mailOk ? null : sanitizeLine((mailRes && mailRes.error) || 'Falha ao ler Gmail.', 140)
      });

      const events = [];
      for (const ev of calendarSummary) {
        events.push({
          type: 'calendar.event_upcoming',
          priority: 'important',
          sensitivity: 'personal',
          title: ev.title,
          summary: 'Compromisso identificado na agenda conectada.',
          externalRef: ev.id ? `google:event:${ev.id}` : null,
          scheduledAt: ev.start,
          updatedAt: ev.updatedAt
        });
      }
      for (const mail of gmailSummary) {
        // Sem corpo/snippet persistido: apenas referência estável para dedup e metadado mínimo seguro
        events.push({
          type: 'mail.important_received',
          priority: 'info',
          sensitivity: 'personal',
          title: mail.subject,
          summary: 'E-mail recente identificado no Gmail (somente leitura).',
          externalRef: mail.id ? `google:mail:${mail.id}` : null,
          updatedAt: mail.date
        });
      }

      return { events, nextCursor: new Date().toISOString() };
    }
  };
}

function createMicrosoftReadAdapter({ hubConnectors, isCloudConnected, readCache = new Map() } = {}) {
  return {
    sync: async () => {
      if (!hubConnectors || (typeof isCloudConnected === 'function' && !isCloudConnected())) {
        return { events: [], nextCursor: null };
      }
      const res = await hubConnectors.invokeTool('microsoft', 'outlook.list_events', { maxResults: 5 });
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Falha na sincronização do Outlook 365.');
      }
      const rawItems = extractProviderItems(res.data).slice(0, 5);
      const calendarSummary = rawItems.map((item) => ({
        id: String((item && item.id) || ''),
        title: sanitizeLine((item && (item.subject || item.summary)) || 'Compromisso na agenda', 120),
        start: sanitizeLine((item && item.start && (item.start.dateTime || item.start.date)) || '', 40),
        updatedAt: sanitizeLine((item && (item.lastModifiedDateTime || item.updated)) || '', 40)
      }));

      readCache.set('microsoft', {
        fetchedAt: new Date().toISOString(),
        calendar: calendarSummary,
        gmail: [],
        calendarError: null,
        gmailError: null
      });

      const events = calendarSummary.map((ev) => ({
        type: 'calendar.event_upcoming',
        priority: 'important',
        sensitivity: 'personal',
        title: ev.title,
        summary: 'Compromisso identificado na agenda conectada.',
        externalRef: ev.id ? `microsoft:event:${ev.id}` : null,
        scheduledAt: ev.start,
        updatedAt: ev.updatedAt
      }));
      return { events, nextCursor: new Date().toISOString() };
    }
  };
}

/**
 * Sincroniza conectores ativos respeitando pausa real (nunca chama broker se pausado).
 * Usa connectorRuntime.connect(...) corretamente para transicionar de disconnected -> connected.
 */
async function syncConnectedProviders({
  connectorRuntime,
  hubConnectors,
  isCloudConnected,
  hubEventBus = null,
  voiceOrchestrator = null,
  getVoiceContext = null,
  targetProvider = null,
  force = false,
  onError = null
} = {}) {
  if (!connectorRuntime || !hubConnectors || (typeof isCloudConnected === 'function' && !isCloudConnected())) {
    return { ok: false, offline: true, synced: [], skippedPaused: [], errors: [] };
  }

  const synced = [];
  const skippedPaused = [];
  const errors = [];

  try {
    const live = await hubConnectors.listConnections();
    const rows = (live && Array.isArray(live.connections)) ? live.connections : [];
    const target = targetProvider ? String(targetProvider).toLowerCase() : null;

    for (const row of rows) {
      if (target && row.provider !== target) continue;
      if (row.status !== 'active') continue;

      const snap = connectorRuntime.getSnapshot(row.provider);
      if (!snap) continue;
      if (snap.paused) {
        skippedPaused.push(row.provider);
        continue;
      }

      if (snap.status !== 'connected') {
        connectorRuntime.connect(row.provider, {
          accountEmail: row.accountMasked || '',
          grantedScopes: Array.isArray(row.scopes) ? row.scopes : []
        });
      }

      const syncRes = await connectorRuntime.sync(row.provider, { force: Boolean(force) });
      if (syncRes && syncRes.ok) {
        const newEvents = Array.isArray(syncRes.emitted)
          ? syncRes.emitted.filter((p) => p && p.ok && !p.deduplicated).map((p) => p.event).filter(Boolean)
          : [];
        const emittedCount = newEvents.length;
        synced.push({
          provider: row.provider,
          emitted: emittedCount,
          cached: Boolean(syncRes.fromCache || syncRes.cached)
        });
        if (emittedCount > 0 && voiceOrchestrator) {
          const ctx = typeof getVoiceContext === 'function' ? getVoiceContext() : {};
          for (const ev of newEvents) {
            Promise.resolve(voiceOrchestrator.processEvent(ev, ctx)).catch(() => {});
          }
        }
      } else if (syncRes && syncRes.paused) {
        skippedPaused.push(row.provider);
      } else {
        errors.push({ provider: row.provider, error: (syncRes && syncRes.error) || 'Erro de sincronização.' });
      }
    }

    return { ok: true, synced, skippedPaused, errors };
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return { ok: false, synced, skippedPaused, errors: [{ provider: targetProvider || 'all', error: 'Falha ao sincronizar conectores.' }] };
  }
}

/**
 * Monta bloco de contexto para a IA (texto e voz) refletindo o estado real dos conectores
 * e os últimos metadados lidos (somente leitura), sem inventar acesso quando desconectado/pausado.
 */
function buildConnectedServicesPromptContext({ connectorRuntime, readCache = new Map() } = {}) {
  const snapshots = connectorRuntime && typeof connectorRuntime.listSnapshots === 'function'
    ? connectorRuntime.listSnapshots()
    : [];
  const googleSnap = snapshots.find((s) => s.id === 'google') || null;
  const msSnap = snapshots.find((s) => s.id === 'microsoft') || null;
  const lines = [];

  if (googleSnap && googleSnap.status === 'connected') {
    if (googleSnap.paused) {
      lines.push('- Google (Gmail e Google Agenda): CONECTADO em modo SOMENTE LEITURA, mas atualmente PAUSADO pelo usuário. Informe que está pausado e que pode ser retomado na aba Conexões; não invente e-mails ou compromissos.');
    } else {
      const cache = readCache.get('google') || null;
      lines.push('- Google (Gmail e Google Agenda): CONECTADO e ATIVO em modo SOMENTE LEITURA (você TEM acesso aos resumos reais abaixo; NÃO diga que não possui acesso à agenda ou ao Gmail; lembre-se apenas que envio/escrita externa exige aprovação separada).');
      if (cache && cache.fetchedAt) {
        lines.push(`  Última leitura Google: ${cache.fetchedAt}`);
        if (cache.calendar && cache.calendar.length > 0) {
          lines.push('  Próximos compromissos da Google Agenda:');
          for (const ev of cache.calendar.slice(0, 5)) {
            lines.push(`    * ${sanitizeLine(ev.title, 100)}${ev.start ? ` (${sanitizeLine(ev.start, 32)})` : ''}`);
          }
        } else {
          lines.push(`  Google Agenda: ${cache.calendarError ? `erro na leitura (${cache.calendarError})` : 'nenhum compromisso próximo encontrado na última leitura.'}`);
        }
        if (cache.gmail && cache.gmail.length > 0) {
          lines.push('  Últimos e-mails do Gmail (metadados somente leitura):');
          for (const m of cache.gmail.slice(0, 5)) {
            lines.push(`    * ${sanitizeLine(m.subject, 100)}${m.from ? ` — de ${sanitizeLine(m.from, 70)}` : ''}${m.date ? ` (${sanitizeLine(m.date, 32)})` : ''}`);
          }
        } else {
          lines.push(`  Gmail: ${cache.gmailError ? `erro na leitura (${cache.gmailError})` : 'nenhum e-mail recente listado na última leitura.'}`);
        }
      } else {
        lines.push('  Leitura inicial de Agenda/Gmail ainda em sincronização; oriente atualizar na aba Mail se desejar ver os itens agora.');
      }
    }
  } else {
    lines.push('- Google (Gmail e Google Agenda): desconectado no momento.');
  }

  if (msSnap && msSnap.status === 'connected') {
    lines.push(msSnap.paused
      ? '- Outlook 365 (trabalho): conectado, porém pausado pelo usuário.'
      : '- Outlook 365 (trabalho): conectado em modo somente leitura/rascunho.');
  } else {
    lines.push('- Outlook 365 (trabalho): desconectado (uso via rascunho manual no Outlook).');
  }

  return `Conectores externos (estado real atual):\n${lines.join('\n')}`;
}

module.exports = {
  extractProviderItems,
  createGoogleReadAdapter,
  createMicrosoftReadAdapter,
  syncConnectedProviders,
  buildConnectedServicesPromptContext
};
