'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  COMMAND_STATUSES,
  TERMINAL_STATUSES,
  canTransition,
  computeParamsHash,
  CommandEngine
} = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');
const { LocalDeviceAgent } = require('../lib/local-agent.js');

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('Tarefa 1.1: contrato explícito de estados e transições válidas/inválidas', () => {
  for (const st of ['pending', 'awaiting_approval', 'approved', 'running', 'completed', 'failed', 'rejected', 'expired', 'unknown']) {
    assert.equal(COMMAND_STATUSES.has(st), true, `Estado obrigatório ausente: ${st}`);
  }
  assert.equal(TERMINAL_STATUSES.has('completed'), true);
  assert.equal(TERMINAL_STATUSES.has('unknown'), true);
  assert.equal(TERMINAL_STATUSES.has('expired'), true);
  assert.equal(TERMINAL_STATUSES.has('rejected'), true);

  assert.equal(canTransition('pending', 'running'), true);
  assert.equal(canTransition('awaiting_approval', 'running'), false);
  assert.equal(canTransition('running', 'unknown'), true);
  assert.equal(canTransition('unknown', 'completed'), false);
  assert.equal(canTransition('completed', 'running'), false);
});

test('Tarefa 1.2 & 1.4: crash pós-claim em tool idempotente faz reclaim seguro; finish tardio com lease antigo é recusado', async () => {
  let fakeNow = Date.parse('2026-12-21T16:00:00Z');
  const provider = new InMemoryHubProvider({ now: () => fakeNow });
  const engine = new CommandEngine(provider, { now: () => fakeNow });
  let instructionRuns = 0;

  const agent = new LocalDeviceAgent({
    deviceKey: 'pc-t1-reclaim',
    deviceName: 'PC Reclaim',
    provider,
    engine,
    now: () => fakeNow,
    onRemoteInstruction: async (item) => {
      instructionRuns += 1;
      return { ok: true, handled: item.instruction };
    }
  });
  await agent.register();

  const sub = await engine.submitCommand({
    tool: 'pwa.instruction',
    params: { instruction: 'Gerar resumo após restart', inputMode: 'text' },
    sourceChannel: 'pwa',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 't1-reclaim-1'
  });
  assert.equal(sub.ok, true);

  // Processo 1 faz claim (grava claimed_by_device_id + lease) e crasheia sem finalizar
  const firstClaim = await provider.claimCommand(sub.command.id, { channel: 'desktop', deviceId: agent.deviceId });
  assert.equal(firstClaim.ok, true);
  assert.equal(firstClaim.command.status, 'running');
  assert.equal(firstClaim.command.claimedByDeviceId, agent.deviceId);
  assert.ok(firstClaim.lease);

  // Antes do lease expirar (2 min depois), polling NÃO reexecuta nem duplica
  fakeNow += 2 * 60 * 1000;
  const earlyPoll = await agent.pollAndExecute();
  assert.equal(earlyPoll.processed, 0);
  assert.equal(instructionRuns, 0);

  // Após lease expirar (total 6 min), polling reconcilia running -> reclaim seguro -> executa 1x -> completed
  fakeNow += 4 * 60 * 1000;
  const recoveryPoll = await agent.pollAndExecute();
  assert.equal(recoveryPoll.processed, 1);
  assert.equal(recoveryPoll.results[0].ok, true);
  assert.equal(instructionRuns, 1);

  const finalCmd = await provider.getCommandById(sub.command.id);
  assert.equal(finalCmd.status, 'completed');

  // Finish tardio do processo 1 (lease antigo) é recusado e NÃO altera estado
  const staleFinish = await provider.finishCommand(sub.command.id, firstClaim.lease, {
    status: 'failed',
    errorMessage: 'late crash flush',
    channel: 'desktop',
    deviceId: agent.deviceId
  });
  assert.equal(staleFinish.ok, false);
  assert.equal((await provider.getCommandById(sub.command.id)).status, 'completed');

  const audit = await provider.listAudit(10);
  assert.equal(audit.some((a) => a.eventType === 'command.reclaimed'), true);
});

test('Tarefa 1.4 & 1.5: crash pós-claim em tool sensível aprovada e em email.confirm_sent (inclusive órfão) vira unknown e NUNCA reexecuta', async () => {
  let fakeNow = Date.parse('2026-12-21T16:10:00Z');
  const provider = new InMemoryHubProvider({ now: () => fakeNow });
  const engine = new CommandEngine(provider, { now: () => fakeNow });
  let outlookRuns = 0;
  let confirmRuns = 0;
  engine.registerHandler('email.confirm_sent', async () => { confirmRuns += 1; return { ok: true }; });

  const agent = new LocalDeviceAgent({
    deviceKey: 'pc-t1-sens',
    deviceName: 'PC Sensível',
    provider,
    engine,
    now: () => fakeNow,
    openOutlookDraft: async () => { outlookRuns += 1; return { ok: true }; }
  });
  await agent.register();

  // 1) Tool sensível aprovada (device.open_outlook_draft)
  const sens = await engine.submitCommand({
    tool: 'device.open_outlook_draft',
    params: { draftId: 'draft-t1' },
    sourceChannel: 'desktop',
    targetDeviceId: agent.deviceId,
    idempotencyKey: 't1-sens-crash'
  });
  await engine.decideApproval(sens.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  const sensClaim = await provider.claimCommand(sens.command.id, { channel: 'desktop', deviceId: agent.deviceId });
  assert.equal(sensClaim.ok, true);

  // 2) Tool não-reclaimável (email.confirm_sent) órfã (sem targetDeviceId e sem claimedByDeviceId)
  const conf = await engine.submitCommand({
    tool: 'email.confirm_sent',
    params: { draftId: 'draft-orphan', subject: 'Assunto' },
    sourceChannel: 'desktop',
    targetDeviceId: null,
    idempotencyKey: 't1-confirm-orphan'
  });
  const confClaim = await provider.claimCommand(conf.command.id, { channel: 'desktop', deviceId: null });
  assert.equal(confClaim.ok, true);

  // Lease expira -> polling reconcilia ambos para 'unknown' sem reexecutar
  fakeNow += 6 * 60 * 1000;
  const poll = await agent.pollAndExecute();
  assert.equal(poll.processed, 2);
  assert.equal(outlookRuns, 0, 'Tool sensível nunca pode reexecutar após crash');
  assert.equal(confirmRuns, 0, 'email.confirm_sent nunca pode reexecutar após crash');
  assert.equal((await provider.getCommandById(sens.command.id)).status, 'unknown');
  assert.equal((await provider.getCommandById(conf.command.id)).status, 'unknown');

  // Aprovação continua consumida e finish tardio como 'completed' é bloqueado
  const appAfter = await provider.getApprovalById(sens.approval.id);
  assert.ok(appAfter.consumedAt, 'Aprovação consumida não pode ser reaberta');
  const lateSensFinish = await provider.finishCommand(sens.command.id, sensClaim.lease, {
    status: 'completed',
    result: { ok: true },
    channel: 'desktop',
    deviceId: agent.deviceId
  });
  assert.equal(lateSensFinish.ok, false);
  assert.equal((await provider.getCommandById(sens.command.id)).status, 'unknown');

  const notifs = await provider.listNotifications(10);
  assert.equal(notifs.some((n) => n.kind === 'command_unknown'), true);
});

test('Tarefa 1.3: handler longo renova lease com sucesso; falha de renew aborta signal e marca unknown', async () => {
  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);
  engine.leaseRenewIntervalMs = 20;
  const dev = await provider.registerDevice({ deviceKey: 'pc-t1-renew', name: 'PC Renew' });

  // Caso A: renew sucede durante handler longo -> conclui completed
  let renewOkCount = 0;
  const origRenew = provider.renewCommandLease.bind(provider);
  provider.renewCommandLease = async (id, lease, opts) => {
    renewOkCount += 1;
    return origRenew(id, lease, opts);
  };
  engine.registerHandler('device.get_status', async (_params, _cmd, ctx) => {
    await waitMs(70);
    return { ok: true, aborted: Boolean(ctx && ctx.signal && ctx.signal.aborted) };
  });

  const subOk = await engine.submitCommand({
    tool: 'device.get_status',
    params: {},
    sourceChannel: 'desktop',
    targetDeviceId: dev.device.id,
    idempotencyKey: 't1-renew-ok'
  });
  const resOk = await engine.executeCommand(subOk.command.id, { channel: 'desktop', deviceId: dev.device.id });
  assert.equal(resOk.ok, true);
  assert.ok(renewOkCount >= 2, `Esperado >=2 renovações de lease, obteve ${renewOkCount}`);
  assert.equal(resOk.result.aborted, false);
  assert.equal((await provider.getCommandById(subOk.command.id)).status, 'completed');

  // Caso B: renew falha (exceção/rede) -> signal aborta e comando vira unknown (NUNCA completed)
  let sawAbort = false;
  provider.renewCommandLease = async () => { throw new Error('network down'); };
  engine.registerHandler('device.get_status', async (_params, _cmd, ctx) => {
    await waitMs(65);
    sawAbort = Boolean(ctx && ctx.signal && ctx.signal.aborted);
    return { ok: true };
  });

  const subFail = await engine.submitCommand({
    tool: 'device.get_status',
    params: {},
    sourceChannel: 'desktop',
    targetDeviceId: dev.device.id,
    idempotencyKey: 't1-renew-fail'
  });
  const resFail = await engine.executeCommand(subFail.command.id, { channel: 'desktop', deviceId: dev.device.id });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.unknown, true);
  assert.equal(resFail.leaseLost, true);
  assert.equal(sawAbort, true, 'AbortSignal deve sinalizar perda de lease para o handler');
  assert.equal((await provider.getCommandById(subFail.command.id)).status, 'unknown');
});

test('Tarefa 1.6 & 1.7: finish idempotente só com mesmo device+lease+status; finish tardio/divergente recusado; integração SupabaseHubProvider', async () => {
  let fakeNow = Date.parse('2026-12-21T16:20:00Z');
  const provider = new InMemoryHubProvider({ now: () => fakeNow });
  const engine = new CommandEngine(provider, { now: () => fakeNow });
  const d1 = await provider.registerDevice({ deviceKey: 'pc-f1', name: 'PC 1' });
  const d2 = await provider.registerDevice({ deviceKey: 'pc-f2', name: 'PC 2' });

  const sub = await engine.submitCommand({
    tool: 'device.get_status',
    params: {},
    sourceChannel: 'desktop',
    targetDeviceId: d1.device.id,
    idempotencyKey: 't1-fin-1'
  });
  const cl = await provider.claimCommand(sub.command.id, { channel: 'desktop', deviceId: d1.device.id });
  const f1 = await provider.finishCommand(sub.command.id, cl.lease, { status: 'completed', result: { v: 1 }, channel: 'desktop', deviceId: d1.device.id });
  assert.equal(f1.ok, true);
  assert.equal(f1.idempotent, false);

  // Retry idempotente válido: mesmo device + mesmo lease + mesmo status
  const fRetry = await provider.finishCommand(sub.command.id, cl.lease, { status: 'completed', result: { v: 1 }, channel: 'desktop', deviceId: d1.device.id });
  assert.equal(fRetry.ok, true);
  assert.equal(fRetry.idempotent, true);

  // Rejeições: lease forjado, outro device, ou status diferente
  assert.equal((await provider.finishCommand(sub.command.id, '00000000-0000-4000-8000-000000000000', { status: 'completed', channel: 'desktop', deviceId: d1.device.id })).ok, false);
  assert.equal((await provider.finishCommand(sub.command.id, cl.lease, { status: 'completed', channel: 'desktop', deviceId: d2.device.id })).ok, false);
  assert.equal((await provider.finishCommand(sub.command.id, cl.lease, { status: 'failed', channel: 'desktop', deviceId: d1.device.id })).ok, false);

  // Integração SupabaseHubProvider: pollAndExecute reconcilia running expirado + chama hub_renew_command_lease
  const rpcCalls = [];
  const devId = '55555555-5555-4555-8555-555555555555';
  const cmdId = '66666666-6666-4666-8666-666666666666';
  const newLease = '77777777-7777-4777-8777-777777777777';
  const paramsObj = { instruction: 'Reconciliar via Supabase', inputMode: 'text' };
  const expiredRunningRow = {
    id: cmdId,
    tool: 'pwa.instruction',
    params_enc: JSON.stringify(paramsObj),
    params_hash: computeParamsHash(paramsObj),
    summary_enc: 'Instrução',
    source_channel: 'pwa',
    target_device_id: devId,
    claimed_by_device_id: devId,
    status: 'running',
    lease_expires_at: new Date(fakeNow - 60_000).toISOString(),
    idempotency_key: 't1-supa-reclaim'
  };
  const fakeSync = {
    user: { id: 'u-t1' },
    e2eeKey: Buffer.alloc(32, 3),
    _encrypt: (s) => String(s),
    _decrypt: (s) => String(s),
    supabase: {
      rpc: async (name, args) => {
        rpcCalls.push({ name, args });
        if (name === 'hub_register_device') return { data: { ok: true, device: { id: devId, status: 'online' } }, error: null };
        if (name === 'hub_claim_command') return { data: { ok: true, lease: newLease, reclaimed: true, command: { ...expiredRunningRow, lease_expires_at: new Date(fakeNow + 300_000).toISOString() } }, error: null };
        if (name === 'hub_renew_command_lease') return { data: { ok: true, leaseExpiresAt: new Date(fakeNow + 300_000).toISOString() }, error: null };
        if (name === 'hub_finish_command') return { data: { ok: true, idempotent: false, command: { ...expiredRunningRow, status: args.p_status } }, error: null };
        return { data: { ok: true }, error: null };
      },
      from: (table) => ({
        select: () => {
          let st = null;
          const q = {
            eq: (col, val) => { if (col === 'status') st = val; return q; },
            order: () => q,
            limit: () => q,
            maybeSingle: async () => (table === 'commands' ? { data: expiredRunningRow, error: null } : { data: null, error: null }),
            then: (resolve) => Promise.resolve({ data: table === 'commands' && st === 'running' ? [expiredRunningRow] : [], error: null }).then(resolve)
          };
          return q;
        },
        insert: () => ({ select: () => ({ single: async () => ({ data: { id: 'n-t1' }, error: null }) }) })
      })
    }
  };
  const supaProv = new SupabaseHubProvider(fakeSync);
  const supaEng = new CommandEngine(supaProv, { now: () => fakeNow });
  supaEng.leaseRenewIntervalMs = 20;
  const supaAgent = new LocalDeviceAgent({
    deviceKey: 'pc-supa-t1',
    deviceName: 'PC Supa T1',
    provider: supaProv,
    engine: supaEng,
    now: () => fakeNow,
    onRemoteInstruction: async () => {
      await waitMs(45);
      return { ok: true };
    }
  });
  await supaAgent.register();
  const supaPoll = await supaAgent.pollAndExecute();
  assert.equal(supaPoll.processed, 1);
  assert.equal(supaPoll.results[0].ok, true);
  assert.ok(rpcCalls.some((c) => c.name === 'hub_claim_command' && c.args.p_device_id === devId));
  assert.ok(rpcCalls.some((c) => c.name === 'hub_renew_command_lease' && c.args.p_lease === newLease && c.args.p_device_id === devId));
  assert.ok(rpcCalls.some((c) => c.name === 'hub_finish_command' && c.args.p_lease === newLease && c.args.p_status === 'completed'));
});
