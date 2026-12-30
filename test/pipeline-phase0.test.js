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

test('Pipeline Fatia 1C (contrato snapshot + LivePipelineReadAdapter sem rede): polling, stop, degradado e isolamento de segredos', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { LivePipelineReadAdapter } = require('../lib/pipeline/live-adapter.js');

  const fnSrc = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions', 'pipeline-writer', 'index.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'pipeline-preload.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'pipeline.html'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

  assert.match(fnSrc, /\/pipeline\/snapshot/);
  assert.match(fnSrc, /x-pipeline-read-token/);
  assert.match(fnSrc, /PIPELINE_READ_TOKEN/);
  assert.match(fnSrc, /SNAPSHOT_EVENTS_LIMIT\s*=\s*50/);
  assert.match(fnSrc, /\.eq\('user_id',\s*ownerUserId\)/);
  assert.match(htmlSrc, /connect-src 'none'/);
  assert.equal(/PIPELINE_READ_TOKEN|SNAPSHOT_URL|fetch\(/i.test(preloadSrc), false);
  assert.match(mainSrc, /stopPipelinePolling\(\)/);

  // 1) Sem config / HTTP inseguro -> degradado sem chamar fetch
  let fetchCalled = 0;
  const badCfg = new LivePipelineReadAdapter({
    snapshotUrl: 'http://insecure.local/snapshot',
    readToken: 'tok-nao-deve-vazar-123456',
    fetchImpl: async () => { fetchCalled += 1; return { ok: true, status: 200, json: async () => ({}) }; }
  });
  const badSnap = await badCfg.getSnapshot();
  assert.equal(fetchCalled, 0);
  assert.equal(badSnap.degraded, true);
  assert.equal(JSON.stringify(badSnap).includes('tok-nao-deve-vazar-123456'), false);

  // 2) Snapshot válido -> transição nova no 2º poll -> erro 401 no 3º poll mantém último válido degradado
  let callIdx = 0;
  const fakeResponses = [
    {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        generated_at: '2026-12-29T12:00:00.000Z',
        source: 'staging',
        items: [{
          id: 'tt-25', canal: 'tiktok_dentroem3d', tema: '#25 Chuveiro', formato: 'Vídeo 9:16',
          etapa: 'montagem', agente_responsavel: 'Rotina TikTok', prioridade: 'alta',
          arquivos: [], agendado_para: null, publicado_em: null, em_curso: true,
          fonte: 'staging:1c', etapa_atualizada_em: '2026-12-29T11:30:00.000Z', atualizado_em: '2026-12-29T11:30:00.000Z'
        }],
        reserve: [{
          canal: 'tiktok_dentroem3d', posts_agendados: 6, garantido_ate: '2027-01-03',
          observacao_agenda: null, fonte: 'staging:1c', atualizado_em: '2026-12-29T11:30:00.000Z'
        }],
        events: []
      })
    },
    {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        generated_at: '2026-12-29T12:00:30.000Z',
        source: 'staging',
        items: [{
          id: 'tt-25', canal: 'tiktok_dentroem3d', tema: '#25 Chuveiro', formato: 'Vídeo 9:16',
          etapa: 'revisao', agente_responsavel: 'Rotina TikTok', prioridade: 'alta',
          arquivos: [], agendado_para: null, publicado_em: null, em_curso: true,
          fonte: 'staging:1c', etapa_atualizada_em: '2026-12-29T12:00:20.000Z', atualizado_em: '2026-12-29T12:00:20.000Z'
        }],
        reserve: [{
          canal: 'tiktok_dentroem3d', posts_agendados: 6, garantido_ate: '2027-01-03',
          observacao_agenda: null, fonte: 'staging:1c', atualizado_em: '2026-12-29T12:00:20.000Z'
        }],
        events: [{
          id: 'ev-live-1', item_id: 'tt-25', dedup_key: 'k1', canal: 'tiktok_dentroem3d',
          de_etapa: 'montagem', para_etapa: 'revisao', ator: 'Rotina TikTok',
          fonte: 'staging:1c', detalhes: {}, ocorreu_em: '2026-12-29T12:00:20.000Z'
        }]
      })
    },
    {
      ok: false,
      status: 401,
      json: async () => ({ ok: false, error: 'Unauthorized.' })
    }
  ];

  const live = new LivePipelineReadAdapter({
    snapshotUrl: 'https://staging.example.invalid/functions/v1/pipeline-writer/pipeline/snapshot',
    readToken: 'segredo-leitura-nunca-exposto-9999',
    pollIntervalMs: 1000,
    now: () => new Date('2026-12-29T12:01:00.000Z'),
    fetchImpl: async (_url, opts) => {
      assert.equal(opts.headers['x-pipeline-read-token'], 'segredo-leitura-nunca-exposto-9999');
      const r = fakeResponses[Math.min(callIdx, fakeResponses.length - 1)];
      callIdx += 1;
      return r;
    }
  });

  const snap1 = await live.getSnapshot();
  assert.equal(snap1.ok, true);
  assert.equal(snap1.mode, 'live');
  assert.equal(snap1.degraded, false);
  assert.equal(snap1.items[0].etapa, 'montagem');
  assert.equal(JSON.stringify(snap1).includes('segredo-leitura-nunca-exposto-9999'), false);

  // Subscribe inicia polling e detecta evento novo; unsubscribe para o polling imediatamente
  const updates = [];
  const unsubscribe = live.subscribe((u) => updates.push(u), { pollIntervalMs: 1000 });
  assert.equal(live.isPolling(), true);
  await new Promise((r) => setTimeout(r, 1150));
  unsubscribe();
  assert.equal(live.isPolling(), false);
  const countAfterStop = live.getPollCount();
  await new Promise((r) => setTimeout(r, 1150));
  assert.equal(live.getPollCount(), countAfterStop, 'Polling não parou após unsubscribe');

  assert.ok(updates.length >= 1);
  assert.equal(updates[0].newEvents.length, 1);
  assert.equal(updates[0].newEvents[0].id, 'ev-live-1');
  assert.equal(updates[0].snapshot.items[0].etapa, 'revisao');

  // 3º fetch (401) devolve degradado mantendo o último snapshot válido e sua idade
  const snapDeg = await live.getSnapshot();
  assert.equal(snapDeg.degraded, true);
  assert.match(snapDeg.degradedReason, /401/);
  assert.equal(snapDeg.generatedAt, '2026-12-29T12:00:30.000Z');
  assert.equal(snapDeg.items[0].etapa, 'revisao');
});

test('Casa-1: adaptador compartilhado (Painel + Casa = 1 request/ciclo), derivação etapa->status e demo local da gerente', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { LivePipelineReadAdapter } = require('../lib/pipeline/live-adapter.js');
  const { deriveCasaState, deriveItemStatus, planManagerOrderDemo } = require('../lib/casa/model.js');

  // 1) Contrato de segurança da Casa
  const casaHtml = fs.readFileSync(path.join(__dirname, '..', 'casa.html'), 'utf8');
  const casaPreload = fs.readFileSync(path.join(__dirname, '..', 'casa-preload.js'), 'utf8');
  assert.match(casaHtml, /connect-src 'none'/);
  assert.equal(/PIPELINE_READ_TOKEN|SNAPSHOT_URL|fetch\(/i.test(casaPreload), false);

  // 2) Dois assinantes (Painel + Casa) compartilham 1 único timer -> 1 request por ciclo
  let fetches = 0;
  const shared = new LivePipelineReadAdapter({
    snapshotUrl: 'https://staging.example.invalid/functions/v1/pipeline-writer/pipeline/snapshot',
    readToken: 'token-compartilhado-nunca-exposto-1234',
    pollIntervalMs: 1000,
    fetchImpl: async () => {
      fetches += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, generated_at: '2026-12-29T12:00:00.000Z', source: 'staging', items: [], reserve: [], events: [] })
      };
    }
  });
  let panelUpdates = 0;
  let casaUpdates = 0;
  const unsubPanel = shared.subscribe(() => { panelUpdates += 1; }, { pollIntervalMs: 1000 });
  const unsubCasa = shared.subscribe(() => { casaUpdates += 1; }, { pollIntervalMs: 1000 });
  assert.equal(shared.getSubscriberCount(), 2);
  await new Promise((r) => setTimeout(r, 1150));
  assert.equal(fetches, 1, 'Painel + Casa juntos devem fazer exatamente 1 request por ciclo');
  assert.equal(panelUpdates, 1);
  assert.equal(casaUpdates, 1);
  unsubPanel();
  assert.equal(shared.isPolling(), true, 'Polling deve continuar enquanto a Casa ainda estiver aberta');
  unsubCasa();
  assert.equal(shared.isPolling(), false, 'Polling deve parar quando a última janela fechar');

  // 3) Derivação etapa -> status (sem inventar trabalho ou bloqueio)
  const now = new Date('2026-12-29T12:00:00.000Z');
  assert.equal(deriveItemStatus({ etapa: 'montagem', emCurso: true }, now.getTime()), 'working');
  assert.equal(deriveItemStatus({ etapa: 'montagem', emCurso: false }, now.getTime()), 'queued');
  assert.equal(deriveItemStatus({ etapa: 'aprovacao_lucas', emCurso: false }, now.getTime()), 'awaiting-approval');
  assert.equal(deriveItemStatus({ etapa: 'agendado', emCurso: false }, now.getTime()), 'idle');
  assert.equal(deriveItemStatus({ etapa: 'publicado', publicadoEm: '2026-12-29T11:15:00.000Z' }, now.getTime()), 'done');
  assert.equal(deriveItemStatus({ etapa: 'publicado', publicadoEm: '2026-12-28T09:00:00.000Z' }, now.getTime()), 'idle');

  const casaState = deriveCasaState({
    items: [
      { id: 't1', canal: 'tiktok_dentroem3d', tema: '#25 Chuveiro', etapa: 'montagem', emCurso: true },
      { id: 'i1', canal: 'instagram_futureaihub1', tema: 'Reel aprovacao', etapa: 'aprovacao_lucas', emCurso: false }
    ],
    reserves: [{ canal: 'tiktok_dentroem3d', postsAgendados: 6, garantidoAte: '2027-01-03' }],
    minimumReserve: { diasDeReserva: 6, alertLevel: 'ok' },
    activity: []
  }, { nowDate: now, officeOpen: true });

  const bento = casaState.agents.find((a) => a.id === 'bento');
  const sofia = casaState.agents.find((a) => a.id === 'sofia');
  const muse = casaState.agents.find((a) => a.id === 'muse');
  const capitu = casaState.agents.find((a) => a.id === 'capitu');
  assert.equal(bento.status, 'working');
  assert.equal(bento.currentRoomId, 'estudio_tiktok');
  assert.equal(sofia.status, 'awaiting-approval');
  assert.equal(sofia.raisedHand, true);
  assert.equal(muse.status, 'awaiting-approval');
  assert.equal(capitu.status, 'idle');

  const closed = deriveCasaState({ items: [], reserves: [], activity: [] }, { nowDate: now, officeOpen: false });
  assert.equal(closed.counts.online, 0);

  // 4) Caixa de pedido da gerente: demo local determinística
  const plan = planManagerOrderDemo('Preparar vídeo TikTok e reel Instagram');
  assert.equal(plan.demoOnly, true);
  assert.ok(plan.tasks.some((t) => t.agentId === 'nina'));
  assert.ok(plan.tasks.some((t) => t.agentId === 'sofia'));
  assert.ok(plan.tasks.some((t) => t.agentId === 'muse'));
});

test('Pipeline Fatia 1D (reporter + CLI sem rede): IDs determinísticos, dedup_key, timeout, 4xx sem retry, 1 retry de rede e dry-run', async () => {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const {
    PipelineReporter,
    buildTikTokItemId,
    buildInstagramItemId,
    buildDedupKey
  } = require('../lib/pipeline/reporter.js');

  // 1) IDs determinísticos e dedup_key
  assert.equal(buildTikTokItemId('2026-12-29', 26), 'tt-20261229-26');
  assert.equal(buildInstagramItemId('2026-12-29', 'Agente Local sem Nuvem!'), 'ig-20261229-agente-local-sem-nuvem');
  assert.equal(buildDedupKey('tt-20261229-26', 'publicado', '2026-12-29'), 'tt-20261229-26:publicado:20261229');

  // 2) 4xx NUNCA faz retry e nunca lança exceção nem vaza token
  let calls4xx = 0;
  const rep4xx = new PipelineReporter({
    baseUrl: 'https://staging.example.invalid/functions/v1/pipeline-writer',
    writerToken: 'segredo-escrita-nao-pode-vazar-9999',
    fetchImpl: async () => {
      calls4xx += 1;
      return { ok: false, status: 401, json: async () => ({ ok: false, error: 'Unauthorized.' }) };
    }
  });
  const res4xx = await rep4xx.upsertReserve({ canal: 'tiktok_dentroem3d', posts_agendados: 6, garantido_ate: '2027-01-03', fonte: 'rotina:tiktok' });
  assert.equal(res4xx.ok, false);
  assert.equal(res4xx.status, 401);
  assert.equal(calls4xx, 1, '4xx não pode fazer retry');
  assert.equal(JSON.stringify(res4xx).includes('segredo-escrita-nao-pode-vazar-9999'), false);

  // 3) Erro de rede faz no máximo 1 retry (total 2 tentativas) e retorna ok:false sem lançar
  let netCalls = 0;
  const repNet = new PipelineReporter({
    baseUrl: 'https://staging.example.invalid/functions/v1/pipeline-writer',
    writerToken: 'segredo-escrita-nao-pode-vazar-9999',
    fetchImpl: async () => {
      netCalls += 1;
      throw new Error('ECONNRESET');
    }
  });
  const resNet = await repNet.transition({ item_id: 'tt-20261229-26', dedup_key: 'tt-20261229-26:publicado:20261229', para_etapa: 'publicado', ator: 'Rotina TikTok', fonte: 'rotina:tiktok' });
  assert.equal(resNet.ok, false);
  assert.equal(netCalls, 2, 'Erro de rede deve tentar 1 + 1 retry');

  // 4) Timeout curto aborta e retorna ok:false sem travar
  const repTimeout = new PipelineReporter({
    baseUrl: 'https://staging.example.invalid/functions/v1/pipeline-writer',
    writerToken: 'segredo-escrita-nao-pode-vazar-9999',
    timeoutMs: 220,
    maxNetworkRetries: 0,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })
  });
  const t0 = Date.now();
  const resTimeout = await repTimeout.upsertItem({ id: 'tt-20261229-26', canal: 'tiktok_dentroem3d', tema: 'X', formato: 'V', etapa: 'agendado', agente_responsavel: 'Rotina TikTok', fonte: 'rotina:tiktok' });
  const elapsed = Date.now() - t0;
  assert.equal(resTimeout.ok, false);
  assert.match(resTimeout.erro, /Timeout/);
  assert.ok(elapsed < 1500, `Timeout demorou demais: ${elapsed}ms`);

  // 5) CLI --dry-run imprime payload sem enviar e sem token
  const cliPath = path.join(__dirname, '..', 'scripts', 'pipeline-report.js');
  const stdout = execFileSync(process.execPath, [
    cliPath, 'transition', '--dry-run',
    '--item-id', 'tt-20261229-26',
    '--para-etapa', 'publicado',
    '--date', '2026-12-29',
    '--ator', 'Rotina TikTok',
    '--fonte', 'rotina:tiktok'
  ], { encoding: 'utf8', env: { ...process.env, MUSE_PIPELINE_WRITER_TOKEN: 'token-cli-nao-pode-aparecer' } });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.route, 'POST /pipeline/transition');
  assert.equal(parsed.payload.dedup_key, 'tt-20261229-26:publicado:20261229');
  assert.equal(stdout.includes('token-cli-nao-pode-aparecer'), false);
});

test('Pipeline Fatia 1E (coletor YouTube, fixture 28/12-03/01, CLI dry-run, Casa e migration): 10/10 itens, 2 reservas, Chronik recusado', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const {
    buildYouTubeItemId,
    buildWeeklyPayloads,
    collectYouTubeWeeklySummary
  } = require('../lib/pipeline/youtube-collector.js');
  const { deriveCasaState } = require('../lib/casa/model.js');

  const weekFile = path.join(__dirname, '..', 'lib', 'pipeline', 'youtube-week-2026-12-28.json');
  const weekEntries = JSON.parse(fs.readFileSync(weekFile, 'utf8'));
  assert.equal(weekEntries.length, 10);

  // 1) Payloads da semana real 28/12-03/01: 6 Horizonte Secreto + 4 Código Mental, ambos garantido_ate 2027-01-03
  assert.equal(buildYouTubeItemId('youtube_horizonte_secreto', '2026-12-28T20:30:00-03:00', 'Short 28/12'), 'yt-hs-20261228-short-28-12');
  assert.equal(buildYouTubeItemId('youtube_codigo_mental', '2026-12-29T19:30:00-03:00', 'Short 29/12'), 'yt-cm-20261229-short-29-12');

  const built = buildWeeklyPayloads(weekEntries, { fonte: 'coletor:youtube' });
  assert.equal(built.ok, true);
  assert.equal(built.items.length, 10);
  assert.equal(built.reserves.length, 2);
  const hsRes = built.reserves.find((r) => r.canal === 'youtube_horizonte_secreto');
  const cmRes = built.reserves.find((r) => r.canal === 'youtube_codigo_mental');
  assert.equal(hsRes.posts_agendados, 6);
  assert.equal(hsRes.garantido_ate, '2027-01-03');
  assert.equal(cmRes.posts_agendados, 4);
  assert.equal(cmRes.garantido_ate, '2027-01-03');

  // 2) Chronik der Stille ou canal desconhecido é recusado sem enviar nada
  const badRes = await collectYouTubeWeeklySummary([
    { canal: 'chronik_der_stille', titulo: 'X', formato: 'longo', agendado_para: '2026-12-29T19:00:00-03:00', status: 'agendado' }
  ], { dryRun: true });
  assert.equal(badRes.ok, false);
  assert.match(badRes.erro, /Canal não permitido/);

  // 3) CLI --dry-run imprime 10 itens e 2 reservas sem precisar de token
  const cliPath = path.join(__dirname, '..', 'scripts', 'youtube-collect.js');
  const out = execFileSync(process.execPath, [cliPath, '--file', weekFile, '--dry-run'], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.counts.items, 10);
  assert.equal(parsed.counts.reserves, 2);

  // 4) Casa mapeia youtube_horizonte_secreto e youtube_codigo_mental para a Biblioteca YouTube (Helena/Caio/Greta)
  const casa = deriveCasaState({
    items: [
      { id: 'yt-1', canal: 'youtube_horizonte_secreto', tema: 'Short 28/12', etapa: 'roteiro', emCurso: true },
      { id: 'yt-2', canal: 'youtube_codigo_mental', tema: 'Longo 03/01', etapa: 'aprovacao_lucas', emCurso: false }
    ],
    reserves: [],
    activity: []
  }, { nowDate: new Date('2026-12-29T12:00:00.000Z'), officeOpen: true });
  assert.equal(casa.agents.find((a) => a.id === 'helena').status, 'working');
  assert.equal(casa.agents.find((a) => a.id === 'greta').status, 'awaiting-approval');

  // 5) Contrato SQL da migration 1E
  const migSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261229_pipeline_fase1e_youtube_channels.sql'), 'utf8');
  assert.match(migSql, /youtube_horizonte_secreto/);
  assert.match(migSql, /youtube_codigo_mental/);
  assert.equal(migSql.includes('chronik'), false);
});

test('Casa-2: estado queued, fuso America/Sao_Paulo, manifesto de sprites originais e ciclo de vida do canvas', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const {
    extractIsoLocalParts,
    formatDateTimeBrInTz,
    formatScheduledShortInTz,
    buildSevenDayAgenda
  } = require('../lib/pipeline/model.js');
  const { CASA_AGENTS, deriveCasaState, deriveItemStatus } = require('../lib/casa/model.js');

  // 1) Estado queued: item em produção com emCurso=false fica no cômodo do canal (não copa/lounge, não finge trabalho)
  const now = new Date('2026-12-29T15:00:00.000Z');
  assert.equal(deriveItemStatus({ etapa: 'roteiro', emCurso: false }, now.getTime()), 'queued');
  const casaQueued = deriveCasaState({
    items: [
      { id: 'tt-q1', canal: 'tiktok_dentroem3d', tema: '#27 Na fila', etapa: 'montagem', emCurso: false }
    ],
    reserves: [],
    activity: []
  }, { nowDate: now, officeOpen: true });
  const bento = casaQueued.agents.find((a) => a.id === 'bento');
  const estudio = casaQueued.rooms.find((r) => r.id === 'estudio_tiktok');
  assert.equal(bento.status, 'queued');
  assert.equal(bento.currentRoomId, 'estudio_tiktok', 'Morador queued deve ficar no cômodo do canal, não na copa/lounge');
  assert.equal(casaQueued.counts.queued, 1);
  assert.equal(casaQueued.counts.working, 0);
  assert.equal(estudio.active, false, 'Sala apenas com morador queued não deve fingir trabalho ativo');

  // 2) Conversão de fuso America/Sao_Paulo (UTC +00:00 / Z não pode exibir +3h)
  const utcEvening = extractIsoLocalParts('2026-12-29T22:00:00+00:00');
  assert.equal(utcEvening.date, '2026-12-29');
  assert.equal(utcEvening.time, '19:00');

  // Virada de dia UTC -> ainda dia anterior em America/Sao_Paulo
  const utcRollover = extractIsoLocalParts('2026-12-30T01:30:00Z');
  assert.equal(utcRollover.date, '2026-12-29');
  assert.equal(utcRollover.time, '22:30');

  assert.equal(formatDateTimeBrInTz('2026-12-29T22:00:00+00:00'), '29/12/2026 19:00');
  assert.equal(formatScheduledShortInTz('2026-12-29T22:00:00Z'), '29/12 19:00');
  assert.equal(formatScheduledShortInTz('2026-12-29T19:00:00-03:00'), '29/12 19:00');

  const agendaUtc = buildSevenDayAgenda([
    { id: 'u1', canal: 'tiktok_dentroem3d', tema: 'Post UTC', etapa: 'agendado', agendadoPara: '2026-12-29T22:00:00+00:00' },
    { id: 'u2', canal: 'instagram_futureaihub1', tema: 'Post Virada', etapa: 'agendado', agendadoPara: '2026-12-30T01:30:00Z' }
  ], '2026-12-28');
  const day29 = agendaUtc.find((b) => b.date === '2026-12-29');
  assert.deepEqual(day29.entries.map((e) => `${e.hora}:${e.id}`), ['19:00:u1', '22:30:u2']);

  // 3) Manifesto e folhas PNG em assets/casa/ (< 5 MB, 14 moradores x 5 poses, 15 props)
  const casaAssetsDir = path.join(__dirname, '..', 'assets', 'casa');
  const manifest = JSON.parse(fs.readFileSync(path.join(casaAssetsDir, 'manifest.json'), 'utf8'));
  const charsBuf = fs.readFileSync(path.join(casaAssetsDir, 'characters.png'));
  const propsBuf = fs.readFileSync(path.join(casaAssetsDir, 'props.png'));
  assert.equal(manifest.originalArt, true);
  assert.deepEqual([...charsBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual([...propsBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(charsBuf.length + propsBuf.length < 5 * 1024 * 1024, 'Folhas PNG devem somar menos de 5 MB');

  for (const ag of CASA_AGENTS) {
    const entry = manifest.characters[ag.id];
    assert.ok(entry, `Morador ausente no manifesto: ${ag.id}`);
    for (const pose of ['idle', 'walk1', 'walk2', 'work', 'raise']) {
      const cell = entry[pose];
      assert.ok(cell, `Pose ausente: ${ag.id}.${pose}`);
      assert.equal(cell.w, 64);
      assert.equal(cell.h, 64);
      assert.ok(cell.x >= 0 && cell.x + cell.w <= manifest.sheets.characters.width);
      assert.ok(cell.y >= 0 && cell.y + cell.h <= manifest.sheets.characters.height);
    }
  }
  assert.ok(Object.keys(manifest.props).length >= 15);

  // 4) Contrato híbrido + performance + CSP em casa.html
  const casaHtml = fs.readFileSync(path.join(__dirname, '..', 'casa.html'), 'utf8');
  assert.match(casaHtml, /connect-src 'none'/);
  assert.match(casaHtml, /image-rendering:\s*pixelated/);
  assert.match(casaHtml, /assets\/casa\/characters\.png/);
  assert.match(casaHtml, /assets\/casa\/props\.png/);
  assert.match(casaHtml, /visibilitychange/);
  assert.match(casaHtml, /beforeunload/);
  assert.match(casaHtml, /cancelAnimationFrame/);
});

test('Casa-3 (motor de comportamento): waypoints sem atravessar parede, seed determinística, transições sem teleporte, honestidade e Y-sort', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const {
    HALLWAY_Y,
    ROOM_GEOMETRY,
    COMMON_AMBIENT_ROOMS,
    buildRoomPath,
    CasaBehaviorEngine
  } = require('../lib/casa/behavior.js');

  // 1) Caminhos entre cômodos sempre passam pelas portas e corredor central (nunca atravessam parede nem móvel)
  const { isInHallway } = require('../lib/casa/behavior.js');
  const { segmentHitsCollider } = require('../lib/casa/layout.js');
  const pairs = [
    ['estudio_tiktok', 'copa'],
    ['copa', 'quarto_instagram'],
    ['hub', 'garagem_labs'],
    ['lounge', 'biblioteca_youtube']
  ];
  for (const [fromId, toId] of pairs) {
    const fromGeo = ROOM_GEOMETRY[fromId];
    const toGeo = ROOM_GEOMETRY[toId];
    const pts = buildRoomPath(fromId, { x: fromGeo.insideDoor[0], y: fromGeo.insideDoor[1] }, toId, toGeo.insideDoor);
    assert.ok(pts.length >= 3, `Caminho ${fromId}->${toId} deve ter múltiplos waypoints pelo corredor`);
    assert.ok(pts.some((p) => isInHallway(p.y)), `Caminho ${fromId}->${toId} deve passar pelo corredor central`);
    for (let i = 1; i < pts.length; i += 1) {
      assert.equal(segmentHitsCollider(pts[i - 1], pts[i], 0), null, `Segmento ${i} de ${fromId}->${toId} não pode cruzar parede/móvel`);
    }
  }

  // 2) Seed determinística por morador/dia
  const sampleAgents = [
    { id: 'bento', name: 'Bento', role: 'Editor', outfit: '#0d9488', skin: '#e0ac69', hair: '#1e293b', roomId: 'estudio_tiktok', restRoom: 'lounge', desk: [478, 176], rest: [285, 430], status: 'idle', taskLabel: 'Idle', raisedHand: false },
    { id: 'nina', name: 'Nina', role: 'Roteirista', outfit: '#14b8a6', skin: '#f1c27d', hair: '#7c2d12', roomId: 'estudio_tiktok', restRoom: 'copa', desk: [405, 176], rest: [95, 445], status: 'queued', taskLabel: 'Na fila', raisedHand: false },
    { id: 'livia', name: 'Lívia', role: 'QA', outfit: '#0ea5e9', skin: '#ffdbac', hair: '#713f12', roomId: 'escritorio_esteira', restRoom: 'lounge', desk: [956, 176], rest: [310, 488], status: 'working', taskLabel: 'Revisando', raisedHand: false }
  ];
  const engA = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  const engB = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  engA.syncFromDerived(sampleAgents, { degraded: false, officeOpen: true });
  engB.syncFromDerived(sampleAgents, { degraded: false, officeOpen: true });
  for (let i = 0; i < 200; i += 1) {
    engA.step(0.1);
    engB.step(0.1);
  }
  assert.deepEqual(
    engA.getRenderList().map((a) => [a.id, Math.round(a.x), Math.round(a.y), a.pose]),
    engB.getRenderList().map((a) => [a.id, Math.round(a.x), Math.round(a.y), a.pose])
  );

  // 3) Transição de snapshot (idle -> working) desloca andando pelo corredor (nunca teleporte)
  const engMove = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  engMove.syncFromDerived([sampleAgents[0]], { degraded: false, officeOpen: true });
  const startX = engMove.getActor('bento').x;
  const startY = engMove.getActor('bento').y;
  engMove.syncFromDerived([{ ...sampleAgents[0], status: 'working', taskLabel: '#25 Montagem' }], { degraded: false, officeOpen: true });
  const bentoMid = engMove.getActor('bento');
  assert.equal(bentoMid.x, startX, 'Não deve teleportar no instante da transição');
  assert.equal(bentoMid.y, startY, 'Não deve teleportar no instante da transição');
  assert.ok(bentoMid.waypoints.length >= 2, 'Deve gerar caminho por waypoints até o Estúdio TikTok');

  let sawWalk1 = false;
  let sawWalk2 = false;
  for (let i = 0; i < 220; i += 1) {
    engMove.step(0.1);
    if (bentoMid.pose === 'walk1') sawWalk1 = true;
    if (bentoMid.pose === 'walk2') sawWalk2 = true;
  }
  assert.ok(sawWalk1 && sawWalk2, 'Deve alternar walk1/walk2 durante o deslocamento');
  assert.equal(bentoMid.currentRoomId, 'estudio_tiktok');
  assert.equal(bentoMid.pose, 'work');

  // 4) Honestidade: idle nunca entra em pose 'work' nem vai a mesa de canal; working faz pausa curta na copa e volta
  const engIdle = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  engIdle.syncFromDerived([
    sampleAgents[0], // idle
    sampleAgents[1], // queued
    sampleAgents[2], // working
    { id: 'sofia', name: 'Sofia', role: 'IG', outfit: '#ec4899', skin: '#f1c27d', hair: '#3b0764', roomId: 'quarto_instagram', restRoom: 'lounge', desk: [770, 176], rest: [380, 430], status: 'done', taskLabel: 'Reel publicado', raisedHand: false },
    { id: 'caio', name: 'Caio', role: 'YT', outfit: '#dc2626', skin: '#c68642', hair: '#1f2937', roomId: 'biblioteca_youtube', restRoom: 'lounge', desk: [615, 182], rest: [335, 430], status: 'blocked', taskLabel: 'Bloqueado', raisedHand: false }
  ], { degraded: false, officeOpen: true });

  const caioStart = [engIdle.getActor('caio').x, engIdle.getActor('caio').y];
  let sawDoneJump = false;
  let sawCoffeeBreak = false;
  const channelWorkRooms = new Set(['estudio_tiktok', 'biblioteca_youtube', 'quarto_instagram', 'escritorio_esteira']);

  for (let i = 0; i < 450; i += 1) {
    engIdle.step(0.1);
    const b = engIdle.getActor('bento');
    const n = engIdle.getActor('nina');
    const l = engIdle.getActor('livia');
    const s = engIdle.getActor('sofia');
    const c = engIdle.getActor('caio');

    assert.notEqual(b.activeEffect, 'pc_screen', 'Agente idle nunca pode usar PC de canal');
    if (b.waypoints.length === 0) {
      assert.ok(COMMON_AMBIENT_ROOMS.includes(b.currentRoomId) || b.currentRoomId === b.restRoom, 'Agente idle só descansa em salas comuns');
      assert.equal(channelWorkRooms.has(b.currentRoomId), false, 'Agente idle nunca senta em sala de produção de canal');
    }
    assert.notEqual(n.pose, 'work', 'Agente queued nunca finge trabalhar');
    if (l.substate === 'coffee_break') sawCoffeeBreak = true;
    if (s.jumpOffset < -1) sawDoneJump = true;
    assert.equal(c.x, caioStart[0], 'Agente blocked permanece parado');
    assert.equal(c.y, caioStart[1], 'Agente blocked permanece parado');
  }
  assert.ok(sawDoneJump, 'Agente done deve comemorar com pulinho');
  assert.ok(sawCoffeeBreak, 'Agente working deve fazer pausa curta na copa sem perder status working');
  assert.equal(engIdle.getActor('livia').status, 'working');

  // 5) Y-sort estrito no getRenderList()
  const rendered = engIdle.getRenderList();
  for (let i = 1; i < rendered.length; i += 1) {
    assert.ok(rendered[i].y >= rendered[i - 1].y, 'RenderList deve estar ordenada por Y crescente');
  }

  // 6) Modo degradado congela novas transições comportamentais
  const engDeg = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  engDeg.syncFromDerived([sampleAgents[0]], { degraded: false, officeOpen: true });
  engDeg.syncFromDerived([{ ...sampleAgents[0], status: 'working' }], { degraded: true, officeOpen: true });
  assert.equal(engDeg.getActor('bento').waypoints.length, 0, 'Modo degradado deve congelar novos deslocamentos');

  // 7) Contrato de integração em casa.html
  const casaHtml = fs.readFileSync(path.join(__dirname, '..', 'casa.html'), 'utf8');
  assert.match(casaHtml, /lib\/casa\/behavior\.js/);
  assert.match(casaHtml, /drawPropAnimations/);
  assert.match(casaHtml, /connect-src 'none'/);
});

test('Casa-4 (interação com objetos): reserva exclusiva, liberação em transição, idle nunca mesa de canal e sequência aproximação->uso', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const {
    INTERACTION_POINTS,
    POINTS_BY_ID,
    canAgentUsePoint,
    InteractionReservationManager
  } = require('../lib/casa/interactions.js');
  const { CasaBehaviorEngine } = require('../lib/casa/behavior.js');

  // 1) Cobertura declarativa de props obrigatórios em dados
  const kinds = new Set(INTERACTION_POINTS.map((p) => p.kind));
  for (const reqKind of ['desk', 'sofa', 'coffee', 'fridge', 'table', 'bookshelf', 'kanban', 'reception', 'vault', 'workbench', 'car', 'bridge', 'pond']) {
    assert.ok(kinds.has(reqKind), `Prop obrigatório ausente nos pontos declarativos: ${reqKind}`);
  }
  assert.equal(INTERACTION_POINTS.filter((p) => p.kind === 'sofa').length, 2, 'Sofá do lounge deve ter 2 lugares');

  // 2) Honestidade: agente idle NUNCA pode reservar nenhuma mesa de produção de canal
  const idleBento = { id: 'bento', status: 'idle' };
  for (const pt of INTERACTION_POINTS.filter((p) => p.isChannelDesk)) {
    assert.equal(canAgentUsePoint(pt, idleBento), false, `idle não pode usar mesa de canal ${pt.id}`);
  }

  // 3) Reserva exclusiva (1 por ponto) e prioridade absoluta para working
  const mgr = new InteractionReservationManager();
  const idleA = { id: 'helena', status: 'idle' };
  const idleB = { id: 'greta', status: 'idle' };
  assert.equal(mgr.reserve('copa_coffee', idleA).ok, true);
  assert.equal(mgr.reserve('copa_coffee', idleB).ok, false);
  assert.equal(mgr.reserve('copa_coffee', idleB).reason, 'occupied');

  // Priority (working) desaloja ocupante não-prioritário na copa_coffee se necessário
  const workLivia = { id: 'livia', status: 'working' };
  const prioRes = mgr.reserve('copa_coffee', workLivia, { priority: true });
  assert.equal(prioRes.ok, true);
  assert.equal(prioRes.evictedAgentId, 'helena');
  assert.equal(mgr.getOccupant('copa_coffee'), 'livia');

  // 4) Sequência completa no motor: aproximação -> alinhamento -> uso (efeito ativo) -> liberação em transição de status
  const bentoDef = {
    id: 'bento', name: 'Bento', role: 'Editor', outfit: '#0d9488', skin: '#e0ac69', hair: '#1e293b',
    roomId: 'estudio_tiktok', restRoom: 'lounge', desk: [478, 176], rest: [285, 430],
    status: 'idle', taskLabel: 'Idle', raisedHand: false
  };
  const eng = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  eng.syncFromDerived([bentoDef], { degraded: false, officeOpen: true });

  // Força bento a sentar no sofá do lounge
  const sofaPt = POINTS_BY_ID.lounge_sofa_1;
  assert.equal(eng._startInteraction(eng.getActor('bento'), sofaPt), true);
  assert.equal(eng.getActor('bento').interactionPhase, 'approaching');
  // Último waypoint antes do alinhamento deve ser o ponto de aproximação (nunca direto em usePos)
  const lastApproachWp = eng.getActor('bento').waypoints[eng.getActor('bento').waypoints.length - 1];
  assert.deepEqual([lastApproachWp.x, lastApproachWp.y], sofaPt.approach);

  let sawAligning = false;
  let sawSofaUsing = false;
  for (let i = 0; i < 60; i += 1) {
    eng.step(0.1);
    if (eng.getActor('bento').interactionPhase === 'aligning') sawAligning = true;
    if (eng.getActor('bento').interactionPhase === 'using') {
      sawSofaUsing = true;
      break;
    }
  }
  assert.ok(sawAligning, 'Deve passar pela fase aligning antes de sentar');
  assert.ok(sawSofaUsing, 'Deve atingir fase using no sofá');
  assert.equal(eng.getActivePropEffects().lounge_sofa_1.effect, 'sofa_sit');

  // Transição de status idle -> working libera o sofá imediatamente e reserva mesa do Estúdio TikTok
  eng.syncFromDerived([{ ...bentoDef, status: 'working', taskLabel: '#25 Montagem' }], { degraded: false, officeOpen: true });
  assert.equal(eng.reservations.isOccupied('lounge_sofa_1'), false, 'Sofá deve ser liberado imediatamente na transição');
  const deskId = eng.getActor('bento').interactionPointId;
  assert.ok(deskId === 'tiktok_desk_1' || deskId === 'tiktok_desk_2', 'Working deve reservar mesa do Estúdio TikTok');
  assert.equal(eng.getActor('bento').interactionPhase, 'approaching');

  // Anda até a mesa, alinha e acende a tela do PC
  for (let i = 0; i < 280; i += 1) {
    eng.step(0.1);
    if (eng.getActor('bento').interactionPhase === 'using') break;
  }
  assert.equal(eng.getActor('bento').interactionPhase, 'using');
  assert.equal(eng.getActivePropEffects()[deskId].effect, 'pc_screen');

  // 5) Contrato de integração em casa.html
  const casaHtml = fs.readFileSync(path.join(__dirname, '..', 'casa.html'), 'utf8');
  assert.match(casaHtml, /lib\/casa\/interactions\.js/);
  assert.match(casaHtml, /getActivePropEffects/);
  assert.match(casaHtml, /connect-src 'none'/);
});

test('Casa-4.1 (polimento): âncoras dentro dos cômodos sem sobrepor móveis, corredor sem parada, sit/stand suave, anti-loop e desvio lateral', () => {
  const { INTERACTION_POINTS, POINTS_BY_ID, InteractionReservationManager } = require('../lib/casa/interactions.js');
  const { ROOM_GEOMETRY, isInHallway, CasaBehaviorEngine } = require('../lib/casa/behavior.js');

  // 1) Todos os 24 pontos têm approach e usePos estritamente dentro do cômodo e fora da parede superior/corredor
  for (const pt of INTERACTION_POINTS) {
    const geo = ROOM_GEOMETRY[pt.roomId];
    assert.ok(geo, `Cômodo desconhecido em ${pt.id}`);
    for (const [label, coord] of [['approach', pt.approach], ['usePos', pt.usePos]]) {
      assert.ok(coord[0] >= geo.x + 12 && coord[0] <= geo.x + geo.w - 12, `${pt.id}.${label} X fora do cômodo`);
      assert.ok(coord[1] >= geo.y + 34 && coord[1] <= geo.y + geo.h - 10, `${pt.id}.${label} Y fora do cômodo`);
      assert.equal(isInHallway(coord[1]), false, `${pt.id}.${label} não pode ficar no corredor`);
    }
    if (pt.kind === 'kanban' || pt.kind === 'bookshelf' || pt.kind === 'vault' || pt.kind === 'workbench') {
      assert.ok(pt.usePos[1] >= geo.y + 70, `${pt.id} deve ficar em frente ao móvel, não sobreposto à parede/móvel`);
    }
  }

  // 2) Corredor sem parada: se um morador ficar sem waypoints no corredor central, o motor tira-o imediatamente
  const sofiaDef = {
    id: 'sofia', name: 'Sofia', role: 'IG', outfit: '#ec4899', skin: '#f1c27d', hair: '#3b0764',
    roomId: 'quarto_instagram', restRoom: 'lounge', desk: [770, 224], rest: [380, 434],
    status: 'idle', taskLabel: 'Idle', raisedHand: false
  };
  const eng = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  eng.syncFromDerived([sofiaDef], { degraded: false, officeOpen: true });
  const sofia = eng.getActor('sofia');
  sofia.x = 500;
  sofia.y = 307; // meio do corredor central
  sofia.waypoints = [];
  eng.step(0.1);
  assert.ok(sofia.waypoints.length > 0, 'Morador parado no corredor deve receber waypoints para sair imediatamente');

  // 3) Interpolação suave de sentar/levantar + anti-loop de ponto repetido
  const mgr = new InteractionReservationManager();
  const nextSeat = mgr.findAvailableFor({ id: 'sofia', status: 'idle' }, {
    roomId: 'lounge', kind: 'sofa', excludePointId: 'lounge_sofa_1'
  });
  assert.equal(nextSeat.id, 'lounge_sofa_2', 'Anti-loop deve evitar repetir o mesmo assento em seguida');

  const engSit = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  engSit.syncFromDerived([sofiaDef], { degraded: false, officeOpen: true });
  const sActor = engSit.getActor('sofia');
  sActor.x = POINTS_BY_ID.lounge_sofa_1.usePos[0];
  sActor.y = POINTS_BY_ID.lounge_sofa_1.usePos[1];
  engSit._startInteraction(sActor, POINTS_BY_ID.lounge_sofa_1, { immediate: false });
  sActor.waypoints = [];
  sActor.interactionPhase = 'aligning';
  engSit.step(0.05); // entra em using com targetSeatOffsetY=4
  engSit.step(0.05); // interpola gradualmente
  const expectedSeatY = POINTS_BY_ID.lounge_sofa_1.seatOffsetY;
  assert.ok(sActor.seatOffsetY > 0 && sActor.seatOffsetY < expectedSeatY, `Sentar deve interpolar suavemente (seatOffsetY=${sActor.seatOffsetY})`);
  for (let i = 0; i < 10; i += 1) engSit.step(0.05);
  assert.equal(sActor.seatOffsetY, expectedSeatY, 'Deve atingir o seatOffsetY final após transição curta');

  // 4) Velocidade individual variada e desvio lateral suave ao cruzar
  const helenaDef = { ...sofiaDef, id: 'helena', name: 'Helena' };
  const engCross = new CasaBehaviorEngine({ dayKey: '2026-12-29' });
  engCross.syncFromDerived([sofiaDef, helenaDef], { degraded: false, officeOpen: true });
  const a1 = engCross.getActor('sofia');
  const a2 = engCross.getActor('helena');
  assert.notEqual(a1.speedFactor, a2.speedFactor, 'Moradores devem ter velocidade individual variada');
  a1.x = 400; a1.y = 307; a1.waypoints = [{ x: 600, y: 307 }];
  a2.x = 412; a2.y = 307; a2.waypoints = [{ x: 200, y: 307 }];
  engCross.step(0.1);
  assert.ok(a1.avoidOffsetY * a2.avoidOffsetY < 0, 'Moradores cruzando perto devem aplicar desvio lateral oposto');
});

test('Casa-5 (layout coerente + física AABB + A*): cadeira atrás da mesa, desvio de móveis, destino bloqueado e alcance das 24 interações', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const {
    ROOM_PROPS,
    PROP_COLLIDERS,
    WALL_COLLIDERS,
    isPointBlocked,
    segmentHitsCollider,
    findPathAStar
  } = require('../lib/casa/layout.js');
  const { INTERACTION_POINTS } = require('../lib/casa/interactions.js');

  assert.ok(PROP_COLLIDERS.length >= 25, 'Todos os móveis grandes devem possuir AABB física');
  assert.ok(WALL_COLLIDERS.length >= 30, 'Paredes dos cômodos devem possuir colisão com abertura apenas nas portas');

  // 1) Em TODOS os conjuntos mesa+cadeira, a cadeira fica ATRÁS da mesa (chair.y < desk.y) e alinhada horizontalmente
  const desksBySet = new Map();
  const chairsBySet = new Map();
  for (const p of ROOM_PROPS) {
    if (!p.deskSet) continue;
    if (p.deskSet.role === 'desk') desksBySet.set(p.deskSet.setId, p);
    if (p.deskSet.role === 'chair') chairsBySet.set(p.deskSet.setId, p);
  }
  assert.ok(desksBySet.size >= 10, 'Deve haver pelo menos 10 conjuntos mesa+cadeira declarados');
  for (const [setId, desk] of desksBySet.entries()) {
    const chair = chairsBySet.get(setId);
    assert.ok(chair, `Conjunto ${setId} sem cadeira pareada`);
    assert.ok(chair.y < desk.y, `Cadeira ${chair.id} deve ficar ATRÁS da mesa ${desk.id} (chair.y=${chair.y} < desk.y=${desk.y})`);
    assert.ok(chair.baseY < desk.baseY, `Profundidade: cadeira ${chair.id} deve desenhar atrás da mesa ${desk.id}`);
    const chairCenterX = chair.x + chair.w / 2;
    assert.ok(chairCenterX >= desk.x && chairCenterX <= desk.x + desk.w, `Cadeira ${chair.id} deve estar alinhada horizontalmente com ${desk.id}`);
  }

  // 2) Pathfinding A* desvia de mesa, sofá, mesinha de centro, carro e paredes sem cruzar AABB
  const physicsPaths = [
    [{ x: 332, y: 312 }, { x: 262, y: 464 }], // corredor -> lateral do sofá (desvia da mesinha de centro)
    [{ x: 727, y: 312 }, { x: 776, y: 464 }], // corredor -> bancada da garagem (desvia do carro)
    [{ x: 115, y: 248 }, { x: 172, y: 144 }], // porta recepção -> trás do balcão (contorna balcão)
    [{ x: 440, y: 248 }, { x: 442, y: 184 }], // porta estúdio -> corredor entre mesas
    [{ x: 135, y: 444 }, { x: 922, y: 184 }]  // copa -> escritório esteira (atravessa portas e corredor)
  ];
  for (const [from, to] of physicsPaths) {
    const pathPts = findPathAStar(from, to);
    assert.ok(pathPts.length >= 1, 'A* deve retornar caminho válido');
    for (let i = 1; i < pathPts.length; i += 1) {
      const hit = segmentHitsCollider(pathPts[i - 1], pathPts[i], 0);
      assert.equal(hit, null, `Caminho A* não pode cruzar colisor (${hit && hit.id}) no segmento ${i}`);
    }
  }

  // 3) Destino bloqueado (dentro do carro / cofre) não trava: cai para célula livre próxima
  const blockedGoal = { x: 690, y: 486 }; // centro do carro da garagem
  assert.equal(isPointBlocked(blockedGoal.x, blockedGoal.y, 0), true);
  const fallbackPath = findPathAStar({ x: 727, y: 312 }, blockedGoal);
  assert.ok(fallbackPath.length >= 1);
  const lastFallback = fallbackPath[fallbackPath.length - 1];
  assert.equal(isPointBlocked(lastFallback.x, lastFallback.y, 0), false, 'Destino bloqueado deve cair em ponto livre');

  // 4) Todos os 24 pontos de interação são alcançáveis a partir do corredor central sem atravessar colisor
  const hallOrigin = { x: 520, y: 312 };
  for (const pt of INTERACTION_POINTS) {
    const p = findPathAStar(hallOrigin, pt.approach);
    assert.ok(p.length >= 1, `Ponto ${pt.id} deve ser alcançável via A*`);
    for (let i = 1; i < p.length; i += 1) {
      const hit = segmentHitsCollider(p[i - 1], p[i], 0);
      assert.equal(hit, null, `Caminho até ${pt.id}.approach não pode cruzar ${hit && hit.id}`);
    }
  }

  // 5) Contrato de integração em casa.html
  const casaHtml = fs.readFileSync(path.join(__dirname, '..', 'casa.html'), 'utf8');
  assert.match(casaHtml, /lib\/casa\/layout\.js/);
  assert.match(casaHtml, /ROOM_PROPS/);
  assert.match(casaHtml, /depthItems\.sort/);
  assert.match(casaHtml, /connect-src 'none'/);
});

test('Casa-5.1 (portas reais e zero atravessamento): 110 pares de cômodos só cruzam por vãos de porta + simulação 60s sem nenhum frame sobre parede', () => {
  const {
    ROOM_RECTS,
    DOOR_OPENINGS,
    WALL_COLLIDERS,
    PROP_COLLIDERS,
    segmentHitsCollider,
    findPathAStar
  } = require('../lib/casa/layout.js');
  const { CASA_AGENTS, deriveCasaState } = require('../lib/casa/model.js');
  const { CasaBehaviorEngine } = require('../lib/casa/behavior.js');
  const { FixturePipelineReadAdapter } = require('../lib/pipeline/read-adapter.js');

  // 1) Nenhum prop sólido bloqueia o vão de nenhuma porta
  for (const d of DOOR_OPENINGS) {
    const clearRect = { x: d.x1 + 4, y: d.y - 20, w: d.width - 8, h: 40 };
    for (const pc of PROP_COLLIDERS) {
      const overlaps = !(pc.x + pc.w <= clearRect.x || pc.x >= clearRect.x + clearRect.w || pc.y + pc.h <= clearRect.y || pc.y >= clearRect.y + clearRect.h);
      assert.equal(overlaps, false, `Prop ${pc.id} não pode bloquear o vão da porta de ${d.roomId}`);
    }
  }

  // 2) TODOS os 110 pares de cômodos (11 x 10): rota A* cruza paredes SOMENTE pelos vãos de porta
  const roomPoints = ROOM_RECTS.map((r) => ({
    id: r.id,
    pt: { x: r.door[0], y: r.row === 'top' ? r.door[1] - 26 : r.door[1] + 26 }
  }));
  let checkedPairs = 0;
  for (const from of roomPoints) {
    for (const to of roomPoints) {
      if (from.id === to.id) continue;
      const pathPts = findPathAStar(from.pt, to.pt);
      assert.ok(pathPts.length >= 1, `Rota ${from.id}->${to.id} deve existir`);
      const fullPts = [from.pt, ...pathPts];
      for (let i = 1; i < fullPts.length; i += 1) {
        const hit = segmentHitsCollider(fullPts[i - 1], fullPts[i], 0);
        assert.equal(hit, null, `Rota ${from.id}->${to.id} cruzou colisor ${hit && hit.id}`);
      }
      checkedPairs += 1;
    }
  }
  assert.equal(checkedPairs, 110);

  // 3) Simulação longa (60s = 600 ticks) com os 14 moradores: NENHUM frame com morador sobre parede
  const adapter = new FixturePipelineReadAdapter();
  const snap = adapter._buildSnapshot ? adapter._buildSnapshot() : null;
  const derived = deriveCasaState(snap || { items: [], reserves: [], activity: [] }, {
    nowDate: new Date('2026-12-30T12:00:00.000Z'),
    officeOpen: true
  });
  const eng = new CasaBehaviorEngine({ dayKey: '2026-12-30' });
  eng.syncFromDerived(
    derived.agents.map((a) => ({
      ...a,
      desk: [ROOM_RECTS.find((r) => r.id === a.roomId).door[0], ROOM_RECTS.find((r) => r.id === a.roomId).row === 'top' ? 240 : 372],
      rest: [ROOM_RECTS.find((r) => r.id === a.restRoom).door[0], ROOM_RECTS.find((r) => r.id === a.restRoom).row === 'top' ? 240 : 372]
    })),
    { degraded: false, officeOpen: true }
  );

  assert.equal(CASA_AGENTS.length, 14);
  for (let tick = 0; tick < 600; tick += 1) {
    eng.step(0.1);
    for (const actor of eng.getRenderList()) {
      const rx = actor.x;
      const ry = actor.y + (actor.avoidOffsetY || 0);
      for (const w of WALL_COLLIDERS) {
        const insideWall = rx >= w.x && rx <= w.x + w.w && ry >= w.y && ry <= w.y + w.h;
        assert.equal(insideWall, false, `Frame ${tick}: ${actor.id} (${Math.round(rx)},${Math.round(ry)}) sobre parede ${w.id}`);
      }
    }
  }
});

test('Casa-5.2 (orientação coerente): cadeira/mesa no mesmo sentido em todos os conjuntos e sofá com assento na frente do encosto', () => {
  const { ROOM_PROPS } = require('../lib/casa/layout.js');
  const { POINTS_BY_ID } = require('../lib/casa/interactions.js');

  // 1) Todos os conjuntos mesa+cadeira têm orientação declarada igual (mesa, monitor, teclado e cadeira no mesmo sentido)
  const desksBySet = new Map();
  const chairsBySet = new Map();
  for (const p of ROOM_PROPS) {
    if (!p.deskSet) continue;
    if (p.deskSet.role === 'desk') desksBySet.set(p.deskSet.setId, p);
    if (p.deskSet.role === 'chair') chairsBySet.set(p.deskSet.setId, p);
  }
  for (const [setId, desk] of desksBySet.entries()) {
    const chair = chairsBySet.get(setId);
    assert.ok(chair, `Conjunto ${setId} sem cadeira`);
    assert.equal(chair.orientation, desk.orientation, `Cadeira ${chair.id} e mesa ${desk.id} devem ter a mesma orientação`);
    assert.equal(chair.deskSet.seatSide, desk.deskSet.seatSide, `seatSide divergente em ${setId}`);
    if (desk.prop === 'desk_south') {
      assert.equal(chair.prop, 'chair_south', `Mesa frontal ${desk.id} deve parear com chair_south`);
    }
  }

  // 2) Sofá do Lounge: assento NA FRENTE do encosto (morador desenha sobre o assento, nunca atrás do encosto) e mesinha na frente
  const sofa = ROOM_PROPS.find((p) => p.id === 'lng_sofa');
  const ctable = ROOM_PROPS.find((p) => p.id === 'lng_ctable');
  assert.ok(sofa && ctable);
  assert.equal(sofa.seatSide, 'south');
  assert.ok(ctable.y > sofa.y, 'Mesinha de centro deve ficar NA FRENTE do sofá');
  for (const seatId of ['lounge_sofa_1', 'lounge_sofa_2']) {
    const pt = POINTS_BY_ID[seatId];
    assert.ok(pt.usePos[1] + 14 > sofa.baseY, `${seatId} deve desenhar NA FRENTE do encosto do sofá (sortY > sofa.baseY)`);
    assert.ok(pt.usePos[1] < ctable.y, `${seatId} deve ficar entre o encosto do sofá e a mesinha de centro`);
  }
});

test('Casa-5.3 (estação legível, Copa 4 lugares, salas equipadas, corredor sem parada e rótulos): contrato completo', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOM_PROPS } = require('../lib/casa/layout.js');
  const { INTERACTION_POINTS } = require('../lib/casa/interactions.js');

  // 1) Toda estação desk_south tem cadeira chair_south alta e visível acima do tampo (>= 18px acima)
  const desks = ROOM_PROPS.filter((p) => p.prop === 'desk_south');
  assert.ok(desks.length >= 8);
  for (const desk of desks) {
    const chair = ROOM_PROPS.find((p) => p.deskSet && p.deskSet.setId === desk.deskSet.setId && p.deskSet.role === 'chair');
    assert.ok(chair, `Mesa ${desk.id} precisa de cadeira pareada`);
    assert.equal(chair.prop, 'chair_south');
    assert.ok(desk.y - chair.y >= 18, `Encosto de ${chair.id} deve aparecer visível acima do tampo de ${desk.id}`);
    assert.ok(chair.h >= 32, `Cadeira ${chair.id} deve ter altura legível`);
  }

  // 2) Copa com 4 cadeiras ao redor da mesa (2 norte + 2 sul) e 4 pontos de interação
  const copaChairs = ROOM_PROPS.filter((p) => p.roomId === 'copa' && (p.prop === 'chair_south' || p.prop === 'chair_north'));
  assert.equal(copaChairs.length, 4, 'Copa deve ter 4 cadeiras ao redor da mesa');
  const copaTablePts = INTERACTION_POINTS.filter((p) => p.roomId === 'copa' && p.kind === 'table');
  assert.equal(copaTablePts.length, 4, 'Copa deve ter 4 lugares interativos na mesa');

  // 3) Recepção com cadeiras de espera encostadas na parede esquerda (sem cadeira solta)
  const waitChairs = ROOM_PROPS.filter((p) => p.roomId === 'recepcao' && p.prop === 'wait_chair_east');
  assert.equal(waitChairs.length, 2);
  for (const wc of waitChairs) {
    assert.ok(wc.x <= 48, `Cadeira de espera ${wc.id} deve ficar encostada na parede esquerda`);
  }

  // 4) Salas de apoio mobiliadas (Hub, Instagram e Esteira não são salões vazios)
  assert.ok(ROOM_PROPS.some((p) => p.roomId === 'hub' && p.prop === 'side_shelf'));
  assert.ok(ROOM_PROPS.some((p) => p.roomId === 'quarto_instagram' && p.prop === 'studio_kit'));
  assert.ok(ROOM_PROPS.some((p) => p.roomId === 'escritorio_esteira' && p.prop === 'floor_lamp'));

  // 5) Pass dedicado de rótulos sem sobreposição/corte em casa.html
  const casaHtml = fs.readFileSync(path.join(__dirname, '..', 'casa.html'), 'utf8');
  assert.match(casaHtml, /drawAgentNameplates/);
  assert.match(casaHtml, /drawWaitChairEast/);
  assert.match(casaHtml, /drawChairNorth/);
});

test('Casa-5.4 (cadeira inconfundível, sentar real, fila na porta e simulação ao vivo 60s): fecha brecha fixture × ao vivo', () => {
  const {
    ROOM_RECTS,
    ROOM_PROPS,
    DOOR_OPENINGS,
    WALL_COLLIDERS,
    PROP_COLLIDERS
  } = require('../lib/casa/layout.js');
  const { INTERACTION_POINTS } = require('../lib/casa/interactions.js');
  const { deriveCasaState } = require('../lib/casa/model.js');
  const { CasaBehaviorEngine, ROOM_GEOMETRY } = require('../lib/casa/behavior.js');

  // 1) Geometria de visibilidade das cadeiras: área visível acima do tampo >= 680 px² em TODA estação
  const desks = ROOM_PROPS.filter((p) => p.prop === 'desk_south' || p.prop === 'reception');
  assert.ok(desks.length >= 9);
  for (const desk of desks) {
    const chair = ROOM_PROPS.find((p) => p.deskSet && p.deskSet.setId === desk.deskSet.setId && p.deskSet.role === 'chair');
    assert.ok(chair, `Estação ${desk.id} precisa de cadeira pareada`);
    const visibleAbove = desk.y - chair.y;
    const visibleArea = chair.w * visibleAbove;
    assert.ok(visibleAbove >= 22, `Encosto de ${chair.id} deve sobressair >=22px acima de ${desk.id} (atual ${visibleAbove}px)`);
    assert.ok(visibleArea >= 680, `Área visível de ${chair.id} acima de ${desk.id} deve ser >=680px² (atual ${visibleArea}px²)`);
  }

  // 2) Todos os ROOM_GEOMETRY.spots estão livres de paredes e móveis sólidos
  for (const geo of Object.values(ROOM_GEOMETRY)) {
    for (const [sx, sy] of geo.spots) {
      for (const c of [...WALL_COLLIDERS, ...PROP_COLLIDERS]) {
        const inside = sx >= c.x && sx <= c.x + c.w && sy >= c.y && sy <= c.y + c.h;
        assert.equal(inside, false, `Spot (${sx},${sy}) de ${geo.id} não pode cair sobre ${c.id}`);
      }
    }
  }

  // 3) Reprodução do snapshot AO VIVO do print do Lucas (quase todos idle, Vera em alerta crítico 0d, 0 itens em_curso)
  const liveReproSnapshot = {
    source: 'staging',
    generatedAt: '2026-12-30T15:00:00.000Z',
    items: [
      { id: 'tt-live-1', canal: 'tiktok_dentroem3d', tema: 'Chuveiro elétrico', etapa: 'agendado', emCurso: false, agendadoPara: '2026-12-30T22:00:00Z' },
      { id: 'ig-live-1', canal: 'instagram_futureaihub1', tema: 'Reels IA', etapa: 'agendado', emCurso: false, agendadoPara: '2026-12-30T22:00:00Z' }
    ],
    reserves: [
      { canal: 'tiktok_dentroem3d', postsAgendados: 0, garantidoAte: '2026-12-29' },
      { canal: 'instagram_futureaihub1', postsAgendados: 0, garantidoAte: '2026-12-29' }
    ],
    activity: []
  };
  const derived = deriveCasaState(liveReproSnapshot, {
    nowDate: new Date('2026-12-30T15:00:00.000Z'),
    officeOpen: true
  });

  const eng = new CasaBehaviorEngine({ dayKey: '2026-12-30' });
  eng.syncFromDerived(
    derived.agents.map((a) => ({
      ...a,
      desk: [ROOM_RECTS.find((r) => r.id === a.roomId).door[0], ROOM_RECTS.find((r) => r.id === a.roomId).row === 'top' ? 240 : 372],
      rest: [ROOM_RECTS.find((r) => r.id === a.restRoom).door[0], ROOM_RECTS.find((r) => r.id === a.restRoom).row === 'top' ? 240 : 372]
    })),
    { degraded: false, officeOpen: true }
  );

  // Muse gerente começa sentada na mesa do Hub mesmo quando idle/aguardando
  const muse = eng.getActor('muse');
  assert.equal(muse.interactionPointId, 'hub_desk', 'Muse gerente deve sentar na mesa do Hub quando idle/aguardando');
  assert.equal(muse.interactionPhase, 'using');

  // Conjunto de assentos/pontos declarados (única exceção permitida para estar dentro de AABB de prop, ex. sofá)
  const declaredSeatPts = INTERACTION_POINTS.map((p) => p.usePos);
  const nearDeclaredSeat = (x, y) => declaredSeatPts.some(([ux, uy]) => Math.hypot(x - ux, y - uy) <= 22);

  // 4) Simulação autônoma 60s (600 ticks) SEM place() forçado:
  //    - ZERO frames dentro de WALL_COLLIDERS
  //    - ZERO frames dentro de PROP_COLLIDERS fora de assento declarado em uso/encaixe
  //    - ZERO sobreposição simultânea (<=12px) dentro de vão de porta
  for (let tick = 0; tick < 600; tick += 1) {
    eng.step(0.1);
    const actors = eng.getRenderList();
    for (const actor of actors) {
      const rx = actor.x;
      const ry = actor.y + (actor.avoidOffsetY || 0);
      for (const w of WALL_COLLIDERS) {
        const inWall = rx >= w.x && rx <= w.x + w.w && ry >= w.y && ry <= w.y + w.h;
        assert.equal(inWall, false, `LiveRepro tick ${tick}: ${actor.id} (${Math.round(rx)},${Math.round(ry)}) sobre parede ${w.id}`);
      }
      const inInteraction = actor.interactionPhase === 'using' || actor.interactionPhase === 'aligning' || actor.interactionPhase === 'leaving';
      if (!inInteraction || !nearDeclaredSeat(rx, ry)) {
        for (const pc of PROP_COLLIDERS) {
          const inProp = rx >= pc.x && rx <= pc.x + pc.w && ry >= pc.y && ry <= pc.y + pc.h;
          assert.equal(inProp, false, `LiveRepro tick ${tick}: ${actor.id} (${Math.round(rx)},${Math.round(ry)}) sobre prop ${pc.id} (phase=${actor.interactionPhase})`);
        }
      }
    }
    // Sem congestionamento/empilhamento no vão da porta
    for (const d of DOOR_OPENINGS) {
      const inDoor = actors.filter((a) => Math.abs(a.x - d.cx) <= 18 && Math.abs(a.y - d.y) <= 12);
      assert.ok(inDoor.length <= 1, `LiveRepro tick ${tick}: ${inDoor.length} moradores empilhados na porta de ${d.roomId} (${inDoor.map((a) => a.id).join(',')})`);
    }
  }
});
