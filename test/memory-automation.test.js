const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { makeTempDir, cleanupTempDir, installElectronMock } = require('./helpers.js');

installElectronMock();
const { MuseStorage } = require('../storage.js');
const { MuseMemoryStore } = require('../lib/memory-store.js');
const {
  AutomationEngine,
  isWithinQuietHours,
  buildUnifiedBriefing
} = require('../lib/automation-engine.js');
const { CommandEngine } = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');

test('MuseMemoryStore: cria, edita, apaga, cifra com DPAPI1 e respeita orçamento de contexto', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  const mem = new MuseMemoryStore(storage);

  const r1 = await mem.upsert({
    category: 'project',
    title: 'Muse Hub',
    content: 'Ecossistema unificado custo zero entre PC e WhatsApp',
    priority: 3
  });
  assert.equal(r1.ok, true);

  await mem.upsert({
    category: 'preference',
    title: 'Tom de e-mail',
    content: 'Direto, educado e em tópicos curtos',
    priority: 2
  });

  // Arquivo salvo em repouso com DPAPI1
  const raw = fs.readFileSync(mem.filePath);
  assert.equal(raw.subarray(0, 7).toString('utf8'), 'DPAPI1:');

  // Edição do item existente
  const upd = await mem.upsert({
    id: r1.item.id,
    category: 'project',
    title: 'Muse Hub v2',
    content: 'Ecossistema unificado entre PC, WhatsApp e Outlook 365',
    priority: 3
  });
  assert.equal(upd.ok, true);
  assert.equal(mem.list().length, 2);

  // Prompt context respeita orçamento de caracteres
  const ctx = mem.buildPromptContext({ maxItems: 10, maxChars: 120 });
  assert.ok(ctx.length <= 120);
  assert.match(ctx, /Muse Hub v2/);

  // Remoção funciona e persiste ao reabrir
  await mem.remove(r1.item.id);
  const reloaded = new MuseMemoryStore(new MuseStorage(dir));
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.list()[0].category, 'preference');
});

test('AutomationEngine: respeita quiet hours, evita spam e exige aprovação em regra approval_required', async () => {
  assert.equal(isWithinQuietHours(new Date(2026, 11, 11, 22, 30), 21, 7), true);
  assert.equal(isWithinQuietHours(new Date(2026, 11, 11, 6, 15), 21, 7), true);
  assert.equal(isWithinQuietHours(new Date(2026, 11, 11, 9, 0), 21, 7), false);

  const provider = new InMemoryHubProvider();
  const cmdEngine = new CommandEngine(provider);
  const notified = [];
  const auto = new AutomationEngine({
    engine: cmdEngine,
    provider,
    onNotify: (n) => notified.push(n)
  });

  const ctx = {
    profileName: 'Lucas',
    tasks: [{ title: 'Revisar cabos', done: false, priority: 'high' }],
    reminders: [{ title: 'Ligar GEOP', fired: false }],
    pendingApprovals: [],
    memoryItems: [{ category: 'project', title: 'Muse', content: 'Hub', active: true }]
  };

  // Durante quiet hours (23h): NÃO dispara
  const quietRes = await auto.runRule('daily_briefing', ctx, new Date(2026, 11, 11, 23, 0));
  assert.equal(quietRes.skipped, true);
  assert.equal(quietRes.reason, 'quiet_hours');
  assert.equal(notified.length, 0);

  // Fora do quiet hours (09h): executa 1 vez
  const okRes = await auto.runRule('daily_briefing', ctx, new Date(2026, 11, 11, 9, 0));
  assert.equal(okRes.executed, true);
  assert.match(okRes.briefing, /Lucas/);
  assert.equal(notified.length, 1);

  // Segunda tentativa logo em seguida (09h30): bloqueada por cooldown anti-spam
  const spamRes = await auto.runRule('daily_briefing', ctx, new Date(2026, 11, 11, 9, 30));
  assert.equal(spamRes.skipped, true);
  assert.equal(spamRes.reason, 'cooldown_anti_spam');

  // Regra approval_required (cleanup_done_tasks) NUNCA executa sozinha — cria aprovação no Hub
  const apprRes = await auto.runRule('cleanup_done_tasks', ctx, new Date(2026, 11, 11, 17, 0));
  assert.equal(apprRes.ok, true);
  assert.equal(apprRes.requiresApproval, true);
  assert.equal(apprRes.command.status, 'awaiting_approval');
  assert.ok(apprRes.approval && apprRes.approval.status === 'pending');

  const briefingStr = buildUnifiedBriefing(ctx);
  assert.match(briefingStr, /1 prioridade alta/);
});
