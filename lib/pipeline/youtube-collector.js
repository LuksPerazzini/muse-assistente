'use strict';

const {
  PipelineReporter,
  compactDateYmd,
  slugifyShort,
  buildDedupKey
} = require('./reporter.js');

/**
 * Coletor semanal somente-leitura para os canais de YouTube (Fatia 1E):
 * - Horizonte Secreto (youtube_horizonte_secreto)
 * - Código Mental (youtube_codigo_mental)
 * Chronik der Stille está DESLIGADO e é explicitamente recusado.
 * Nunca lê credencial do YouTube, nunca usa service_role, nunca lança exceção.
 */

const YOUTUBE_CHANNELS = Object.freeze({
  youtube_horizonte_secreto: Object.freeze({ shortCode: 'hs', label: 'Horizonte Secreto' }),
  youtube_codigo_mental: Object.freeze({ shortCode: 'cm', label: 'Código Mental' })
});

const VALID_FORMATS = Object.freeze({
  short: 'YouTube Short',
  longo: 'YouTube Longo'
});

const VALID_STATUSES = new Set(['agendado', 'publicado']);

function buildYouTubeItemId(canal, agendadoParaIso, titulo) {
  const meta = YOUTUBE_CHANNELS[canal];
  const ymd = compactDateYmd(agendadoParaIso);
  const slug = slugifyShort(titulo, 28);
  if (!meta || !ymd || !slug) return null;
  return `yt-${meta.shortCode}-${ymd}-${slug}`;
}

function validateWeeklyEntries(entries) {
  if (!Array.isArray(entries)) {
    return { ok: false, erro: 'Resumo semanal deve ser um array JSON.' };
  }
  const normalized = [];
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, erro: `Entrada #${i} inválida (esperado objeto).` };
    }
    const canal = String(raw.canal || '').trim();
    if (!YOUTUBE_CHANNELS[canal]) {
      return { ok: false, erro: `Canal não permitido no coletor YouTube (entrada #${i}): ${canal || '<vazio>'}` };
    }
    const formatoKey = String(raw.formato || '').trim().toLowerCase();
    if (!VALID_FORMATS[formatoKey]) {
      return { ok: false, erro: `Formato inválido na entrada #${i} (esperado short|longo): ${formatoKey}` };
    }
    const status = String(raw.status || '').trim().toLowerCase();
    if (!VALID_STATUSES.has(status)) {
      return { ok: false, erro: `Status inválido na entrada #${i} (esperado agendado|publicado): ${status}` };
    }
    const agendadoPara = String(raw.agendado_para || '').trim();
    if (!agendadoPara || !Number.isFinite(Date.parse(agendadoPara)) || !compactDateYmd(agendadoPara)) {
      return { ok: false, erro: `agendado_para inválido na entrada #${i}.` };
    }
    const titulo = String(raw.titulo || '').trim();
    if (!titulo || titulo.length > 200) {
      return { ok: false, erro: `titulo obrigatório (1..200 chars) na entrada #${i}.` };
    }
    const id = buildYouTubeItemId(canal, agendadoPara, titulo);
    if (!id) {
      return { ok: false, erro: `Não foi possível gerar ID determinístico na entrada #${i}.` };
    }
    normalized.push({
      id,
      canal,
      titulo,
      formatoKey,
      formatoLabel: VALID_FORMATS[formatoKey],
      agendadoPara,
      dateIso: agendadoPara.slice(0, 10),
      status
    });
  }
  return { ok: true, entries: normalized };
}

function buildWeeklyPayloads(entries, { fonte = 'coletor:youtube', ator = 'Coletor YouTube', referenceDate = null } = {}) {
  const checked = validateWeeklyEntries(entries);
  if (!checked.ok) return checked;

  const items = [];
  const transitions = [];
  const byChannel = new Map();

  for (const e of checked.entries) {
    items.push({
      id: e.id,
      canal: e.canal,
      tema: e.titulo,
      formato: e.formatoLabel,
      etapa: 'agendado',
      agente_responsavel: ator,
      fonte,
      prioridade: 'media',
      agendado_para: e.agendadoPara,
      em_curso: false
    });

    if (e.status === 'publicado') {
      transitions.push({
        item_id: e.id,
        dedup_key: buildDedupKey(e.id, 'publicado', e.dateIso),
        para_etapa: 'publicado',
        ator,
        fonte,
        em_curso: false,
        publicado_em: e.agendadoPara
      });
    }

    if (!byChannel.has(e.canal)) byChannel.set(e.canal, []);
    byChannel.get(e.canal).push(e);
  }

  const reserves = [];
  for (const [canal, list] of byChannel.entries()) {
    const confirmedFuture = list.filter((e) => {
      if (e.status !== 'agendado') return false;
      if (referenceDate && e.dateIso < referenceDate) return false;
      return true;
    });
    const dates = confirmedFuture.map((e) => e.dateIso).sort();
    reserves.push({
      canal,
      posts_agendados: confirmedFuture.length,
      garantido_ate: dates.length > 0 ? dates[dates.length - 1] : null,
      fonte
    });
  }

  return { ok: true, items, transitions, reserves };
}

async function collectYouTubeWeeklySummary(entries, {
  reporter = new PipelineReporter(),
  dryRun = false,
  fonte = 'coletor:youtube',
  ator = 'Coletor YouTube',
  referenceDate = null
} = {}) {
  try {
    const built = buildWeeklyPayloads(entries, { fonte, ator, referenceDate });
    if (!built.ok) {
      return { ok: false, erro: built.erro, itemsSent: 0, transitionsSent: 0, reservesSent: 0 };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        counts: {
          items: built.items.length,
          transitions: built.transitions.length,
          reserves: built.reserves.length
        },
        payloads: {
          items: built.items,
          transitions: built.transitions,
          reserves: built.reserves
        }
      };
    }

    const errors = [];
    let itemsOk = 0;
    let transitionsOk = 0;
    let transitionsDedup = 0;
    let reservesOk = 0;

    for (const item of built.items) {
      const r = await reporter.upsertItem(item);
      if (r.ok) itemsOk += 1;
      else errors.push({ kind: 'item', id: item.id, status: r.status, erro: r.erro });
    }

    for (const tr of built.transitions) {
      const r = await reporter.transition(tr);
      if (r.ok) {
        transitionsOk += 1;
        if (r.result && r.result.deduplicated) transitionsDedup += 1;
      } else {
        errors.push({ kind: 'transition', id: tr.item_id, status: r.status, erro: r.erro });
      }
    }

    for (const res of built.reserves) {
      const r = await reporter.upsertReserve(res);
      if (r.ok) reservesOk += 1;
      else errors.push({ kind: 'reserve', canal: res.canal, status: r.status, erro: r.erro });
    }

    return {
      ok: errors.length === 0,
      itemsOk,
      transitionsOk,
      transitionsDedup,
      reservesOk,
      errors
    };
  } catch {
    return { ok: false, erro: 'Falha interna inesperada no coletor YouTube.' };
  }
}

module.exports = {
  YOUTUBE_CHANNELS,
  buildYouTubeItemId,
  validateWeeklyEntries,
  buildWeeklyPayloads,
  collectYouTubeWeeklySummary
};
