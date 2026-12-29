'use strict';

const PIPELINE_STAGES = Object.freeze([
  Object.freeze({ key: 'ideia', label: 'Ideia', highlight: false }),
  Object.freeze({ key: 'roteiro', label: 'Roteiro', highlight: false }),
  Object.freeze({ key: 'audio', label: 'Áudio', highlight: false }),
  Object.freeze({ key: 'montagem', label: 'Montagem', highlight: false }),
  Object.freeze({ key: 'revisao', label: 'Revisão', highlight: false }),
  Object.freeze({ key: 'aprovacao_lucas', label: 'Aprovação', highlight: true }),
  Object.freeze({ key: 'agendado', label: 'Agendado', highlight: false }),
  Object.freeze({ key: 'publicado', label: 'Publicado', highlight: false })
]);

const STAGE_KEYS = new Set(PIPELINE_STAGES.map((s) => s.key));

const CHANNEL_META = Object.freeze({
  tiktok_dentroem3d: Object.freeze({
    id: 'tiktok_dentroem3d',
    name: 'TikTok @dentroem3d',
    shortName: 'TikTok',
    handle: '@dentroem3d',
    color: '#2dd4bf'
  }),
  instagram_futureaihub1: Object.freeze({
    id: 'instagram_futureaihub1',
    name: 'Instagram @futureaihub1',
    shortName: 'Instagram',
    handle: '@futureaihub1',
    color: '#f472b6'
  }),
  youtube_horizonte_codigo: Object.freeze({
    id: 'youtube_horizonte_codigo',
    name: 'YouTube Horizonte + Código',
    shortName: 'YouTube',
    handle: 'Horizonte + Código',
    color: '#f87171'
  }),
  youtube_horizonte_secreto: Object.freeze({
    id: 'youtube_horizonte_secreto',
    name: 'YouTube Horizonte Secreto',
    shortName: 'YT Horizonte',
    handle: 'Horizonte Secreto',
    color: '#f87171'
  }),
  youtube_codigo_mental: Object.freeze({
    id: 'youtube_codigo_mental',
    name: 'YouTube Código Mental',
    shortName: 'YT Código',
    handle: 'Código Mental',
    color: '#fb923c'
  })
});

const DEFAULT_STALE_THRESHOLD_MS = 30 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEZONE_BR = 'America/Sao_Paulo';
const WEEKDAYS_PT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function parseIsoDateUtc(dateStr) {
  if (typeof dateStr !== 'string') return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

function formatIsoDateUtc(dt) {
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateBr(dateStr) {
  const dt = parseIsoDateUtc(dateStr);
  if (!dt) return '—';
  const d = String(dt.getUTCDate()).padStart(2, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  return `${d}/${m}/${y}`;
}

function extractIsoLocalParts(isoStr, timeZone = TIMEZONE_BR) {
  if (typeof isoStr !== 'string') return null;
  const trimmed = isoStr.trim();
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/);
  if (!match) return null;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;

  // Se houver fuso explícito (ex.: Z ou +00:00 vindo do Supabase), converte para America/Sao_Paulo.
  if (match[3]) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      }).formatToParts(new Date(parsedMs));
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      const hh = parts.find((p) => p.type === 'hour')?.value;
      const mm = parts.find((p) => p.type === 'minute')?.value;
      if (y && m && d && hh && mm) {
        return {
          date: `${y}-${m}-${d}`,
          time: `${hh}:${mm}`,
          ms: parsedMs
        };
      }
    } catch {}
  }

  return {
    date: match[1],
    time: match[2],
    ms: parsedMs
  };
}

function formatDateTimeBrInTz(isoStr, timeZone = TIMEZONE_BR) {
  const parts = extractIsoLocalParts(isoStr, timeZone);
  if (!parts) return '—';
  const [y, m, d] = parts.date.split('-');
  return `${d}/${m}/${y} ${parts.time}`;
}

function formatScheduledShortInTz(isoStr, timeZone = TIMEZONE_BR) {
  const parts = extractIsoLocalParts(isoStr, timeZone);
  if (!parts) return null;
  const [, m, d] = parts.date.split('-');
  return `${d}/${m} ${parts.time}`;
}

/**
 * Calcula dias corridos de cobertura entre referenceDate e garantidoAte (inclusivo).
 * Ex.: 2026-12-28 até 2027-01-02 => 6 dias.
 * Retorna null se faltar data válida (UI exibe "—", nunca número inventado).
 */
function computeReserveDays(referenceDateStr, garantidoAteStr) {
  const refDt = parseIsoDateUtc(referenceDateStr);
  const endDt = parseIsoDateUtc(garantidoAteStr);
  if (!refDt || !endDt) return null;
  const diffDays = Math.floor((endDt.getTime() - refDt.getTime()) / DAY_MS);
  if (diffDays < 0) return 0;
  return diffDays + 1;
}

/**
 * Semáforo visual da reserva (Fase 0: apenas visual, sem disparar alertas):
 * < 3 dias => 'critical' (vermelho)
 * 3..5 dias => 'warning' (âmbar)
 * > 5 dias => 'ok' (neutro)
 * sem fonte => 'unknown'
 */
function classifyReserveAlert(days) {
  if (days === null || days === undefined || !Number.isFinite(days)) {
    return 'unknown';
  }
  if (days < 3) return 'critical';
  if (days <= 5) return 'warning';
  return 'ok';
}

function evaluateReserves(reserves, referenceDateStr, items = null) {
  const list = Array.isArray(reserves) ? reserves : [];
  const itemList = Array.isArray(items) ? items : null;
  const refDt = parseIsoDateUtc(referenceDateStr);

  const enriched = list.map((entry) => {
    const meta = CHANNEL_META[entry.canal] || {
      id: entry.canal || 'unknown',
      name: entry.nomeExibicao || entry.canal || '—',
      shortName: entry.canal || '—',
      handle: '',
      color: '#94a3b8'
    };
    const computedDays = entry.garantidoAte
      ? computeReserveDays(referenceDateStr, entry.garantidoAte)
      : (typeof entry.diasDeReserva === 'number' && Number.isFinite(entry.diasDeReserva)
        ? entry.diasDeReserva
        : null);
    const alertLevel = classifyReserveAlert(computedDays);
    const postsAgendados = typeof entry.postsAgendados === 'number' && Number.isFinite(entry.postsAgendados)
      ? entry.postsAgendados
      : null;

    // Itens em outras etapas não contam como reserva.
    // Canais com pacote semanal sem datas individuais (observacaoAgenda) não são comparados item-a-item.
    let scheduledCardsCount = null;
    let reserveDivergence = null;
    if (itemList && !entry.observacaoAgenda) {
      const endDt = parseIsoDateUtc(entry.garantidoAte);
      scheduledCardsCount = itemList.filter((it) => {
        if (!it || it.canal !== meta.id || it.etapa !== 'agendado' || !it.agendadoPara) return false;
        const parts = extractIsoLocalParts(it.agendadoPara);
        if (!parts) return false;
        const itemDt = parseIsoDateUtc(parts.date);
        if (!itemDt) return false;
        if (refDt && itemDt.getTime() < refDt.getTime()) return false;
        if (endDt && itemDt.getTime() > endDt.getTime()) return false;
        return true;
      }).length;

      if (postsAgendados !== null && scheduledCardsCount !== postsAgendados) {
        reserveDivergence = {
          expected: postsAgendados,
          actual: scheduledCardsCount,
          message: `Divergência: reserva ${postsAgendados} vs ${scheduledCardsCount} em Agendado`
        };
      }
    }

    return {
      canal: meta.id,
      nomeExibicao: entry.nomeExibicao || meta.name,
      cor: entry.cor || meta.color,
      postsAgendados,
      scheduledCardsCount,
      reserveDivergence,
      garantidoAte: entry.garantidoAte || null,
      garantidoAteBr: formatDateBr(entry.garantidoAte),
      diasDeReserva: computedDays,
      alertLevel,
      observacaoAgenda: entry.observacaoAgenda || null,
      fonte: entry.fonte || null,
      atualizadoEm: entry.atualizadoEm || null
    };
  });

  const validDays = enriched
    .map((r) => r.diasDeReserva)
    .filter((d) => typeof d === 'number' && Number.isFinite(d));
  const minDays = validDays.length > 0 ? Math.min(...validDays) : null;

  return {
    channels: enriched,
    minimum: {
      diasDeReserva: minDays,
      alertLevel: classifyReserveAlert(minDays),
      ruleLabel: 'alerta se cair < 3 dias'
    }
  };
}

function checkSourceStaleness(sourceUpdatedAtIso, referenceNowIso, thresholdMs = DEFAULT_STALE_THRESHOLD_MS) {
  const updatedMs = Date.parse(sourceUpdatedAtIso || '');
  const nowMs = Date.parse(referenceNowIso || '');
  if (!Number.isFinite(updatedMs) || !Number.isFinite(nowMs)) {
    return { stale: true, ageMs: null, sinceIso: sourceUpdatedAtIso || null };
  }
  const ageMs = Math.max(0, nowMs - updatedMs);
  return {
    stale: ageMs > thresholdMs,
    ageMs,
    sinceIso: sourceUpdatedAtIso
  };
}

function normalizeTopicForConflict(tema) {
  if (typeof tema !== 'string') return '';
  return tema
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^\(exemplo\)\s*/i, '')
    .replace(/^#\d+\s*/, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Monta a agenda de 7 dias corridos a partir de startDateStr (YYYY-MM-DD),
 * ordenando cada dia cronologicamente por horário (e desempate determinístico por canal/id)
 * e sinalizando duplicidade de tema entre redes diferentes no mesmo dia.
 */
function buildSevenDayAgenda(items, startDateStr) {
  const startDt = parseIsoDateUtc(startDateStr);
  if (!startDt) return [];

  const buckets = [];
  const byDate = new Map();

  for (let i = 0; i < 7; i += 1) {
    const dt = new Date(startDt.getTime() + i * DAY_MS);
    const isoDate = formatIsoDateUtc(dt);
    const dayNum = String(dt.getUTCDate()).padStart(2, '0');
    const label = `${WEEKDAYS_PT[dt.getUTCDay()]} ${dayNum}`;
    const bucket = {
      date: isoDate,
      label,
      isToday: i === 0,
      hasDuplicateTopic: false,
      entries: []
    };
    buckets.push(bucket);
    byDate.set(isoDate, bucket);
  }

  const list = Array.isArray(items) ? items : [];
  for (const item of list) {
    if (!item || item.etapa === 'publicado' || !item.agendadoPara) continue;
    const parts = extractIsoLocalParts(item.agendadoPara);
    if (!parts) continue;
    const bucket = byDate.get(parts.date);
    if (!bucket) continue;
    const meta = CHANNEL_META[item.canal] || { shortName: item.canal || '—', color: '#94a3b8' };
    bucket.entries.push({
      id: item.id,
      canal: item.canal,
      canalCurto: meta.shortName,
      cor: meta.color,
      hora: parts.time,
      tema: item.tema || '—',
      formato: item.formato || '—',
      etapa: item.etapa,
      sortMs: parts.ms,
      normalizedTopic: normalizeTopicForConflict(item.tema),
      duplicateTopic: false
    });
  }

  for (const bucket of buckets) {
    bucket.entries.sort((a, b) => {
      if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
      const chanCmp = String(a.canal).localeCompare(String(b.canal));
      if (chanCmp !== 0) return chanCmp;
      return String(a.id).localeCompare(String(b.id));
    });

    const topicChannels = new Map();
    for (const entry of bucket.entries) {
      if (!entry.normalizedTopic) continue;
      if (!topicChannels.has(entry.normalizedTopic)) {
        topicChannels.set(entry.normalizedTopic, new Set());
      }
      topicChannels.get(entry.normalizedTopic).add(entry.canal);
    }

    for (const entry of bucket.entries) {
      const channels = topicChannels.get(entry.normalizedTopic);
      if (channels && channels.size > 1) {
        entry.duplicateTopic = true;
        bucket.hasDuplicateTopic = true;
      }
    }
  }

  return buckets;
}

module.exports = {
  PIPELINE_STAGES,
  STAGE_KEYS,
  CHANNEL_META,
  DEFAULT_STALE_THRESHOLD_MS,
  TIMEZONE_BR,
  parseIsoDateUtc,
  formatDateBr,
  extractIsoLocalParts,
  formatDateTimeBrInTz,
  formatScheduledShortInTz,
  computeReserveDays,
  classifyReserveAlert,
  evaluateReserves,
  checkSourceStaleness,
  normalizeTopicForConflict,
  buildSevenDayAgenda
};
