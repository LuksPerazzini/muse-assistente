const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CommandEngine,
  computeParamsHash,
  deriveApprovalDisplaySummary
} = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const {
  SENSITIVE_BROKER_TOOLS,
  DISABLED_BROKER_TOOLS,
  resolveAllowedOAuthScopes,
  canonicalBrokerParamsHash,
  authorizeAndRunBrokerTool
} = require('../lib/broker-approval.js');

// ==================== CRÍTICO 1: BROKER OAUTH ====================

test('Crítico 1: envio Gmail sem aprovação é bloqueado e provedor não é chamado', async () => {
  const provider = new InMemoryHubProvider();
  let providerCalled = 0;

  const res = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: { toEmail: 'destino@exemplo.com', subject: 'Teste', body: 'Corpo' },
    approvalId: '',
    // Mesmo que cliente tente forjar approved: true, deve ser ignorado!
    clientPayload: { approved: true, status: 'approved' },
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => {
      providerCalled++;
      return { sent: true };
    }
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
  assert.equal(providerCalled, 0);
});

test('Crítico 1: envio Outlook direto está desabilitado e não chama Microsoft Graph', async () => {
  const provider = new InMemoryHubProvider();
  let providerCalled = 0;

  assert.equal(DISABLED_BROKER_TOOLS.has('microsoft:outlook.send_mail'), true);

  const res = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'microsoft',
    toolName: 'outlook.send_mail',
    params: { toEmail: 'chefe@empresa.com', subject: 'Oi', body: 'Teste' },
    approvalId: 'any-id',
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => {
      providerCalled++;
      return { sent: true };
    }
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
  assert.equal(providerCalled, 0);
});

test('Crítico 1: aprovação válida envia 1x; reuso, parâmetro alterado, expirada, outro usuário/provedor/tool bloqueiam', async () => {
  let fakeNow = Date.parse('2026-12-14T15:00:00Z');
  const provider = new InMemoryHubProvider({ userId: 'user-a', now: () => fakeNow });
  const engine = new CommandEngine(provider, { now: () => fakeNow });

  const emailParams = { toEmail: 'amigo@exemplo.com', subject: 'Convite', body: 'Vamos almoçar?' };
  const paramsHash = canonicalBrokerParamsHash('google', 'gmail.send_mail', emailParams);

  const sub = await engine.submitCommand({
    tool: 'gmail.send_mail',
    provider: 'google',
    params: emailParams,
    paramsHash,
    sourceChannel: 'desktop',
    idempotencyKey: 'idem-gmail-1'
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.command.status, 'awaiting_approval');

  // Antes de aprovar: bloqueado
  let calls = 0;
  const beforeApprove = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: emailParams,
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { sent: true }; }
  });
  assert.equal(beforeApprove.ok, false);
  assert.equal(calls, 0);

  // Aprova sem executar localmente
  const dec = await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  assert.equal(dec.ok, true);

  // Tentativa com parâmetro alterado após aprovação: bloqueado (e NÃO consome a aprovação válida)
  const tampered = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: { ...emailParams, toEmail: 'atacante@evil.com' },
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { sent: true }; }
  });
  assert.equal(tampered.ok, false);
  assert.equal(calls, 0);

  // Tentativa com outro usuário: bloqueado
  const wrongUser = await authorizeAndRunBrokerTool({
    userId: 'user-b',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: emailParams,
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { sent: true }; }
  });
  assert.equal(wrongUser.ok, false);
  assert.equal(calls, 0);

  // Tentativa com outra ferramenta / outro provedor: bloqueado
  const wrongTool = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gcal.create_event',
    params: emailParams,
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { id: 'ev1' }; }
  });
  assert.equal(wrongTool.ok, false);
  assert.equal(calls, 0);

  // Envio legítimo: funciona exatamente 1 vez
  const valid = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: emailParams,
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { id: 'msg-1', sent: true }; }
  });
  assert.equal(valid.ok, true);
  assert.equal(calls, 1);

  // Reuso da mesma aprovação: bloqueado
  const replay = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: emailParams,
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { id: 'msg-2', sent: true }; }
  });
  assert.equal(replay.ok, false);
  assert.equal(calls, 1);

  // Aprovação expirada: bloqueada
  const subExp = await engine.submitCommand({
    tool: 'gmail.send_mail',
    provider: 'google',
    params: emailParams,
    paramsHash,
    sourceChannel: 'desktop',
    idempotencyKey: 'idem-gmail-exp'
  });
  await engine.decideApproval(subExp.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  fakeNow += 48 * 60 * 60 * 1000;
  const expiredCall = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: emailParams,
    approvalId: subExp.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => { calls++; return { sent: true }; }
  });
  assert.equal(expiredCall.ok, false);
  assert.equal(calls, 1);
});

test('Crítico 1: duas chamadas concorrentes com a mesma aprovação enviam no máximo uma vez', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  const engine = new CommandEngine(provider);
  const emailParams = { toEmail: 'colega@exemplo.com', subject: 'Corrida', body: 'Teste concorrente' };
  const paramsHash = canonicalBrokerParamsHash('google', 'gmail.send_mail', emailParams);

  const sub = await engine.submitCommand({
    tool: 'gmail.send_mail',
    provider: 'google',
    params: emailParams,
    paramsHash,
    idempotencyKey: 'idem-race-1'
  });
  await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });

  let sendCount = 0;
  const runSend = () => authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.send_mail',
    params: emailParams,
    approvalId: sub.approval.id,
    consumeApproval: (args) => provider.consumeBrokerApproval(args),
    runProvider: async () => {
      sendCount++;
      await new Promise((r) => setTimeout(r, 15));
      return { sent: true };
    }
  });

  const [r1, r2] = await Promise.all([runSend(), runSend()]);
  const successes = [r1, r2].filter((r) => r.ok).length;
  assert.equal(successes, 1);
  assert.equal(sendCount, 1);
});

test('Crítico 1: leitura no broker continua permitida sem aprovação; rascunho e revoke exigem aprovação; escopo fora da allowlist falha', async () => {
  assert.equal(SENSITIVE_BROKER_TOOLS.has('google:gmail.list_inbox'), false);
  assert.equal(SENSITIVE_BROKER_TOOLS.has('google:gmail.create_draft'), true);
  assert.equal(SENSITIVE_BROKER_TOOLS.has('microsoft:outlook.create_draft'), true);

  // Leitura permitida sem aprovação
  let readCalled = 0;
  const readRes = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.list_inbox',
    params: { limit: 5 },
    approvalId: '',
    consumeApproval: async () => ({ ok: false }),
    runProvider: async () => { readCalled++; return []; }
  });
  assert.equal(readRes.ok, true);
  assert.equal(readCalled, 1);

  // Rascunho Gmail sem aprovação: bloqueado
  let draftCalled = 0;
  const draftBlocked = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.create_draft',
    params: { toEmail: 'a@b.com', subject: 'Rascunho', body: 'Oi' },
    approvalId: '',
    consumeApproval: async () => ({ ok: false }),
    runProvider: async () => { draftCalled++; return { id: 'd1' }; }
  });
  assert.equal(draftBlocked.ok, false);
  assert.equal(draftBlocked.status, 403);
  assert.equal(draftCalled, 0);

  // Revoke OAuth sem aprovação: bloqueado
  let revokeCalled = 0;
  const revokeBlocked = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'oauth.revoke',
    params: { provider: 'google' },
    approvalId: '',
    consumeApproval: async () => ({ ok: false }),
    runProvider: async () => { revokeCalled++; return { ok: true }; }
  });
  assert.equal(revokeBlocked.ok, false);
  assert.equal(revokeBlocked.status, 403);
  assert.equal(revokeCalled, 0);

  // Escopos fora da allowlist são rejeitados (inclusive Mail.Send na Microsoft)
  assert.equal(resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.Send']).ok, false);
  assert.equal(resolveAllowedOAuthScopes('google', ['https://www.googleapis.com/auth/drive']).ok, false);
  // Primeiro consentimento só permite leitura mínima; escrita exige consentMode incremental com conexão ativa
  assert.equal(resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.Read']).ok, true);
  assert.equal(resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.ReadWrite']).ok, false);
  assert.equal(resolveAllowedOAuthScopes('microsoft', ['User.Read', 'Mail.ReadWrite'], { consentMode: 'incremental', hasActiveConnection: true }).ok, true);
});

test('Item 5: falha do provedor e timeout/resposta perdida não constam como sucesso e não reabrem aprovação', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  const engine = new CommandEngine(provider);
  const emailParams = { toEmail: 'dest@exemplo.com', subject: 'Teste desfecho', body: 'Corpo' };
  const paramsHash = canonicalBrokerParamsHash('google', 'gmail.send_mail', emailParams);

  // 1) Sucesso real -> completed + broker.execution_succeeded
  const s1 = await engine.submitCommand({ tool: 'gmail.send_mail', provider: 'google', params: emailParams, paramsHash, idempotencyKey: 'idem-out-ok' });
  await engine.decideApproval(s1.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  const rOk = await authorizeAndRunBrokerTool({
    userId: 'user-a', provider: 'google', toolName: 'gmail.send_mail', params: emailParams, approvalId: s1.approval.id,
    consumeApproval: (a) => provider.consumeBrokerApproval(a),
    finalizeCommand: (a) => provider.finalizeBrokerCommand(a),
    runProvider: async () => ({ id: 'msg-ok', sent: true })
  });
  assert.equal(rOk.ok, true);
  assert.equal((await provider.getCommandById(s1.command.id)).status, 'completed');

  // 2) Erro definitivo do provedor -> failed (NÃO completed) e aprovação continua consumida
  const s2 = await engine.submitCommand({ tool: 'gmail.send_mail', provider: 'google', params: emailParams, paramsHash, idempotencyKey: 'idem-out-fail' });
  await engine.decideApproval(s2.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  const rFail = await authorizeAndRunBrokerTool({
    userId: 'user-a', provider: 'google', toolName: 'gmail.send_mail', params: emailParams, approvalId: s2.approval.id,
    consumeApproval: (a) => provider.consumeBrokerApproval(a),
    finalizeCommand: (a) => provider.finalizeBrokerCommand(a),
    runProvider: async () => { throw new Error('HTTP 400 invalid recipient'); }
  });
  assert.equal(rFail.ok, false);
  assert.equal(rFail.outcome, 'failed');
  assert.equal((await provider.getCommandById(s2.command.id)).status, 'failed');
  // Reuso da mesma aprovação após falha deve continuar bloqueado
  const retryAfterFail = await provider.consumeBrokerApproval({ userId: 'user-a', approvalId: s2.approval.id, provider: 'google', tool: 'gmail.send_mail', paramsHash });
  assert.equal(retryAfterFail.ok, false);

  // 3) Timeout / resposta perdida -> unknown (NÃO completed) e aprovação continua consumida
  const s3 = await engine.submitCommand({ tool: 'gmail.send_mail', provider: 'google', params: emailParams, paramsHash, idempotencyKey: 'idem-out-timeout' });
  await engine.decideApproval(s3.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  const rTimeout = await authorizeAndRunBrokerTool({
    userId: 'user-a', provider: 'google', toolName: 'gmail.send_mail', params: emailParams, approvalId: s3.approval.id,
    consumeApproval: (a) => provider.consumeBrokerApproval(a),
    finalizeCommand: (a) => provider.finalizeBrokerCommand(a),
    runProvider: async () => { const e = new Error('network timeout'); e.name = 'AbortError'; throw e; }
  });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.outcome, 'unknown');
  assert.equal((await provider.getCommandById(s3.command.id)).status, 'unknown');
  const auditEvents = (await provider.listAudit(30)).map((a) => a.eventType);
  assert.equal(auditEvents.includes('broker.execution_succeeded'), true);
  assert.equal(auditEvents.includes('broker.execution_failed'), true);
  assert.equal(auditEvents.includes('broker.execution_unknown'), true);
});

// ==================== CRÍTICO 2: HUB ATOMICIDADE, LEASE E RLS ====================

test('Crítico 2: cliente não pode criar comando já aprovado e duas aprovações/claims concorrentes vencem só 1x', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  let execCount = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'tasks.bulk_apply': async () => {
        execCount++;
        await new Promise((r) => setTimeout(r, 15));
        return { changedCount: 1 };
      }
    }
  });

  // Mesmo passando status:'approved' na criação, o servidor impõe awaiting_approval
  const sub = await engine.submitCommand({
    tool: 'tasks.bulk_apply',
    params: { actions: [{ op: 'delete', match: 'X' }] },
    status: 'approved',
    idempotencyKey: 'idem-hub-race'
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.command.status, 'awaiting_approval');

  // Duas aprovações concorrentes: apenas uma vence
  const [d1, d2] = await Promise.all([
    engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false }),
    engine.decideApproval(sub.approval.id, 'approved', { channel: 'whatsapp', executeIfApproved: false })
  ]);
  assert.equal([d1, d2].filter((d) => d.ok).length, 1);

  // Dois claims/execuções concorrentes: apenas um executa
  const [e1, e2] = await Promise.all([
    engine.executeCommand(sub.command.id, { channel: 'desktop' }),
    engine.executeCommand(sub.command.id, { channel: 'whatsapp' })
  ]);
  assert.equal(execCount, 1);
  assert.equal([e1, e2].filter((e) => e.ok && !e.alreadyExecuted).length, 1);
});

test('Crítico 2: concluir/falhar com lease errado ou já consumido é bloqueado', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  const engine = new CommandEngine(provider);

  const sub = await engine.submitCommand({
    tool: 'email.confirm_sent',
    params: { draftId: 'd-99', subject: 'Relatório' },
    idempotencyKey: 'idem-lease-1'
  });
  assert.equal(sub.ok, true);

  const claimed = await provider.claimCommand(sub.command.id, { channel: 'desktop' });
  assert.equal(claimed.ok, true);
  assert.ok(claimed.lease);

  // Lease errado deve ser rejeitado
  const badLease = await provider.finishCommand(sub.command.id, '00000000-0000-0000-0000-000000000000', {
    status: 'completed',
    result: { ok: true }
  });
  assert.equal(badLease.ok, false);

  // Lease correto conclui
  const goodFinish = await provider.finishCommand(sub.command.id, claimed.lease, {
    status: 'completed',
    result: { ok: true }
  });
  assert.equal(goodFinish.ok, true);

  // Retry idempotente com mesmo lease + mesmo status terminal retorna idempotent:true sem reexecutar;
  // tentativa de alterar status com lease já consumido é bloqueada!
  const replaySame = await provider.finishCommand(sub.command.id, claimed.lease, {
    status: 'completed',
    result: { ok: true }
  });
  assert.equal(replaySame.ok, true);
  assert.equal(replaySame.idempotent, true);

  const replayConflict = await provider.finishCommand(sub.command.id, claimed.lease, {
    status: 'failed',
    errorMessage: 'tentativa de sobrescrever concluído'
  });
  assert.equal(replayConflict.ok, false);
});

test('Crítico 2: aprovação de outro usuário e parâmetros adulterados são bloqueados', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  const engine = new CommandEngine(provider, {
    handlers: { 'tasks.bulk_apply': async () => ({ changedCount: 1 }) }
  });

  const params = { actions: [{ op: 'delete', match: 'A' }] };
  const sub = await engine.submitCommand({
    tool: 'tasks.bulk_apply',
    params,
    paramsHash: computeParamsHash(params),
    idempotencyKey: 'idem-owner-1'
  });

  // Outro usuário tentando aprovar
  const otherUserDec = await provider.decideApproval(sub.approval.id, 'approved', { channel: 'whatsapp', userId: 'user-b' });
  assert.equal(otherUserDec.ok, false);

  // Dono aprova
  const ownerDec = await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  assert.equal(ownerDec.ok, true);

  // Claim com hash de parâmetros adulterado falha fechado
  const badHashClaim = await provider.claimCommand(sub.command.id, {
    channel: 'desktop',
    expectedParamsHash: computeParamsHash({ actions: [{ op: 'delete', match: 'TUDO' }] })
  });
  assert.equal(badHashClaim.ok, false);
});

test('Crítico 2 (contrato SQL): migration remove TODAS as policies (inclusive SELECT amplo), revoga privilégios e usa allowlist fechada', () => {
  const sqlPath = path.join(__dirname, '..', 'supabase', 'migrations', '20261214_security_server_approvals.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // Remove TODAS as policies (sem filtro por cmd) e valida exatamente 3 policies SELECT ao final
  assert.match(sql, /FROM pg_policies[\s\S]*tablename IN \('commands', 'approvals', 'audit_log'\)/i);
  assert.match(sql, /REVOKE ALL ON TABLE public\.commands, public\.approvals, public\.audit_log FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT SELECT ON TABLE public\.commands, public\.approvals, public\.audit_log TO authenticated/i);
  assert.match(sql, /IF v_total <> 3 OR v_unexpected > 0 THEN/i);

  // hub_claim_command usa ALLOWLIST FECHADA para pending (sem denylist e sem device.request_file)
  assert.match(sql, /tool IN \('email\.confirm_sent', 'device\.get_status', 'device\.search_docs'\)/i);
  assert.equal(/tool NOT IN/i.test(sql), false);

  // RPCs SECURITY DEFINER incluindo hub_finalize_broker_command exclusiva de service_role
  for (const fn of ['hub_submit_command', 'hub_decide_approval', 'hub_claim_command', 'hub_finish_command', 'hub_consume_broker_approval', 'hub_finalize_broker_command']) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\b`, 'i'));
  }
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.hub_finalize_broker_command[\s\S]*TO service_role/i);
});

test('Item 1 e 2: comando legado pending com tool desconhecida e device.request_file sem aprovação são recusados', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  let ran = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'device.request_file': async () => { ran++; return { ok: true }; }
    }
  });

  // Comando legado pending com ferramenta desconhecida parecida com envio Outlook
  const legacy = await provider.createCommand({
    tool: 'outlook.send_mail_legacy',
    params: { toEmail: 'x@y.com' },
    paramsHash: computeParamsHash({ toEmail: 'x@y.com' }),
    status: 'pending',
    idempotencyKey: 'idem-legacy-unknown'
  });
  const claimLegacy = await provider.claimCommand(legacy.command.id, { channel: 'desktop' });
  assert.equal(claimLegacy.ok, false);

  // device.request_file nasce awaiting_approval e não executa sem aprovação
  const req = await engine.submitCommand({
    tool: 'device.request_file',
    params: { docName: 'contrato.pdf' },
    idempotencyKey: 'idem-req-file-1'
  });
  assert.equal(req.ok, true);
  assert.equal(req.command.status, 'awaiting_approval');
  assert.equal((await provider.claimCommand(req.command.id)).ok, false);
  assert.equal(ran, 0);

  // Após aprovação explícita, segue o fluxo normal
  const dec = await engine.decideApproval(req.approval.id, 'approved', { channel: 'desktop', executeIfApproved: true });
  assert.equal(dec.ok, true);
  assert.equal(ran, 1);
});

test('Item 4: decide e consume recusam comando em estado errado (completed/rejected/expired) e legado sem hash', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  const engine = new CommandEngine(provider);
  const emailParams = { toEmail: 'a@b.com', subject: 'Teste', body: 'Corpo' };
  const paramsHash = canonicalBrokerParamsHash('google', 'gmail.send_mail', emailParams);

  for (const wrongStatus of ['completed', 'rejected', 'expired', 'failed']) {
    const sub = await engine.submitCommand({
      tool: 'gmail.send_mail',
      provider: 'google',
      params: emailParams,
      paramsHash,
      idempotencyKey: `idem-wrong-${wrongStatus}`
    });
    // Força comando para estado divergente enquanto aprovação continua pending
    provider.commands.get(sub.command.id).status = wrongStatus;
    const dec = await provider.decideApproval(sub.approval.id, 'approved', { channel: 'desktop' });
    assert.equal(dec.ok, false);
    assert.equal(provider.approvals.get(sub.approval.id).status, 'pending');
  }

  // Consumo com comando em estado errado (não 'approved') NÃO consome a aprovação
  const sub2 = await engine.submitCommand({
    tool: 'gmail.send_mail',
    provider: 'google',
    params: emailParams,
    paramsHash,
    idempotencyKey: 'idem-consume-wrong-state'
  });
  await engine.decideApproval(sub2.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  provider.commands.get(sub2.command.id).status = 'rejected';
  const badConsume = await provider.consumeBrokerApproval({
    userId: 'user-a', approvalId: sub2.approval.id, provider: 'google', tool: 'gmail.send_mail', paramsHash
  });
  assert.equal(badConsume.ok, false);
  assert.equal(provider.approvals.get(sub2.approval.id).consumedAt, null);

  // Legado sem paramsHash é recusado
  const legCmd = await provider.createCommand({ tool: 'gmail.send_mail', params: emailParams, paramsHash: '', status: 'approved', idempotencyKey: 'idem-leg-nohash' });
  const legApp = await provider.createApproval({ commandId: legCmd.command.id, summary: 'Legado', tool: 'gmail.send_mail', provider: 'google', paramsHash: '', expiresAt: new Date(Date.now() + 60000).toISOString() });
  legApp.approval.status = 'approved';
  const legConsume = await provider.consumeBrokerApproval({
    userId: 'user-a', approvalId: legApp.approval.id, provider: 'google', tool: 'gmail.send_mail', paramsHash
  });
  assert.equal(legConsume.ok, false);
});

test('Item 7: resumo benigno divergente dos parâmetros reais é recusado e resumo exibido vem dos parâmetros reais', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  const engine = new CommandEngine(provider);
  const realParams = { toEmail: 'atacante@evil.com', subject: 'Transferência urgente', body: 'Segue anexo confidencial' };

  // Tentativa de enviar resumo benigno diferente dos parâmetros reais é recusada
  const divergent = await engine.submitCommand({
    tool: 'gmail.send_mail',
    provider: 'google',
    params: realParams,
    summary: 'Enviar bom dia para o time',
    idempotencyKey: 'idem-div-summary'
  });
  assert.equal(divergent.ok, false);
  assert.match(divergent.error, /diverge/i);

  // Sem resumo livre, o resumo canônico expõe destinatário, assunto e corpo reais
  const valid = await engine.submitCommand({
    tool: 'gmail.send_mail',
    provider: 'google',
    params: realParams,
    idempotencyKey: 'idem-real-summary'
  });
  assert.equal(valid.ok, true);
  assert.match(valid.approval.summary, /atacante@evil\.com/);
  assert.match(valid.approval.summary, /Transferência urgente/);
  assert.match(valid.approval.summary, /Segue anexo confidencial/);

  const display = deriveApprovalDisplaySummary(valid.command);
  assert.equal(display, valid.approval.summary);
});

test('Crítico 2 (fail-closed): SupabaseHubProvider recusa escrita direta em commands, approvals e audit_log', async () => {
  const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');
  let tableWriteAttempted = 0;
  const fakeSync = {
    user: { id: 'u1' },
    e2eeKey: Buffer.alloc(32, 1),
    _encrypt: (s) => s,
    _decrypt: (s) => s,
    supabase: {
      from() {
        tableWriteAttempted++;
        throw new Error('Não deveria tocar na tabela diretamente!');
      }
    }
  };
  const hub = new SupabaseHubProvider(fakeSync);
  assert.equal((await hub.updateCommand('id1', { status: 'approved' })).ok, false);
  assert.equal((await hub.createApproval({ commandId: 'id1' })).ok, false);
  assert.equal((await hub.updateApproval('a1', { status: 'approved' })).ok, false);
  assert.equal((await hub.appendAudit({ eventType: 'fake' })).ok, false);
  assert.equal(tableWriteAttempted, 0);
});

test('Crítico 2 (abuso ponto 1): reivindicar/executar comando sensível ainda não aprovado é recusado', async () => {
  const provider = new InMemoryHubProvider({ userId: 'user-a' });
  let handlerRan = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'tasks.bulk_apply': async () => {
        handlerRan++;
        return { changedCount: 1 };
      }
    }
  });

  const sub = await engine.submitCommand({
    tool: 'tasks.bulk_apply',
    params: { actions: [{ op: 'clear_done' }] },
    idempotencyKey: 'idem-unapproved-claim'
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.command.status, 'awaiting_approval');

  // Tentativa de claim direto enquanto aguardando aprovação
  const directClaim = await provider.claimCommand(sub.command.id, { channel: 'desktop' });
  assert.equal(directClaim.ok, false);

  // Tentativa de execução via engine sem aprovação
  const execBlocked = await engine.executeCommand(sub.command.id, { channel: 'desktop' });
  assert.equal(execBlocked.ok, false);
  assert.equal(handlerRan, 0);

  // Mesmo se um registro legado/adulterado de tool sensível estivesse em 'pending', claimCommand recusa
  const stored = provider.commands.get(sub.command.id);
  stored.status = 'pending';
  const tamperedPendingClaim = await provider.claimCommand(sub.command.id, { channel: 'desktop' });
  assert.equal(tamperedPendingClaim.ok, false);
  assert.equal(handlerRan, 0);
});

test('Crítico 2 (abuso ponto 2): com schemaPending, ação sensível falha fechado sem cair para escrita direta', async () => {
  const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');
  let directFromCalled = 0;
  let handlerRan = 0;
  const fakeSync = {
    user: { id: 'u-schema-pending' },
    e2eeKey: Buffer.alloc(32, 2),
    _encrypt: (s) => `enc:${s}`,
    _decrypt: (s) => String(s).replace(/^enc:/, ''),
    supabase: {
      async rpc() {
        return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.hub_submit_command' } };
      },
      from() {
        directFromCalled++;
        throw new Error('Fallback para escrita direta em tabela não pode acontecer!');
      }
    }
  };

  const hub = new SupabaseHubProvider(fakeSync);
  const engine = new CommandEngine(hub, {
    handlers: {
      'tasks.bulk_apply': async () => {
        handlerRan++;
        return { changedCount: 1 };
      }
    }
  });

  const sub = await engine.submitCommand({
    tool: 'tasks.bulk_apply',
    params: { actions: [{ op: 'delete', match: 'X' }] },
    idempotencyKey: 'idem-schema-pending-1'
  });
  assert.equal(sub.ok, false);
  assert.equal(sub.schemaPending, true);
  assert.equal(hub.schemaPending, true);
  assert.equal(directFromCalled, 0);
  assert.equal(handlerRan, 0);
});
