const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, cleanupTempDir } = require('./helpers.js');
const { CommandEngine } = require('../lib/command-engine.js');
const { InMemoryHubProvider } = require('../lib/hub-provider.js');
const {
  LocalDeviceAgent,
  dispatchToDevice,
  isDeviceOnline
} = require('../lib/local-agent.js');

test('LocalDeviceAgent: pedido de arquivo via WhatsApp envia doc registrado e registra auditoria', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const pdfPath = path.join(dir, 'relatorio-q4.pdf');
  fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4 conteudo teste', 'utf8'));

  const docs = [{ id: 'doc-1', name: 'relatorio-q4.pdf', path: pdfPath, isDir: false, tag: 'Financeiro', cloudFileId: null }];
  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);

  let uploadedId = null;
  const agent = new LocalDeviceAgent({
    deviceKey: 'pc_test_1',
    deviceName: 'PC-Escritorio',
    provider,
    engine,
    getDocs: () => docs,
    isAllowedDocPath: (fp) => (fp === pdfPath ? pdfPath : null),
    uploadDocById: async (id) => {
      uploadedId = id;
      return { ok: true, cloudFileId: 'cloud-file-xyz' };
    }
  });

  const reg = await agent.register();
  assert.equal(reg.ok, true);
  assert.equal(isDeviceOnline(reg.device), true);

  // WhatsApp solicita o arquivo do PC (agora nasce awaiting_approval por padrão)
  const dispatched = await dispatchToDevice(engine, provider, {
    tool: 'device.request_file',
    params: { docName: 'relatorio-q4.pdf' },
    targetDevice: reg.device,
    sourceChannel: 'whatsapp'
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.deviceOffline, false);
  assert.equal(dispatched.command.status, 'awaiting_approval');

  // Aprova explicitamente antes do agente executar
  await engine.decideApproval(dispatched.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });

  // Agente no PC processa a fila
  const poll = await agent.pollAndExecute();
  assert.equal(poll.processed, 1);
  assert.equal(poll.results[0].ok, true);
  assert.equal(poll.results[0].result.cloudFileId, 'cloud-file-xyz');
  assert.equal(uploadedId, 'doc-1');

  const cmd = await provider.getCommandById(dispatched.command.id);
  assert.equal(cmd.status, 'completed');
});

test('LocalDeviceAgent: PC offline avisa claramente em vez de falhar silenciosamente', async () => {
  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);
  const reg = await provider.registerDevice({ deviceKey: 'pc_off', name: 'PC-Casa', capabilities: ['device.search_docs'] });
  await provider.markDeviceOffline('pc_off');

  const res = await dispatchToDevice(engine, provider, {
    tool: 'device.search_docs',
    params: { query: 'planilha' },
    targetDevice: reg.device,
    sourceChannel: 'whatsapp'
  });
  assert.equal(res.ok, true);
  assert.equal(res.deviceOffline, true);
  assert.ok(res.warning && res.warning.includes('offline'));

  const notifs = await provider.listNotifications(5);
  assert.equal(notifs.some((n) => n.kind === 'device_offline'), true);
});

test('LocalDeviceAgent: rejeita ações fora da allowlist e bloqueia extensões perigosas', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const badPath = path.join(dir, 'script.ps1');
  fs.writeFileSync(badPath, 'Write-Host test', 'utf8');

  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);
  const agent = new LocalDeviceAgent({
    deviceKey: 'pc_sec',
    deviceName: 'PC-Sec',
    provider,
    engine,
    getDocs: () => [{ id: 'doc-bad', name: 'script.ps1', path: badPath, isDir: false }],
    isAllowedDocPath: (fp) => (fp === badPath ? badPath : null)
  });
  const reg = await agent.register();

  // Tentativa de ação arbitrária fora da allowlist é barrada imediatamente
  const arbitrary = await dispatchToDevice(engine, provider, {
    tool: 'shell.exec',
    params: { cmd: 'whoami' },
    targetDevice: reg.device,
    sourceChannel: 'whatsapp'
  });
  assert.equal(arbitrary.ok, false);

  // Tentativa de pedir arquivo .ps1 falha com erro de segurança mesmo após aprovação
  const reqBad = await dispatchToDevice(engine, provider, {
    tool: 'device.request_file',
    params: { docId: 'doc-bad' },
    targetDevice: reg.device,
    sourceChannel: 'whatsapp'
  });
  assert.equal(reqBad.ok, true);
  await engine.decideApproval(reqBad.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });

  const poll = await agent.pollAndExecute();
  assert.equal(poll.processed, 1);
  assert.equal(poll.results[0].ok, false);

  const cmd = await provider.getCommandById(reqBad.command.id);
  assert.equal(cmd.status, 'failed');
  assert.match(cmd.errorMessage, /bloqueado por segurança/i);
});

test('LocalDeviceAgent: ação local sensível (open_outlook_draft) só executa após aprovação', async () => {
  const provider = new InMemoryHubProvider();
  const engine = new CommandEngine(provider);
  let openedId = null;

  const agent = new LocalDeviceAgent({
    deviceKey: 'pc_appr',
    deviceName: 'PC-Appr',
    provider,
    engine,
    openOutlookDraft: async (draftId) => {
      openedId = draftId;
      return { ok: true };
    }
  });
  const reg = await agent.register();

  const sub = await dispatchToDevice(engine, provider, {
    tool: 'device.open_outlook_draft',
    params: { draftId: 'draft-42' },
    targetDevice: reg.device,
    sourceChannel: 'whatsapp'
  });
  assert.equal(sub.ok, true);
  assert.equal(sub.command.status, 'awaiting_approval');

  // Antes de aprovar, o agente NÃO executa
  const p1 = await agent.pollAndExecute();
  assert.equal(p1.processed, 0);
  assert.equal(openedId, null);

  // Após aprovação (sem auto-executar no decide), o agente executa na fila
  await engine.decideApproval(sub.approval.id, 'approved', { channel: 'desktop', executeIfApproved: false });
  const p2 = await agent.pollAndExecute();
  assert.equal(p2.processed, 1);
  assert.equal(p2.results[0].ok, true);
  assert.equal(openedId, 'draft-42');
});
