'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../lib/pwa-central.js');

async function buildSummaryForTool(tool, params) {
  // Replica o que o servidor faria ao montar summary_enc para este tool (decidido no hub)
  // Usamos stableStringify dos params para montar um resumo consistente com verifyApprovalSummaryMatchesParams.
  return { tool, params };
}

// ==================== H1: aprovação informada ====================
// Refuta "aprovação por subconjunto de campos": verifyApprovalSummaryMatchesParams exige
// os campos decisórios de cada tool no resumo, com default-deny para ferramentas desconhecidas.

test('H1: gmail.send_mail exige toEmail no resumo; campo ausente bloqueia', async () => {
  const res = core.verifyApprovalSummaryMatchesParams('gmail.send_mail', 'Enviar e-mail para joao@ex.com', { toEmail: 'joao@ex.com', subject: 'X' });
  assert.equal(res.ok, true);
});

test('H1: gmail.send_mail com toEmail ausente no resumo bloqueia', async () => {
  const res = core.verifyApprovalSummaryMatchesParams('gmail.send_mail', 'Enviar e-mail', { subject: 'X' });
  assert.equal(res.ok, false);
  assert.match(res.error, /toEmail/);
});

test('H1: gmail.send_mail com toEmail diferente no resumo bloqueia', async () => {
  const res = core.verifyApprovalSummaryMatchesParams('gmail.send_mail', 'Enviar e-mail para outro@ex.com', { toEmail: 'joao@ex.com', subject: 'X' });
  assert.equal(res.ok, false);
  assert.match(res.error, /toEmail/);
});

test('H1: ferramenta desconhecida default-deny (não aprovável pela PWA)', async () => {
  const res = core.verifyApprovalSummaryMatchesParams('credenciais.rotate', 'resumo qualquer', {});
  assert.equal(res.ok, false);
  assert.match(res.error, /default-deny|uso o desktop/);
});

test('H1: gcal.create_event exige startIso no resumo', async () => {
  const ok = core.verifyApprovalSummaryMatchesParams('gcal.create_event', 'Criar evento 2026-12-23T15:00:00-03:00 Revisao', { startIso: '2026-12-23T15:00:00-03:00', subject: 'Revisao' });
  assert.equal(ok.ok, true);

  const bad = core.verifyApprovalSummaryMatchesParams('gcal.create_event', 'Criar evento sem data', { subject: 'Revisao' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /startIso/);
});

// ==================== H2: replay de envelope ====================
// O envelope e2ee:v2 não carrega freshness/AAD própria: mesmo plano com mesma chave gera
// envelope diferente (IV aleatório) mas um envelope capturado, reenviado com nova
// idempotency key dentro do TTL, ainda é um envelope válido.
// Conclusão: a defesa contra replay é do servidor (TTL + execução_lease), não do envelope.

test('H2: mesmo plano + mesma chave => envelopes diferentes (IV aleatório)', async () => {
  const secret = 'minha-chave-e2ee-forte-123';
  const paramsJson = core.stableStringify({ instruction: 'abrir inbox' });
  const a = await core.encryptE2eeV2(paramsJson, secret);
  const b = await core.encryptE2eeV2(paramsJson, secret);
  assert.notEqual(a, b, 'IV aleatório deve gerar envelopes distintos');
  assert.match(a, /^e2ee:v2:/);
});

test('H2: envelope capturado é decifrável com a mesma chave (replay válido até TTL)', async () => {
  const secret = 'chave-replay-teste-12345';
  const paramsJson = core.stableStringify({ instruction: 'comando capturado' });
  const enc = await core.encryptE2eeV2(paramsJson, secret);
  const dec = await core.decryptE2eeV2(enc, secret);
  assert.equal(dec.ok, true);
  assert.equal(dec.text, paramsJson);
});

test('H2: envelope não inclui nonce/AAD de sessão próprio (só IV+tag) — replay depende do servidor', async () => {
  const secret = 'chave-replay-sem-aad-12345';
  const enc = await core.encryptE2eeV2(core.stableStringify({ a: 1 }), secret);
  // Extrair partes: e2ee:v2:<iv>:<ct+tag>
  const parts = enc.split(':');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'e2ee');
  assert.equal(parts[1], 'v2');
  // Não há campo de sessão/nonce de app; freshness vem do TTL do comando no servidor.
  assert.equal(parts[2].length, 16, 'IV de 12 bytes = 16 chars base64 sem padding');
});

// SHA-256 de params é determinístico: replay do mesmo params_enc com novo idempotency
// key ainda produz o mesmo params_hash -> defesa é TTL/lease, não hash.
test('H2: params_hash é determinístico sobre o mesmo conteúdo (replay com nova key passa hash)', async () => {
  const p = core.stableStringify({ instruction: 'x' });
  const h1 = await core.sha256Hex(p);
  const h2 = await core.sha256Hex(p);
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
});
