const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CommandEngine,
  computeParamsHash
} = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const {
  SENSITIVE_BROKER_TOOLS,
  DISABLED_BROKER_TOOLS,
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

test('Crítico 1: leitura/rascunho no broker continuam permitidos sem aprovação', async () => {
  assert.equal(SENSITIVE_BROKER_TOOLS.has('google:gmail.list_inbox'), false);
  assert.equal(SENSITIVE_BROKER_TOOLS.has('google:gmail.create_draft'), false);
  assert.equal(SENSITIVE_BROKER_TOOLS.has('microsoft:outlook.create_draft'), false);

  let called = 0;
  const res = await authorizeAndRunBrokerTool({
    userId: 'user-a',
    provider: 'google',
    toolName: 'gmail.create_draft',
    params: { toEmail: 'a@b.com', subject: 'Rascunho', body: 'Oi' },
    approvalId: '',
    consumeApproval: async () => ({ ok: false }),
    runProvider: async () => { called++; return { id: 'draft-1' }; }
  });
  assert.equal(res.ok, true);
  assert.equal(called, 1);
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

  // Reuso do lease já consumido deve ser bloqueado
  const replayFinish = await provider.finishCommand(sub.command.id, claimed.lease, {
    status: 'completed',
    result: { ok: true }
  });
  assert.equal(replayFinish.ok, false);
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

test('Crítico 2 (contrato SQL): migration revoga dinamicamente qualquer policy de escrita em commands, approvals e audit_log', () => {
  const sqlPath = path.join(__dirname, '..', 'supabase', 'migrations', '20261214_security_server_approvals.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  // Loop dinâmico sobre pg_policies garantindo que nenhuma policy permissiva sobreviva com qualquer nome
  assert.match(sql, /FROM pg_policies/i);
  assert.match(sql, /tablename IN \('commands', 'approvals', 'audit_log'\)/i);
  assert.match(sql, /cmd IN \('INSERT', 'UPDATE', 'DELETE', 'ALL'\)/i);

  // hub_claim_command bloqueia awaiting_approval e exige aprovação válida para tools sensíveis
  assert.match(sql, /status = 'approved'[\s\S]*EXISTS\s*\(\s*SELECT 1 FROM public\.approvals/i);
  assert.match(sql, /tool NOT IN\s*\(/i);

  // RPCs SECURITY DEFINER com search_path fixo e controle de execução
  for (const fn of ['hub_submit_command', 'hub_decide_approval', 'hub_claim_command', 'hub_finish_command', 'hub_consume_broker_approval']) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\b`, 'i'));
  }
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path = ''/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.hub_consume_broker_approval/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.hub_consume_broker_approval[\s\S]*TO service_role/i);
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
