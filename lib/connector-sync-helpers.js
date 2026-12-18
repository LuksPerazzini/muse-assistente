'use strict';

const path = require('node:path');

const CONNECTOR_PREFS_FILENAME = 'connector-prefs.json';
const DEFAULT_MAX_CACHE_AGE_MS = 15 * 60 * 1000;
const DEFAULT_SYNC_COOLDOWN_MS = 3000;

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

/**
 * Sanitização anti-injeção para strings externas (assunto de e-mail, remetente, título de evento).
 * Remove delimitadores de bloco (<USER_DATA>, </USER_DATA>, <<<, >>>), caracteres < e >
 * e quebras de linha/controle antes de injetar no prompt do sistema.
 */
function sanitizeLine(value, maxLen = 140) {
  return String(value || '')
    .replace(/<\/?\s*user_data\s*>/gi, ' ')
    .replace(/<<<|>>>/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u061C\uFEFF]/g, '')
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Persistência segura (atômica via storage._readJson/_writeJson) do estado pausado por conector.
 * Não guarda nenhum segredo ou token — apenas { paused: { google: true/false } }.
 */
function getConnectorPrefsPath(storage) {
  if (!storage || !storage.dir) return null;
  return path.join(storage.dir, CONNECTOR_PREFS_FILENAME);
}

function loadPersistedPausedMap(storage) {
  const filePath = getConnectorPrefsPath(storage);
  if (!filePath || typeof storage._readJson !== 'function') return {};
  const raw = storage._readJson(filePath, { paused: {} });
  const src = raw && typeof raw === 'object' && raw.paused && typeof raw.paused === 'object' ? raw.paused : {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const key = String(k || '').trim().toLowerCase();
    if (key) out[key] = Boolean(v);
  }
  return out;
}

function savePersistedPausedState(storage, provider, paused) {
  const cleanProvider = String(provider || '').trim().toLowerCase();
  const filePath = getConnectorPrefsPath(storage);
  if (!cleanProvider || !filePath || typeof storage._writeJson !== 'function') return false;
  const current = loadPersistedPausedMap(storage);
  current[cleanProvider] = Boolean(paused);
  storage._writeJson(filePath, { paused: current, updatedAt: new Date().toISOString() });
  return true;
}

function hydratePausedConnectors(connectorRuntime, storage) {
  if (!connectorRuntime || !storage) return {};
  const pausedMap = loadPersistedPausedMap(storage);
  for (const [provider, isPaused] of Object.entries(pausedMap)) {
    if (isPaused && connectorRuntime.getSnapshot(provider)) {
      connectorRuntime.setPaused(provider, true);
    }
  }
  return pausedMap;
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
        const errMsg = sanitizeLine(
          (calRes && calRes.error) ||
          (mailRes && mailRes.error) ||
          'Falha na sincronização somente leitura do Google.',
          140
        );
        const prev = readCache.get('google') || null;
        if (prev) {
          readCache.set('google', {
            ...prev,
            lastSyncError: errMsg,
            lastSyncFailedAt: new Date().toISOString()
          });
        }
        throw new Error(errMsg);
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
        gmailError: mailOk ? null : sanitizeLine((mailRes && mailRes.error) || 'Falha ao ler Gmail.', 140),
        lastSyncError: null,
        lastSyncFailedAt: null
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
        const errMsg = sanitizeLine((res && res.error) || 'Falha na sincronização do Outlook 365.', 140);
        const prev = readCache.get('microsoft') || null;
        if (prev) {
          readCache.set('microsoft', { ...prev, lastSyncError: errMsg, lastSyncFailedAt: new Date().toISOString() });
        }
        throw new Error(errMsg);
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
        gmailError: null,
        lastSyncError: null,
        lastSyncFailedAt: null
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
 * Se um conector ficar inativo/revogado/expirado fora do app, reflete o estado no runtime
 * e limpa o cache antigo para a IA não afirmar acesso ativo indevidamente.
 */
async function syncConnectedProviders({
  connectorRuntime,
  hubConnectors,
  isCloudConnected,
  hubEventBus = null,
  voiceOrchestrator = null,
  getVoiceContext = null,
  readCache = null,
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
      const snap = connectorRuntime.getSnapshot(row.provider);
      if (!snap) continue;

      if (row.status !== 'active') {
        // Desconexão / revogação / expiração externa: invalida cache antigo, purga eventos derivados e atualiza runtime
        if (readCache) readCache.delete(row.provider);
        if (hubEventBus && typeof hubEventBus.purgeBySource === 'function') {
          hubEventBus.purgeBySource(row.provider);
        }
        if (snap.status === 'connected') {
          if (row.status === 'revoked') {
            await connectorRuntime.revoke(row.provider, { dataMode: 'purge' });
          } else {
            connectorRuntime.markExpired(row.provider, row.lastError || `Conexão ${row.status}`);
          }
        }
        continue;
      }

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
        const errMsg = sanitizeLine((syncRes && syncRes.error) || 'Erro de sincronização.', 140);
        if (readCache && readCache.has(row.provider)) {
          const prev = readCache.get(row.provider);
          readCache.set(row.provider, {
            ...prev,
            lastSyncError: errMsg,
            lastSyncFailedAt: new Date().toISOString()
          });
        }
        errors.push({ provider: row.provider, error: errMsg });
      }
    }

    return { ok: true, synced, skippedPaused, errors };
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return { ok: false, synced, skippedPaused, errors: [{ provider: targetProvider || 'all', error: 'Falha ao sincronizar conectores.' }] };
  }
}

/**
 * Controlador com mutex serializado único (evita corrida cross-key entre __all__ e provedor específico),
 * fila de reexecução quando um force:true chega durante um sync em andamento, e cooldown curto para não-forçados.
 */
function createConnectorSyncController({
  connectorRuntime,
  hubConnectors,
  isCloudConnected,
  hubEventBus = null,
  voiceOrchestrator = null,
  getVoiceContext = null,
  readCache = null,
  minCooldownMs = DEFAULT_SYNC_COOLDOWN_MS,
  now = () => Date.now(),
  onError = null
} = {}) {
  let activeSync = null; // { promise, targetProvider, force }
  let pendingFollowUp = null; // { promise, targetProvider }
  const lastCompletedAt = new Map();

  function recordCompletion(targetProvider) {
    const ts = now();
    const key = targetProvider || '__all__';
    lastCompletedAt.set(key, ts);
  }

  function isInCooldown(targetProvider) {
    if (minCooldownMs <= 0) return false;
    const nowTs = now();
    const allTs = lastCompletedAt.get('__all__') || 0;
    if (nowTs - allTs < minCooldownMs) return true;
    if (targetProvider) {
      const provTs = lastCompletedAt.get(targetProvider) || 0;
      if (nowTs - provTs < minCooldownMs) return true;
    }
    return false;
  }

  function startSync(targetProvider, force) {
    const promise = syncConnectedProviders({
      connectorRuntime,
      hubConnectors,
      isCloudConnected,
      hubEventBus,
      voiceOrchestrator,
      getVoiceContext,
      readCache,
      targetProvider,
      force,
      onError
    }).finally(() => {
      recordCompletion(targetProvider);
      if (activeSync && activeSync.promise === promise) {
        activeSync = null;
      }
    });
    activeSync = { promise, targetProvider, force: Boolean(force) };
    return promise;
  }

  async function run({ targetProvider = null, force = false } = {}) {
    const cleanTarget = targetProvider ? String(targetProvider).toLowerCase() : null;
    const isForced = Boolean(force);

    if (activeSync) {
      const coversTarget = activeSync.targetProvider === null || activeSync.targetProvider === cleanTarget;
      // Chamada não-forçada coberta pelo sync em andamento: coalesce sem abrir chamada paralela
      if (!isForced && coversTarget) {
        return activeSync.promise;
      }
      // Chamada forçada chegando durante sync em andamento (ex.: retomada/Atualizar):
      // serializa logo após o sync atual terminar, lendo o alvo mutável (pode ser ampliado para __all__).
      if (!pendingFollowUp) {
        const prevPromise = activeSync.promise;
        const entry = { promise: null, targetProvider: cleanTarget };
        pendingFollowUp = entry;
        entry.promise = prevPromise.catch(() => {}).then(() => {
          const targetToRun = entry.targetProvider;
          if (pendingFollowUp === entry) pendingFollowUp = null;
          return startSync(targetToRun, true);
        });
      } else if (cleanTarget === null || (pendingFollowUp.targetProvider !== null && pendingFollowUp.targetProvider !== cleanTarget)) {
        // Amplia o follow-up pendente para cobrir todos os provedores
        pendingFollowUp.targetProvider = null;
      }
      return pendingFollowUp.promise;
    }

    if (!isForced && isInCooldown(cleanTarget)) {
      return { ok: true, coalesced: true, synced: [], skippedPaused: [], errors: [] };
    }

    return startSync(cleanTarget, isForced);
  }

  return { run };
}

/**
 * Monta bloco de contexto para a IA (texto e voz) refletindo o estado real dos conectores,
 * idade do cache e falhas de sincronização, sem inventar acesso quando desconectado/pausado/revogado.
 */
function buildConnectedServicesPromptContext({
  connectorRuntime,
  readCache = new Map(),
  maxCacheAgeMs = DEFAULT_MAX_CACHE_AGE_MS,
  now = () => Date.now()
} = {}) {
  const snapshots = connectorRuntime && typeof connectorRuntime.listSnapshots === 'function'
    ? connectorRuntime.listSnapshots()
    : [];
  const googleSnap = snapshots.find((s) => s.id === 'google') || null;
  const msSnap = snapshots.find((s) => s.id === 'microsoft') || null;
  const lines = [];

  if (googleSnap && (googleSnap.status === 'expired' || googleSnap.status === 'revoked' || googleSnap.status === 'error')) {
    lines.push(`- Google (Gmail e Google Agenda): INATIVO (${sanitizeLine(googleSnap.status, 24)}). Não afirme que está conectado nem use dados antigos; oriente o usuário a reconectar na aba Conexões.`);
  } else if (googleSnap && googleSnap.paused) {
    lines.push('- Google (Gmail e Google Agenda): PAUSADO pelo usuário (sincronização bloqueada). Informe que está pausado e que pode ser retomado na aba Conexões; não invente e-mails ou compromissos.');
  } else if (googleSnap && googleSnap.status === 'connected') {
    const cache = readCache.get('google') || null;
    const fetchedMs = cache && cache.fetchedAt ? Date.parse(cache.fetchedAt) : NaN;
    const ageMs = Number.isFinite(fetchedMs) ? Math.max(0, now() - fetchedMs) : null;
    const isStale = ageMs !== null && ageMs > maxCacheAgeMs;
    const syncErr = (cache && cache.lastSyncError) || (googleSnap.health && googleSnap.health.lastError) || null;

    if (syncErr || isStale) {
      const ageMin = ageMs !== null ? Math.round(ageMs / 60_000) : null;
      const reasonParts = [];
      if (isStale) reasonParts.push(`cache antigo (há ${ageMin} min)`);
      if (syncErr) reasonParts.push(`última sincronização falhou: ${sanitizeLine(syncErr, 100)}`);
      lines.push(`- Google (Gmail e Google Agenda): CONECTADO em modo SOMENTE LEITURA, mas com AVISO (${reasonParts.join('; ')}). Avise explicitamente o usuário que os dados abaixo podem estar desatualizados ou indisponíveis no momento e sugira atualizar/reconectar.`);
    } else {
      lines.push('- Google (Gmail e Google Agenda): CONECTADO e ATIVO em modo SOMENTE LEITURA (você TEM acesso aos resumos reais abaixo; NÃO diga que não possui acesso à agenda ou ao Gmail; lembre-se apenas que envio/escrita externa exige aprovação separada).');
    }

    if (cache && cache.fetchedAt) {
      lines.push(`  Última leitura Google: ${sanitizeLine(cache.fetchedAt, 40)}`);
      if (cache.calendar && cache.calendar.length > 0) {
        lines.push('  Próximos compromissos da Google Agenda:');
        for (const ev of cache.calendar.slice(0, 5)) {
          lines.push(`    * ${sanitizeLine(ev.title, 100)}${ev.start ? ` (${sanitizeLine(ev.start, 32)})` : ''}`);
        }
      } else {
        lines.push(`  Google Agenda: ${cache.calendarError ? `erro na leitura (${sanitizeLine(cache.calendarError, 100)})` : 'nenhum compromisso próximo encontrado na última leitura.'}`);
      }
      if (cache.gmail && cache.gmail.length > 0) {
        lines.push('  Últimos e-mails do Gmail (metadados somente leitura):');
        for (const m of cache.gmail.slice(0, 5)) {
          lines.push(`    * ${sanitizeLine(m.subject, 100)}${m.from ? ` — de ${sanitizeLine(m.from, 70)}` : ''}${m.date ? ` (${sanitizeLine(m.date, 32)})` : ''}`);
        }
      } else {
        lines.push(`  Gmail: ${cache.gmailError ? `erro na leitura (${sanitizeLine(cache.gmailError, 100)})` : 'nenhum e-mail recente listado na última leitura.'}`);
      }
    } else {
      lines.push('  Leitura inicial de Agenda/Gmail ainda em sincronização; oriente atualizar na aba Mail se desejar ver os itens agora.');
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
  sanitizeLine,
  extractProviderItems,
  loadPersistedPausedMap,
  savePersistedPausedState,
  hydratePausedConnectors,
  createGoogleReadAdapter,
  createMicrosoftReadAdapter,
  syncConnectedProviders,
  createConnectorSyncController,
  buildConnectedServicesPromptContext
};
