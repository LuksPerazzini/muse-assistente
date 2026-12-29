'use strict';

const {
  PIPELINE_STAGES,
  CHANNEL_META,
  DEFAULT_STALE_THRESHOLD_MS,
  evaluateReserves,
  checkSourceStaleness,
  buildSevenDayAgenda
} = require('./model.js');
const { PipelineReadAdapter } = require('./read-adapter.js');

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const TIMEZONE_BR = 'America/Sao_Paulo';

/**
 * Adaptador somente-leitura ao vivo para o processo MAIN do Electron (Fatia 1C).
 * Contrato consumido: GET /pipeline/snapshot (docs/painel-esteira-snapshot-contrato.md).
 * - Nunca expõe token ou URL interna nos snapshots, eventos ou mensagens de erro.
 * - Polling de 30s apenas enquanto houver assinante ativo (fechar a janela para o polling).
 * - Em falha de rede/401/503, preserva o último snapshot válido com flag degraded=true.
 */

function formatDateInTz(dateObj, timeZone = TIMEZONE_BR) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(dateObj);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {}
  return dateObj.toISOString().slice(0, 10);
}

function formatTimeInTz(isoStr, timeZone = TIMEZONE_BR) {
  const ms = Date.parse(isoStr || '');
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

function formatElapsedCompact(fromIso, nowMs) {
  const fromMs = Date.parse(fromIso || '');
  if (!Number.isFinite(fromMs) || !Number.isFinite(nowMs)) return '—';
  const diffMin = Math.max(0, Math.floor((nowMs - fromMs) / 60_000));
  if (diffMin < 60) return `${diffMin}m`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function toSafeSnapshotUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function mapRemoteItem(row, nowMs) {
  return {
    id: String(row.id || ''),
    canal: String(row.canal || ''),
    tema: String(row.tema || '—'),
    formato: String(row.formato || '—'),
    etapa: String(row.etapa || 'ideia'),
    agenteResponsavel: String(row.agente_responsavel || '—'),
    prioridade: String(row.prioridade || 'media'),
    arquivos: Array.isArray(row.arquivos) ? row.arquivos.map(String) : [],
    agendadoPara: row.agendado_para || null,
    publicadoEm: row.publicado_em || null,
    tempoNaEtapa: formatElapsedCompact(row.etapa_atualizada_em || row.atualizado_em, nowMs),
    emCurso: Boolean(row.em_curso),
    fonte: row.fonte || null,
    atualizadoEm: row.atualizado_em || null
  };
}

function mapRemoteReserve(row) {
  const meta = CHANNEL_META[row.canal];
  return {
    canal: String(row.canal || ''),
    nomeExibicao: meta ? meta.name : String(row.canal || '—'),
    postsAgendados: typeof row.posts_agendados === 'number' ? row.posts_agendados : null,
    garantidoAte: row.garantido_ate || null,
    observacaoAgenda: row.observacao_agenda || null,
    fonte: row.fonte || null,
    atualizadoEm: row.atualizado_em || null
  };
}

function mapRemoteEvent(row, itemsById) {
  const item = itemsById.get(row.item_id);
  return {
    id: String(row.id || ''),
    itemId: String(row.item_id || ''),
    itemLabel: item ? item.tema : String(row.item_id || '—'),
    canal: String(row.canal || ''),
    deEtapa: row.de_etapa || null,
    paraEtapa: String(row.para_etapa || ''),
    ator: String(row.ator || '—'),
    texto: null,
    hora: formatTimeInTz(row.ocorreu_em),
    ocorreuEm: row.ocorreu_em || null,
    simulado: false
  };
}

function pickLatestSourceUpdatedAt(raw) {
  const timestamps = [];
  for (const r of raw.reserve || []) {
    if (r && r.atualizado_em) timestamps.push(r.atualizado_em);
  }
  for (const it of raw.items || []) {
    if (it && it.atualizado_em) timestamps.push(it.atualizado_em);
  }
  for (const ev of raw.events || []) {
    if (ev && ev.ocorreu_em) timestamps.push(ev.ocorreu_em);
  }
  let bestIso = null;
  let bestMs = -Infinity;
  for (const ts of timestamps) {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = ts;
    }
  }
  return bestIso || raw.generated_at || null;
}

function normalizeRemoteSnapshot(raw, { nowDate = new Date(), staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS } = {}) {
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const referenceDate = formatDateInTz(nowDate, TIMEZONE_BR);
  const sourceEnv = String(raw.source || 'staging');

  const items = Array.isArray(raw.items) ? raw.items.map((row) => mapRemoteItem(row, nowMs)) : [];
  const itemsById = new Map(items.map((it) => [it.id, it]));

  const remoteReserves = Array.isArray(raw.reserve) ? raw.reserve.map(mapRemoteReserve) : [];
  const reserveByChannel = new Map(remoteReserves.map((r) => [r.canal, r]));
  const hasSplitYoutube = reserveByChannel.has('youtube_horizonte_secreto') || reserveByChannel.has('youtube_codigo_mental');
  const displayChannels = hasSplitYoutube
    ? ['tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_secreto', 'youtube_codigo_mental']
    : ['tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo'];
  const orderedReserves = displayChannels.map((chKey) => {
    if (reserveByChannel.has(chKey)) return reserveByChannel.get(chKey);
    return {
      canal: chKey,
      nomeExibicao: CHANNEL_META[chKey].name,
      postsAgendados: null,
      garantidoAte: null,
      observacaoAgenda: null,
      fonte: null,
      atualizadoEm: null
    };
  });

  const reservesEval = evaluateReserves(orderedReserves, referenceDate, items);
  const sourceUpdatedAt = pickLatestSourceUpdatedAt(raw);
  const staleness = checkSourceStaleness(sourceUpdatedAt, nowIso, staleThresholdMs);
  const agenda7d = buildSevenDayAgenda(items, referenceDate);

  // Servidor retorna eventos mais recentes primeiro; para a faixa cronológica mantemos antigo -> novo
  const rawEventsDesc = Array.isArray(raw.events) ? raw.events : [];
  const activity = rawEventsDesc
    .slice()
    .reverse()
    .map((ev) => mapRemoteEvent(ev, itemsById));

  return {
    ok: true,
    readOnly: true,
    mode: 'live',
    degraded: false,
    degradedReason: null,
    degradedAt: null,
    phase: `AO VIVO (${sourceEnv.toUpperCase()})`,
    sourceEnv,
    timezone: TIMEZONE_BR,
    referenceDate,
    referenceNow: nowIso,
    generatedAt: raw.generated_at || nowIso,
    generatedTime: formatTimeInTz(raw.generated_at || nowIso),
    sourceLabel: `Snapshot ao vivo (${sourceEnv})`,
    sourceUpdatedAt,
    sourceUpdatedTime: formatTimeInTz(sourceUpdatedAt),
    staleness,
    stages: PIPELINE_STAGES,
    channels: CHANNEL_META,
    reserves: reservesEval.channels,
    minimumReserve: reservesEval.minimum,
    items,
    agenda7d,
    activity,
    simulationSteps: []
  };
}

function buildEmptyDegradedSnapshot(reason, nowDate) {
  const nowIso = nowDate.toISOString();
  const referenceDate = formatDateInTz(nowDate, TIMEZONE_BR);
  const emptyReserves = Object.keys(CHANNEL_META).map((chKey) => ({
    canal: chKey,
    nomeExibicao: CHANNEL_META[chKey].name,
    postsAgendados: null,
    garantidoAte: null,
    observacaoAgenda: null,
    fonte: null,
    atualizadoEm: null
  }));
  const reservesEval = evaluateReserves(emptyReserves, referenceDate, []);
  return {
    ok: false,
    readOnly: true,
    mode: 'live',
    degraded: true,
    degradedReason: reason,
    degradedAt: nowIso,
    phase: 'AO VIVO · DEGRADADO',
    sourceEnv: 'staging',
    timezone: TIMEZONE_BR,
    referenceDate,
    referenceNow: nowIso,
    generatedAt: null,
    generatedTime: '—',
    sourceLabel: 'Snapshot ao vivo indisponível',
    sourceUpdatedAt: null,
    sourceUpdatedTime: '—',
    staleness: { stale: true, ageMs: null, sinceIso: null },
    stages: PIPELINE_STAGES,
    channels: CHANNEL_META,
    reserves: reservesEval.channels,
    minimumReserve: reservesEval.minimum,
    items: [],
    agenda7d: buildSevenDayAgenda([], referenceDate),
    activity: [],
    simulationSteps: []
  };
}

class LivePipelineReadAdapter extends PipelineReadAdapter {
  constructor({
    snapshotUrl,
    readToken,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
    fetchImpl = globalThis.fetch,
    now = () => new Date()
  } = {}) {
    super();
    this._snapshotUrl = toSafeSnapshotUrl(snapshotUrl);
    this._readToken = typeof readToken === 'string' ? readToken.trim() : '';
    this.pollIntervalMs = Math.max(1000, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
    this.fetchTimeoutMs = Math.max(1000, Number(fetchTimeoutMs) || DEFAULT_FETCH_TIMEOUT_MS);
    this.staleThresholdMs = staleThresholdMs;
    this._fetch = fetchImpl;
    this._now = now;

    this._lastGoodSnapshot = null;
    this._seenEventIds = new Set();
    this._seededEvents = false;
    this._subscribers = new Set();
    this._pollTimer = null;
    this._inFlight = false;
    this._pollCount = 0;
  }

  isPolling() {
    return Boolean(this._pollTimer);
  }

  getSubscriberCount() {
    return this._subscribers.size;
  }

  getPollCount() {
    return this._pollCount;
  }

  _buildDegraded(reason) {
    const nowDate = this._now();
    if (this._lastGoodSnapshot) {
      return {
        ...this._lastGoodSnapshot,
        degraded: true,
        degradedReason: reason,
        degradedAt: nowDate.toISOString(),
        phase: `AO VIVO (${String(this._lastGoodSnapshot.sourceEnv || 'staging').toUpperCase()}) · DEGRADADO`
      };
    }
    return buildEmptyDegradedSnapshot(reason, nowDate);
  }

  async getSnapshot() {
    if (!this._snapshotUrl || !this._readToken) {
      return this._buildDegraded('Configuração local ausente (defina MUSE_PIPELINE_SNAPSHOT_URL e MUSE_PIPELINE_READ_TOKEN).');
    }
    if (typeof this._fetch !== 'function') {
      return this._buildDegraded('Cliente HTTP indisponível no processo principal.');
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => { try { controller.abort(); } catch {} }, this.fetchTimeoutMs)
      : null;

    try {
      this._pollCount += 1;
      const res = await this._fetch(this._snapshotUrl, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'x-pipeline-read-token': this._readToken
        },
        signal: controller ? controller.signal : undefined
      });

      if (!res || !res.ok) {
        const status = res ? res.status : 0;
        if (status === 401) return this._buildDegraded('HTTP 401 (token de leitura recusado).');
        if (status === 503) return this._buildDegraded('HTTP 503 (leitura não configurada no servidor).');
        return this._buildDegraded(`HTTP ${status || 'erro'} ao consultar snapshot.`);
      }

      const raw = await res.json();
      if (!raw || raw.ok !== true || !Array.isArray(raw.items) || !Array.isArray(raw.reserve) || !Array.isArray(raw.events)) {
        return this._buildDegraded('Resposta de snapshot em formato inválido.');
      }

      const normalized = normalizeRemoteSnapshot(raw, {
        nowDate: this._now(),
        staleThresholdMs: this.staleThresholdMs
      });
      this._lastGoodSnapshot = normalized;

      if (!this._seededEvents) {
        for (const ev of normalized.activity) {
          if (ev.id) this._seenEventIds.add(ev.id);
        }
        this._seededEvents = true;
      }

      return normalized;
    } catch (err) {
      const msg = err && err.name === 'AbortError'
        ? 'Tempo limite excedido ao consultar snapshot.'
        : 'Erro de rede ao consultar snapshot.';
      return this._buildDegraded(msg);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  subscribe(onUpdate, { pollIntervalMs } = {}) {
    if (typeof onUpdate !== 'function') return () => {};
    this._subscribers.add(onUpdate);

    if (!this._pollTimer) {
      const interval = Math.max(1000, Number(pollIntervalMs) || this.pollIntervalMs);
      const tick = async () => {
        if (this._subscribers.size === 0 || this._inFlight) return;
        this._inFlight = true;
        try {
          const snapshot = await this.getSnapshot();
          if (this._subscribers.size === 0) return;
          const newEvents = [];
          if (snapshot && !snapshot.degraded && Array.isArray(snapshot.activity)) {
            for (const ev of snapshot.activity) {
              if (ev.id && !this._seenEventIds.has(ev.id)) {
                this._seenEventIds.add(ev.id);
                newEvents.push(ev);
              }
            }
          }
          for (const listener of Array.from(this._subscribers)) {
            try { listener({ snapshot, newEvents }); } catch {}
          }
        } finally {
          this._inFlight = false;
        }
      };

      this._pollTimer = setInterval(tick, interval);
      if (typeof this._pollTimer.unref === 'function') {
        this._pollTimer.unref();
      }
    }

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this._subscribers.delete(onUpdate);
      if (this._subscribers.size === 0) {
        this.stopPolling();
      }
    };
  }

  stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    this._subscribers.clear();
  }
}

module.exports = {
  LivePipelineReadAdapter,
  normalizeRemoteSnapshot,
  DEFAULT_POLL_INTERVAL_MS
};
