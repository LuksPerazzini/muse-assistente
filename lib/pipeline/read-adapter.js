'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  PIPELINE_STAGES,
  CHANNEL_META,
  DEFAULT_STALE_THRESHOLD_MS,
  evaluateReserves,
  checkSourceStaleness,
  buildSevenDayAgenda,
  extractIsoLocalParts
} = require('./model.js');

const DEFAULT_FIXTURE_PATH = path.join(__dirname, 'fixture-2026-12-28.json');

/**
 * Contrato abstrato somente-leitura do painel "Esteira dos canais".
 * Fase 0: FixturePipelineReadAdapter (arquivo local versionado, sem rede).
 * Fase 1: SupabasePipelineReadAdapter (SELECT via RLS + polling 30s no processo main).
 * Nenhuma operação de escrita existe nesta interface.
 */
class PipelineReadAdapter {
  async getSnapshot(_options) {
    throw new Error('Not implemented');
  }

  subscribe(_onEvent, _options) {
    return () => {};
  }
}

class FixturePipelineReadAdapter extends PipelineReadAdapter {
  constructor({ fixturePath = DEFAULT_FIXTURE_PATH, staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS } = {}) {
    super();
    this.fixturePath = fixturePath;
    this.staleThresholdMs = staleThresholdMs;
  }

  async getSnapshot({ referenceNow } = {}) {
    const rawText = fs.readFileSync(this.fixturePath, 'utf8');
    const data = JSON.parse(rawText);

    const refNow = referenceNow || data.referenceNow;
    const updatedParts = extractIsoLocalParts(data.sourceUpdatedAt);
    const reservesEval = evaluateReserves(data.reserves, data.referenceDate, data.items);
    const staleness = checkSourceStaleness(data.sourceUpdatedAt, refNow, this.staleThresholdMs);
    const agenda7d = buildSevenDayAgenda(data.items, data.referenceDate);

    return {
      ok: true,
      readOnly: true,
      mode: 'fixture',
      phase: data.phase || 'FASE 0 · LEITURA',
      timezone: data.timezone || 'America/Sao_Paulo',
      referenceDate: data.referenceDate,
      referenceNow: refNow,
      sourceLabel: data.sourceLabel || 'Dados de exemplo',
      sourceUpdatedAt: data.sourceUpdatedAt || null,
      sourceUpdatedTime: updatedParts ? updatedParts.time : '—',
      staleness,
      stages: PIPELINE_STAGES,
      channels: CHANNEL_META,
      reserves: reservesEval.channels,
      minimumReserve: reservesEval.minimum,
      items: Array.isArray(data.items) ? data.items.map((item) => ({ ...item, arquivos: Array.isArray(item.arquivos) ? [...item.arquivos] : [] })) : [],
      agenda7d,
      activity: Array.isArray(data.activity) ? data.activity.map((ev) => ({ ...ev })) : [],
      simulationSteps: Array.isArray(data.simulationSteps) ? data.simulationSteps.map((st) => ({ ...st })) : []
    };
  }
}

module.exports = {
  PipelineReadAdapter,
  FixturePipelineReadAdapter,
  DEFAULT_FIXTURE_PATH
};
