const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { installElectronMock, setEncryptionAvailable, makeTempDir, cleanupTempDir } = require('./helpers.js');

installElectronMock();
const { MuseStorage } = require('../storage.js');

test('Cofre: setup, cifragem AES2, trava, lockout por força bruta e desbloqueio', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  t.after(() => storage.lockVault());

  // Rejeita senha curta (< 8 chars) na criação de novo cofre
  assert.equal(storage.setupVaultPin('123456').ok, false);

  // Cria cofre com senha forte (8+ chars) e recebe código de recuperação offline
  const setupRes = storage.setupVaultPin('pin-teste-123');
  assert.equal(setupRes.ok, true);
  assert.equal(storage.hasVaultPin(), true);
  assert.match(setupRes.recoveryCode, /^MUSE-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}$/);

  // Bloqueia sobrescrita sem autenticação
  assert.equal(storage.setupVaultPin('outro-pin-999').ok, false);

  // Salva segredo e verifica formato AES2 sem texto puro em disco
  const saveRes = storage.saveVaultEntry({
    title: 'Servico Fake',
    username: 'teste@example.com',
    password: 'senha-ficticia-nao-real',
    note: 'nota de teste'
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.entries.length, 1);

  const rawVault = fs.readFileSync(storage.vaultPath);
  assert.equal(rawVault.subarray(0, 4).toString('utf8'), 'AES2');
  assert.equal(rawVault.toString('utf8').includes('senha-ficticia-nao-real'), false);

  // Tranca e limpa chave da memória
  storage.lockVault();
  assert.equal(storage.vaultUnlocked, false);
  assert.equal(storage._vaultKey, null);
  assert.equal(storage.getVaultSecret(saveRes.entries[0].id), null);

  // 5 tentativas incorretas ativam lockout
  for (let i = 0; i < 5; i++) {
    assert.equal(storage.unlockVault('pin-errado').ok, false);
  }
  const lockedAttempt = storage.unlockVault('pin-teste-123');
  assert.equal(lockedAttempt.ok, false);
  assert.match(lockedAttempt.error, /Aguarde/i);

  // Reseta apenas o timestamp de lockout no arquivo temporário para testar desbloqueio válido
  const meta = JSON.parse(fs.readFileSync(storage.vaultMetaPath, 'utf8'));
  meta.lockedUntil = 0;
  fs.writeFileSync(storage.vaultMetaPath, JSON.stringify(meta));

  const unlockRes = storage.unlockVault('pin-teste-123');
  assert.equal(unlockRes.ok, true);
  assert.equal(unlockRes.entries.length, 1);
  assert.equal(storage.getVaultSecret(unlockRes.entries[0].id), 'senha-ficticia-nao-real');
});

test('Cofre: migração transparente do formato legado AES1 para AES2 sem perda de dados', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const dataDir = path.join(dir, 'assistant-data');
  fs.mkdirSync(dataDir, { recursive: true });

  // Cria cofre legado V1 (scrypt default N=16384 + AES1)
  const legacyPin = '4321';
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(legacyPin, salt, 32).toString('hex');
  fs.writeFileSync(path.join(dataDir, 'vault-meta.json'), JSON.stringify({ salt, hash, createdAt: Date.now() }));

  const legacyEntries = [
    { id: 'legacy-1', title: 'VPN Antiga', username: 'user-fake', password: 'pass-legado-fake', note: '' }
  ];
  const key = crypto.scryptSync(hash, salt, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(legacyEntries), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  fs.writeFileSync(path.join(dataDir, 'vault.enc'), Buffer.concat([Buffer.from('AES1'), iv, tag, enc]));

  const storage = new MuseStorage(dir);
  t.after(() => storage.lockVault());

  const res = storage.unlockVault(legacyPin);
  assert.equal(res.ok, true);
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].title, 'VPN Antiga');
  assert.equal(storage.getVaultSecret('legacy-1'), 'pass-legado-fake');

  // Verifica que foi migrado para AES2 e meta v2
  const upgradedRaw = fs.readFileSync(storage.vaultPath);
  assert.equal(upgradedRaw.subarray(0, 4).toString('utf8'), 'AES2');
  const upgradedMeta = JSON.parse(fs.readFileSync(storage.vaultMetaPath, 'utf8'));
  assert.equal(upgradedMeta.version, 2);
  assert.ok(upgradedMeta.encSalt);
});

test('Storage: JSON corrompido sem backup é preservado em quarentena e bloqueia sobrescrita', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const dataDir = path.join(dir, 'assistant-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tasks.json'), '{json-quebrado', 'utf8');

  const storage = new MuseStorage(dir);
  assert.deepEqual(storage.getTasks(), []);
  assert.equal(storage.getStorageHealth().ok, false);
  assert.ok(storage.getStorageHealth().corruptedFiles.includes('tasks.json'));

  // Deve ter criado cópia de quarentena
  const files = fs.readdirSync(dataDir);
  assert.ok(files.some((f) => f.startsWith('tasks.json.corrupt-')));

  // Tentar salvar em cima de tasks.json corrompido deve ser bloqueado
  storage.addTask({ title: 'Não deve sobrescrever arquivo corrompido' });
  assert.equal(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8'), '{json-quebrado');
});

test('Storage: escrita atômica cria backup .bak e recupera JSON corrompido automaticamente do .bak', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  storage.addTask({ title: 'Tarefa 1', priority: 'high' });
  storage.addTask({ title: 'Tarefa 2', priority: 'low' });

  const dataDir = path.join(dir, 'assistant-data');
  assert.equal(fs.existsSync(path.join(dataDir, 'tasks.json.bak')), true);
  assert.equal(fs.readdirSync(dataDir).some((f) => f.endsWith('.tmp')), false);

  // Corrompe tasks.json mantendo .bak válido
  fs.writeFileSync(path.join(dataDir, 'tasks.json'), 'CORRUPT!!!', 'utf8');

  const recovered = new MuseStorage(dir);
  assert.ok(recovered.getTasks().length >= 1);
  assert.ok(recovered.getStorageHealth().warnings.some((w) => w.includes('.bak')));
});

test('Cofre: vault.enc corrompido nunca é sobrescrito e entra em quarentena', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  t.after(() => storage.lockVault());
  assert.equal(storage.setupVaultPin('pin-seguro-123').ok, true);
  storage.saveVaultEntry({ title: 'Banco', username: 'u', password: 'p' });
  storage.lockVault();

  // Remove .bak e corrompe vault.enc
  const bakPath = `${storage.vaultPath}.bak`;
  if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
  const corruptBytes = Buffer.from('AES2_DADOS_CORROMPIDOS_AQUI_12345678901234567890');
  fs.writeFileSync(storage.vaultPath, corruptBytes);

  const unlockRes = storage.unlockVault('pin-seguro-123');
  assert.equal(unlockRes.ok, false);
  assert.equal(unlockRes.corrupted, true);
  assert.equal(storage.vaultUnlocked, false);
  assert.equal(storage.vaultCorrupted, true);

  // Arquivo original permanece intacto e existe cópia de quarentena
  assert.deepEqual(fs.readFileSync(storage.vaultPath), corruptBytes);
  const files = fs.readdirSync(storage.dir);
  assert.ok(files.some((f) => f.startsWith('vault.enc.corrupt-')));
  assert.throws(() => storage._saveVaultEncrypted());
});

test('Storage: merge remoto preserva edições offline mais recentes, ignora _decryptFailed e respeita tombstones', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  storage.addTask({ title: 'Tarefa offline', priority: 'medium' });
  const localTask = storage.getTasks()[0];

  // Edita localmente com timestamp mais recente
  const newerTs = Date.now() + 10_000;
  localTask.title = 'Tarefa editada offline';
  localTask.updatedAt = newerTs;

  // Cria e deleta uma tarefa para gerar tombstone
  storage.addTask({ title: 'Tarefa para deletar', priority: 'low' });
  const toDelete = storage.getTasks().find((x) => x.title === 'Tarefa para deletar');
  storage.deleteTask(toDelete.id);

  // Pull remoto tenta: (1) sobrescrever localTask com versão antiga, (2) ressuscitar deletada, (3) enviar placeholder quebrado, (4) adicionar nova remota
  const merged = storage.replaceTasksFromRemote([
    { id: localTask.id, title: 'Versão antiga da nuvem', priority: 'low', due: '', done: false, createdAt: 1000, updatedAt: newerTs - 5000 },
    { id: toDelete.id, title: 'Tarefa para deletar', priority: 'low', due: '', done: false, createdAt: 1000, updatedAt: Date.now() - 5000 },
    { id: localTask.id, title: '[Conteúdo criptografado indisponível]', priority: 'medium', due: '', done: false, createdAt: 1000, updatedAt: newerTs + 50_000, _decryptFailed: true },
    { id: 'remote-new-1', title: 'Tarefa vinda do WhatsApp', priority: 'high', due: 'hoje', done: false, createdAt: Date.now(), updatedAt: Date.now() }
  ]);

  const keptLocal = merged.find((x) => x.id === localTask.id);
  assert.equal(keptLocal.title, 'Tarefa editada offline');
  assert.equal(merged.some((x) => x.id === toDelete.id), false);
  assert.equal(merged.some((x) => x.id === 'remote-new-1'), true);
});

test('Storage: chave Gemini recusa persistência em texto puro se DPAPI indisponível', (t) => {
  const dir = makeTempDir();
  t.after(() => {
    setEncryptionAvailable(true);
    cleanupTempDir(dir);
  });

  const storage = new MuseStorage(dir);
  setEncryptionAvailable(false);
  const res = storage.setGeminiKey('fake-gemini-key-123456');
  assert.equal(res.ok, false);
  assert.equal(fs.existsSync(storage.geminiKeyPath), false);

  setEncryptionAvailable(true);
  const okRes = storage.setGeminiKey('fake-gemini-key-123456');
  assert.equal(okRes.ok, true);
  assert.equal(storage.getGeminiKey(), 'fake-gemini-key-123456');
});

test('Storage: dados locais (clipboard/tarefas) são cifrados em repouso com DPAPI1 e migram JSON plano com backup', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const dataDir = path.join(dir, 'assistant-data');
  fs.mkdirSync(dataDir, { recursive: true });
  // Simula JSON legado em texto plano
  fs.writeFileSync(
    path.join(dataDir, 'clipboard.json'),
    JSON.stringify([{ id: 'c1', text: 'texto legado secreto', pinned: false, createdAt: 1, updatedAt: 1 }]),
    'utf8'
  );

  const storage = new MuseStorage(dir);
  assert.equal(storage.getClipboard().length, 1);
  assert.equal(storage.getClipboard()[0].text, 'texto legado secreto');

  // Nova gravação deve cifrar com DPAPI1 e criar .pre-dpapi.bak reversível
  storage.addClipboardText('novo texto confidencial');
  const rawClip = fs.readFileSync(storage.clipPath);
  assert.equal(rawClip.subarray(0, 7).toString('utf8'), 'DPAPI1:');
  assert.equal(fs.existsSync(`${storage.clipPath}.pre-dpapi.bak`), true);

  // Reabrir storage lê os dados cifrados normalmente
  const reloaded = new MuseStorage(dir);
  assert.equal(reloaded.getClipboard().length, 2);
  assert.equal(reloaded.getClipboard()[0].text, 'novo texto confidencial');
});

test('Cofre: troca de senha com verificação e recuperação offline via código', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  t.after(() => storage.lockVault());

  const setup = storage.setupVaultPin('senha-inicial-123');
  assert.equal(setup.ok, true);
  const firstRecovery = setup.recoveryCode;
  storage.saveVaultEntry({ title: 'Conta Corporativa', username: 'user', password: 'segredo-unico-xyz' });
  const entryId = storage.getVaultEntriesMasked()[0].id;
  storage.lockVault();

  // Troca de senha
  const chg = storage.changeVaultPin('senha-inicial-123', 'nova-frase-segura-999');
  assert.equal(chg.ok, true);
  assert.ok(chg.recoveryCode && chg.recoveryCode !== firstRecovery);
  storage.lockVault();

  // Senha antiga não abre mais; senha nova abre e preserva o segredo
  assert.equal(storage.unlockVault('senha-inicial-123').ok, false);
  const unlocked = storage.unlockVault('nova-frase-segura-999');
  assert.equal(unlocked.ok, true);
  assert.equal(storage.getVaultSecret(entryId), 'segredo-unico-xyz');
  storage.lockVault();

  // Recuperação offline com o código retornado na troca
  const rec = storage.recoverVaultWithCode(chg.recoveryCode, 'senha-recuperada-777');
  assert.equal(rec.ok, true);
  assert.equal(storage.getVaultSecret(entryId), 'segredo-unico-xyz');
});

test('Rascunho de e-mail: abrir no Outlook mantém status draft até confirmação manual de envio', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  const { draft } = storage.addEmailDraft({
    toName: 'Jean',
    toEmail: 'jean@empresa.com',
    subject: 'Relatório mensal',
    body: 'Segue o relatório atualizado.'
  });
  assert.equal(draft.status, 'draft');

  // Marcar como aberto no Outlook NÃO deve marcar como enviado
  storage.updateEmailDraft(draft.id, { openedInOutlook: true });
  const afterOpen = storage.getEmailDrafts().find((d) => d.id === draft.id);
  assert.equal(afterOpen.openedInOutlook, true);
  assert.equal(afterOpen.status, 'draft');

  // Apenas confirmação explícita muda para sent
  storage.updateEmailDraft(draft.id, { status: 'sent', openedInOutlook: true });
  const afterConfirm = storage.getEmailDrafts().find((d) => d.id === draft.id);
  assert.equal(afterConfirm.status, 'sent');
});

test('Tarefas: applyTaskActions aplica add/complete/delete corretamente', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const storage = new MuseStorage(dir);
  const r1 = storage.applyTaskActions([
    { op: 'add', title: 'Revisar orçamento', priority: 'high' },
    { op: 'add', title: 'Enviar proposta', priority: 'medium' }
  ]);
  assert.equal(r1.changedCount, 2);
  assert.equal(storage.getTasks().length, 2);

  const r2 = storage.applyTaskActions([
    { op: 'complete', match: 'Revisar orçamento' },
    { op: 'delete', match: 'Enviar proposta' }
  ]);
  assert.equal(r2.changedCount, 2);
  assert.equal(storage.getTasks().length, 1);
  assert.equal(storage.getTasks()[0].done, true);
});
