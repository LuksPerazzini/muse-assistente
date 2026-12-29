#!/usr/bin/env node
'use strict';

/**
 * CLI somente-leitura do Coletor YouTube (Fatia 1E).
 * Lê resumo semanal em JSON (--file <caminho> ou --stdin), valida e envia via PipelineReporter.
 * --dry-run imprime todos os payloads sem enviar nada. Nunca imprime token.
 */

const fs = require('node:fs');
const { PipelineReporter } = require('../lib/pipeline/reporter.js');
const { collectYouTubeWeeklySummary } = require('../lib/pipeline/youtube-collector.js');

function parseArgs(argv) {
  const args = argv.slice(2);
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    if (!t.startsWith('--')) continue;
    const key = t.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

async function main() {
  const flags = parseArgs(process.argv);
  let rawText = '';

  try {
    if (typeof flags.file === 'string' && flags.file.trim()) {
      rawText = fs.readFileSync(flags.file.trim(), 'utf8').trim();
    } else if (flags.stdin) {
      rawText = fs.readFileSync(0, 'utf8').trim();
    } else {
      process.stdout.write(JSON.stringify({
        ok: false,
        erro: 'Uso: node scripts/youtube-collect.js --file <resumo.json> [--dry-run] [--fonte coletor:youtube] [--reference-date YYYY-MM-DD]'
      }) + '\n');
      process.exit(1);
    }
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, erro: 'Não foi possível ler o arquivo/stdin do resumo semanal.' }) + '\n');
    process.exit(1);
  }

  let entries;
  try {
    entries = JSON.parse(rawText);
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, erro: 'JSON do resumo semanal inválido.' }) + '\n');
    process.exit(1);
  }

  const reporter = new PipelineReporter({
    timeoutMs: flags['timeout-ms'] ? Number(flags['timeout-ms']) : undefined
  });

  const out = await collectYouTubeWeeklySummary(entries, {
    reporter,
    dryRun: Boolean(flags['dry-run']),
    fonte: typeof flags.fonte === 'string' && flags.fonte.trim() ? flags.fonte.trim() : 'coletor:youtube',
    referenceDate: typeof flags['reference-date'] === 'string' ? flags['reference-date'].trim() : null
  });

  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(out && out.ok ? 0 : 1);
}

main();
