const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  CommandEngine,
  computeIdempotencyKey,
  sanitizeAuditMetadata
} = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');

test('CommandEngine: idempotência impede execução duplicada em retries', async () => {
  const provider = new InMemoryHubProvider();
  let runs = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'email.confirm_sent': async (params) => {
        runs++;
        return { confirmed: params.draftId };
      }
    }
  });

  const idem = computeIdempotencyKey({ tool: 'email.confirm_sent', params: { draftId: 'd-100' }, bucketKey: 'b1' });
  const first = await engine.submitCommand({
    tool: 'email.confirm_sent',
    params: { draftId: 'd-100', subject: 'Relatório' },
    sourceChannel: 'desktop',
    idempotencyKey: idem
  });
  assert.equal(first.ok, true);
  assert.equal(first.deduplicated, false);

  // Retry com a mesma chave não cria segundo comando
  const retry = await engine.submitCommand({
    tool: 'email.confirm_sent',
    params: { draftId: 'd-100', subject: 'Relatório' },
    sourceChannel: 'whatsapp',
    idempotencyKey: idem
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.command.id, first.command.id);

  // Executa 1 vez; segunda tentativa reconhece estado terminal e não reexecuta
  const ex1 = await engine.executeCommand(first.command.id, { channel: 'desktop' });
  assert.equal(ex1.ok, true);
  assert.equal(runs, 1);

  const ex2 = await engine.executeCommand(first.command.id, { channel: 'whatsapp' });
  assert.equal(ex2.ok, true);
  assert.equal(ex2.alreadyExecuted, true);
  assert.equal(runs, 1);
});

test('CommandEngine: ação sensível exige aprovação, executa 1x e registra auditoria', async () => {
  const provider = new InMemoryHubProvider();
  let executedActions = 0;
  const engine = new CommandEngine(provider, {
    handlers: {
      'tasks.bulk_apply': async (params) => {
        executedActions += params.actions.length;
        return { changedCount: params.actions.length };
      }
    }
  });

  const sub = await engine.submitCommand({
    tool: 'tasks.bulk_apply',
    params: { actions: [{ op: 'delete', match: 'Tarefa velha' }] },
    sourceChannel: 'whatsapp'
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.command.status, 'awaiting_approval');
  assert.ok(sub.approval && sub.approval.status === 'pending');

  // Tentar executar antes da aprovação deve falhar
  const blocked = await engine.executeCommand(sub.command.id);
  assert.equal(blocked.ok, false);
  assert.equal(executedActions, 0);

  // Aprovar no desktop executa exatamente uma vez
  const dec = await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop' });
  assert.equal(dec.ok, true);
  assert.equal(executedActions, 1);

  // Tentar aprovar novamente deve ser recusado
  const decAgain = await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop' });
  assert.equal(decAgain.ok, false);
  assert.equal(executedActions, 1);

  const audit = await provider.listAudit(10);
  const events = audit.map((a) => a.eventType);
  assert.equal(events.includes('command.created'), true);
  assert.equal(events.includes('approval.approved'), true);
  assert.equal(events.includes('command.completed'), true);
});

test('CommandEngine: aprovação expirada é recusada e marcada como expired', async () => {
  let fakeNow = Date.parse('2026-12-11T12:00:00Z');
  const provider = new InMemoryHubProvider();
  let ran = false;
  const engine = new CommandEngine(provider, {
    now: () => fakeNow,
    handlers: {
      'tasks.bulk_apply': async () => {
        ran = true;
        return { ok: true };
      }
    }
  });

  const sub = await engine.submitCommand({
    tool: 'tasks.bulk_apply',
    params: { actions: [{ op: 'clear_done' }] },
    sourceChannel: 'desktop'
  });
  assert.equal(sub.ok, true);

  // Avança relógio 1 hora (TTL de tasks.bulk_apply é 30 min)
  fakeNow += 60 * 60 * 1000;
  const dec = await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop' });
  assert.equal(dec.ok, false);
  assert.equal(dec.expired, true);
  assert.equal(ran, false);

  const cmd = await provider.getCommandById(sub.command.id);
  assert.equal(cmd.status, 'expired');
});

test('sanitizeAuditMetadata: remove segredos e conteúdo sensível antes de gravar auditoria', () => {
  const clean = sanitizeAuditMetadata({
    tool: 'email.send_draft',
    token: 'muse_auth_segredo_real',
    e2eeKey: 'muse_key_123456',
    password: 'minha-senha-super-secreta',
    body: 'Conteúdo confidencial do e-mail',
    nested: { apiKey: 'AIzaSyFake', count: 3 }
  });
  assert.equal(clean.tool, 'email.send_draft');
  assert.equal(clean.token, '[REDACTED]');
  assert.equal(clean.e2eeKey, '[REDACTED]');
  assert.equal(clean.password, '[REDACTED]');
  assert.equal(clean.body, '[REDACTED]');
  assert.equal(clean.nested.apiKey, '[REDACTED]');
  assert.equal(clean.nested.count, 3);
});

test('SupabaseHubProvider: degrada graciosamente com schemaPending quando tabela ainda não existe', async () => {
  const fakeSync = {
    user: { id: 'user-fake-1' },
    e2eeKey: crypto.randomBytes(32),
    _encrypt: (s) => `enc:${s}`,
    _decrypt: (s) => String(s).replace(/^enc:/, ''),
    supabase: {
      from() {
        return {
          insert() {
            return {
              select() {
                return {
                  single: async () => ({ data: null, error: { code: '42P01', message: 'relation "public.commands" does not exist' } })
                };
              }
            };
          }
        };
      }
    }
  };

  const hub = new SupabaseHubProvider(fakeSync);
  const res = await hub.createCommand({
    tool: 'email.confirm_sent',
    params: { draftId: 'd1' },
    summary: 'Teste',
    idempotencyKey: 'idem_test'
  });
  assert.equal(res.ok, false);
  assert.equal(res.schemaPending, true);
  assert.equal(hub.schemaPending, true);
});
