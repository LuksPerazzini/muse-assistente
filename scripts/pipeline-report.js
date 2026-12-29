#!/usr/bin/env node
'use strict';

/**
 * CLI somente-escrita em sombra para rotinas TikTok/Instagram (Fatia 1D).
 * Subcomandos: item | transition | reserve
 * Lê payload via JSON em stdin (--stdin ou pipe), --json '{...}' ou flags simples.
 * --dry-run imprime o payload sem enviar nada. Nunca imprime token.
 */

const fs = require('node:fs');
const { PipelineReporter, buildDedupKey } = require('../lib/pipeline/reporter.js');

function parseArgs(argv) {
  const args = argv.slice(2);
  const subcommand = args[0] && !args[0].startsWith('-') ? args.shift() : '';
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { subcommand, flags };
}

function readStdinIfPresent(forceStdin) {
  if (!forceStdin) return '';
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

function buildPayloadFromFlags(subcommand, flags) {
  if (subcommand === 'item') {
    const p = {
      id: flags.id,
      canal: flags.canal,
      tema: flags.tema,
      formato: flags.formato,
      etapa: flags.etapa,
      agente_responsavel: flags.agente || flags['agente-responsavel'],
      fonte: flags.fonte
    };
    if (flags.prioridade) p.prioridade = flags.prioridade;
    if (flags['agendado-para']) p.agendado_para = flags['agendado-para'];
    if (flags['publicado-em']) p.publicado_em = flags['publicado-em'];
    if (flags['em-curso'] !== undefined) p.em_curso = flags['em-curso'] === true || flags['em-curso'] === 'true';
    return p;
  }

  if (subcommand === 'transition') {
    const itemId = flags['item-id'] || flags.id;
    const paraEtapa = flags['para-etapa'] || flags.etapa;
    const dateRef = flags.date || new Date().toISOString().slice(0, 10);
    const dedupKey = flags['dedup-key'] || buildDedupKey(itemId, paraEtapa, dateRef);
    const p = {
      item_id: itemId,
      dedup_key: dedupKey,
      para_etapa: paraEtapa,
      ator: flags.ator,
      fonte: flags.fonte
    };
    if (flags.agente || flags['agente-responsavel']) p.agente_responsavel = flags.agente || flags['agente-responsavel'];
    if (flags['agendado-para']) p.agendado_para = flags['agendado-para'];
    if (flags['publicado-em']) p.publicado_em = flags['publicado-em'];
    if (flags['em-curso'] !== undefined) p.em_curso = flags['em-curso'] === true || flags['em-curso'] === 'true';
    return p;
  }

  if (subcommand === 'reserve') {
    const p = {
      canal: flags.canal,
      posts_agendados: flags.posts !== undefined ? Number(flags.posts) : (flags['posts-agendados'] !== undefined ? Number(flags['posts-agendados']) : null),
      garantido_ate: flags['garantido-ate'] || null,
      fonte: flags.fonte
    };
    if (flags.observacao || flags['observacao-agenda']) p.observacao_agenda = flags.observacao || flags['observacao-agenda'];
    return p;
  }

  return null;
}

async function main() {
  const { subcommand, flags } = parseArgs(process.argv);
  if (!['item', 'transition', 'reserve'].includes(subcommand)) {
    process.stdout.write(JSON.stringify({
      ok: false,
      erro: 'Uso: node scripts/pipeline-report.js <item|transition|reserve> [--dry-run] [--json "{...}" | --stdin | flags]'
    }) + '\n');
    process.exit(1);
  }

  let payload = null;
  const rawJson = typeof flags.json === 'string' ? flags.json.trim() : readStdinIfPresent(Boolean(flags.stdin));
  if (rawJson) {
    try {
      payload = JSON.parse(rawJson);
    } catch {
      process.stdout.write(JSON.stringify({ ok: false, erro: 'JSON de entrada inválido.' }) + '\n');
      process.exit(1);
    }
  } else {
    payload = buildPayloadFromFlags(subcommand, flags);
  }

  const reporter = new PipelineReporter({
    timeoutMs: flags['timeout-ms'] ? Number(flags['timeout-ms']) : undefined
  });
  const opts = { dryRun: Boolean(flags['dry-run']) };

  let out;
  if (subcommand === 'item') out = await reporter.upsertItem(payload, opts);
  else if (subcommand === 'transition') out = await reporter.transition(payload, opts);
  else out = await reporter.upsertReserve(payload, opts);

  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(out && out.ok ? 0 : 1);
}

main();
