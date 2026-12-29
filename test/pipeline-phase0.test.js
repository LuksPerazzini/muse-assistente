'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PIPELINE_STAGES,
  DEFAULT_STALE_THRESHOLD_MS,
  computeReserveDays,
  classifyReserveAlert,
  evaluateReserves,
  checkSourceStaleness,
  buildSevenDayAgenda,
  extractIsoLocalParts
} = require('../lib/pipeline/model.js');
const { FixturePipelineReadAdapter } = require('../lib/pipeline/read-adapter.js');

test('Pipeline Fase 0: cálculo de dias garantidos de reserva e regra de alerta (< 3, 3..5, > 5, sem fonte)', () => {
  assert.equal(computeReserveDays('2026-12-28', '2027-01-02'), 6);
  assert.equal(computeReserveDays('2026-12-28', '2027-01-03'), 7);
  assert.equal(computeReserveDays('2026-12-28', '2026-12-29'), 2);
  assert.equal(computeReserveDays('2026-12-28', '2026-12-28'), 1);
  assert.equal(computeReserveDays('2026-12-28', '2026-12-27'), 0);
  assert.equal(computeReserveDays('2026-12-28', null), null);
  assert.equal(computeReserveDays('2026-12-28', 'invalido'), null);

  assert.equal(classifyReserveAlert(0), 'critical');
  assert.equal(classifyReserveAlert(2), 'critical');
  assert.equal(classifyReserveAlert(3), 'warning');
  assert.equal(classifyReserveAlert(5), 'warning');
  assert.equal(classifyReserveAlert(6), 'ok');
  assert.equal(classifyReserveAlert(null), 'unknown');

  const evaluated = evaluateReserves([
    { canal: 'tiktok_dentroem3d', postsAgendados: 2, garantidoAte: '2026-12-29' },
    { canal: 'instagram_futureaihub1', postsAgendados: 4, garantidoAte: '2026-12-31' },
    { canal: 'youtube_horizonte_codigo', postsAgendados: null, garantidoAte: null }
  ], '2026-12-28');

  assert.equal(evaluated.channels[0].diasDeReserva, 2);
  assert.equal(evaluated.channels[0].alertLevel, 'critical');
  assert.equal(evaluated.channels[1].diasDeReserva, 4);
  assert.equal(evaluated.channels[1].alertLevel, 'warning');
  assert.equal(evaluated.channels[2].diasDeReserva, null);
  assert.equal(evaluated.channels[2].postsAgendados, null);
  assert.equal(evaluated.channels[2].alertLevel, 'unknown');
  assert.equal(evaluated.minimum.diasDeReserva, 2);
  assert.equal(evaluated.minimum.alertLevel, 'critical');

  // Divergência entre postsAgendados e cartões em Agendado (itens em outras etapas não contam)
  const divCheck = evaluateReserves(
    [{ canal: 'tiktok_dentroem3d', postsAgendados: 3, garantidoAte: '2026-12-30' }],
    '2026-12-28',
    [
      { id: 't1', canal: 'tiktok_dentroem3d', etapa: 'agendado', agendadoPara: '2026-12-28T19:00:00-03:00' },
      { id: 't2', canal: 'tiktok_dentroem3d', etapa: 'aprovacao_lucas', agendadoPara: '2026-12-29T19:00:00-03:00' }
    ]
  );
  assert.equal(divCheck.channels[0].scheduledCardsCount, 1);
  assert.ok(divCheck.channels[0].reserveDivergence);
  assert.equal(divCheck.channels[0].reserveDivergence.expected, 3);
  assert.equal(divCheck.channels[0].reserveDivergence.actual, 1);
});

test('Pipeline Fase 0: ordenação cronológica da agenda de 7 dias e detecção de tema repetido entre redes', () => {
  const items = [
    {
      id: 'b-late',
      canal: 'tiktok_dentroem3d',
      tema: '(exemplo) #25 Chuveiro elétrico',
      etapa: 'agendado',
      agendadoPara: '2026-12-28T19:00:00-03:00'
    },
    {
      id: 'a-early',
      canal: 'instagram_futureaihub1',
      tema: '(exemplo) Reel de abertura',
      etapa: 'agendado',
      agendadoPara: '2026-12-28T09:30:00-03:00'
    },
    {
      id: 'c-dup',
      canal: 'instagram_futureaihub1',
      tema: '(exemplo) Chuveiro elétrico',
      etapa: 'agendado',
      agendadoPara: '2026-12-28T20:00:00-03:00'
    },
    {
      id: 'd-pub',
      canal: 'tiktok_dentroem3d',
      tema: '#24 Publicado',
      etapa: 'publicado',
      agendadoPara: '2026-12-28T12:00:00-03:00'
    },
    {
      id: 'yt-no-day',
      canal: 'youtube_horizonte_codigo',
      tema: '10/10 programados (dias vêm do log)',
      etapa: 'agendado',
      agendadoPara: null
    }
  ];

  const agenda = buildSevenDayAgenda(items, '2026-12-28');
  assert.equal(agenda.length, 7);
  assert.equal(agenda[0].label, 'Seg 28');
  assert.equal(agenda[6].label, 'Dom 03');

  // Dia 28 ordenado por horário: 09:30 -> 19:00 -> 20:00 (ignora publicado e item sem data)
  assert.deepEqual(
    agenda[0].entries.map((e) => `${e.hora}:${e.id}`),
    ['09:30:a-early', '19:00:b-late', '20:00:c-dup']
  );

  // Duplicidade entre TikTok e Instagram no mesmo dia é sinalizada
  assert.equal(agenda[0].hasDuplicateTopic, true);
  assert.equal(agenda[0].entries[0].duplicateTopic, false);
  assert.equal(agenda[0].entries[1].duplicateTopic, true);
  assert.equal(agenda[0].entries[2].duplicateTopic, true);
});

test('Pipeline Fase 0: adaptador fixture somente-leitura, frescor da fonte e integridade dos canais', async () => {
  const adapter = new FixturePipelineReadAdapter();
  const snap = await adapter.getSnapshot();

  assert.equal(snap.ok, true);
  assert.equal(snap.readOnly, true);
  assert.equal(snap.mode, 'fixture');
  assert.deepEqual(
    snap.stages.map((s) => s.key),
    PIPELINE_STAGES.map((s) => s.key)
  );
  assert.equal(snap.stages.length, 8);
  assert.equal(snap.reserves.length, 3);
  assert.equal(snap.minimumReserve.diasDeReserva, 6);
  assert.equal(snap.minimumReserve.alertLevel, 'ok');
  assert.equal(snap.staleness.stale, false);

  // SLA padrão de 30h: 14h e 24h após última atualização NÃO geram alarme falso; > 30h sinaliza desatualizada
  assert.equal(DEFAULT_STALE_THRESHOLD_MS, 30 * 60 * 60 * 1000);
  const nextMorningSnap = await adapter.getSnapshot({ referenceNow: '2026-12-29T09:45:00-03:00' });
  assert.equal(nextMorningSnap.staleness.stale, false);
  const staleSnap = await adapter.getSnapshot({ referenceNow: '2026-12-29T16:45:00-03:00' });
  assert.equal(staleSnap.staleness.stale, true);
  assert.equal(checkSourceStaleness(null, '2026-12-28T09:45:00-03:00').stale, true);

  // Limites de domínio na fixture
  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes('@lucasperazzini'), false);
  assert.equal(serialized.includes('Chronik der Stille'), false);
  assert.equal(serialized.includes('Mas É Verdade'), false);
  assert.equal(serialized.includes('Herança da Capivara'), false);

  // YouTube não inventa dia/hora na agenda de 7 dias
  const ytEntriesInAgenda = snap.agenda7d.flatMap((d) => d.entries).filter((e) => e.canal === 'youtube_horizonte_codigo');
  assert.equal(ytEntriesInAgenda.length, 0);
});

test('Pipeline Fase 0.1: coerência reserva × agenda 28/12–02/01 para TikTok e Instagram (sem dia vazio nem divergência)', async () => {
  const adapter = new FixturePipelineReadAdapter();
  const snap = await adapter.getSnapshot();
  const expectedDates = [
    '2026-12-28',
    '2026-12-29',
    '2026-12-30',
    '2026-12-31',
    '2027-01-01',
    '2027-01-02'
  ];

  for (const canal of ['tiktok_dentroem3d', 'instagram_futureaihub1']) {
    const reserve = snap.reserves.find((r) => r.canal === canal);
    assert.ok(reserve, `Reserva ausente para ${canal}`);
    assert.equal(reserve.reserveDivergence, null, `Divergência inesperada em ${canal}`);

    const scheduledInWindow = snap.items.filter((it) => {
      if (it.canal !== canal || it.etapa !== 'agendado' || !it.agendadoPara) return false;
      const parts = extractIsoLocalParts(it.agendadoPara);
      return Boolean(parts && parts.date >= snap.referenceDate && parts.date <= reserve.garantidoAte);
    });

    assert.equal(
      scheduledInWindow.length,
      reserve.postsAgendados,
      `Contagem em Agendado (${scheduledInWindow.length}) difere de postsAgendados (${reserve.postsAgendados}) para ${canal}`
    );

    const coveredDates = new Set(scheduledInWindow.map((it) => extractIsoLocalParts(it.agendadoPara).date));
    for (const day of expectedDates) {
      assert.ok(coveredDates.has(day), `Dia ${day} sem post agendado para ${canal}`);
    }
  }

  // Instagram segue proporção 2 reels : 1 carrossel na janela agendada (4 reels e 2 carrosséis)
  const igScheduled = snap.items.filter((it) => it.canal === 'instagram_futureaihub1' && it.etapa === 'agendado');
  const igReels = igScheduled.filter((it) => /reel/i.test(it.formato)).length;
  const igCarousels = igScheduled.filter((it) => /carrossel/i.test(it.formato)).length;
  assert.equal(igReels, 4);
  assert.equal(igCarousels, 2);
});

test('Pipeline Fatia 1A (contrato SQL): PK/FK composta, RLS SELECT-only, RPCs service_role e índice de polling', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', '20261229_pipeline_fase1a_tables.sql');
  const validationPath = path.join(__dirname, '..', 'supabase', 'tests', 'pipeline_fase1a_validation.sql');

  const sql = fs.readFileSync(migrationPath, 'utf8');
  const valSql = fs.readFileSync(validationPath, 'utf8');

  assert.match(sql, /PRIMARY KEY \(user_id, id\)/);
  assert.match(sql, /FOREIGN KEY \(user_id, item_id\)\s+REFERENCES public\.pipeline_items\(user_id, id\)\s+ON DELETE CASCADE/);
  assert.match(sql, /PRIMARY KEY \(user_id, canal\)/);
  assert.match(sql, /idx_pipeline_events_user_ocorreu\s+ON public\.pipeline_events \(user_id, ocorreu_em DESC\)/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.pipeline_items FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.pipeline_events FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.channel_reserve FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.pipeline_upsert_item\(/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.pipeline_transition\(/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.pipeline_upsert_reserve\(/);
  assert.match(sql, /SET search_path = ''/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.pipeline_upsert_item[\s\S]*TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.pipeline_transition[\s\S]*TO service_role/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.pipeline_upsert_reserve[\s\S]*TO service_role/);
  assert.match(valSql, /ROLLBACK;/);
});

test('Pipeline Fatia 1B (contrato Edge Function): rotas, x-pipeline-token, dono fixo, allowlists e CI deno check', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const fnPath = path.join(__dirname, '..', 'supabase', 'functions', 'pipeline-writer', 'index.ts');
  const ciPath = path.join(__dirname, '..', '.github', 'workflows', 'ci.yml');

  const src = fs.readFileSync(fnPath, 'utf8');
  const ci = fs.readFileSync(ciPath, 'utf8');

  assert.match(src, /\/pipeline\/health/);
  assert.match(src, /\/pipeline\/items/);
  assert.match(src, /\/pipeline\/transition/);
  assert.match(src, /\/pipeline\/reserve/);
  assert.match(src, /x-pipeline-token/);
  assert.match(src, /PIPELINE_WRITER_TOKEN/);
  assert.match(src, /PIPELINE_OWNER_USER_ID/);
  assert.match(src, /timingSafeTokenEqual/);
  assert.match(src, /checkOwnerUserId/);
  assert.match(src, /findUnknownKeys/);
  assert.match(src, /rpc\('pipeline_upsert_item'/);
  assert.match(src, /rpc\('pipeline_transition'/);
  assert.match(src, /rpc\('pipeline_upsert_reserve'/);
  assert.match(src, /p_user_id:\s*ownerUserId/);
  assert.equal(/console\.(log|info|warn|error)\([^)]*(token|secret|serviceRole|PIPELINE_WRITER_TOKEN)/i.test(src), false);
  assert.match(ci, /deno check supabase\/functions\/pipeline-writer\/index\.ts/);
});
