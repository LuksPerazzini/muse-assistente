'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PIPELINE_STAGES,
  computeReserveDays,
  classifyReserveAlert,
  evaluateReserves,
  checkSourceStaleness,
  buildSevenDayAgenda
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

  // Simula fonte desatualizada (> 12h depois)
  const staleSnap = await adapter.getSnapshot({ referenceNow: '2026-12-29T09:45:00-03:00' });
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
