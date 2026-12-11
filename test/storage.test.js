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

  // Rejeita PIN curto na criação
  assert.equal(storage.setupVaultPin('1234').ok, false);

  // Cria cofre com PIN válido
  const setupRes = storage.setupVaultPin('pin-teste-123');
  assert.equal(setupRes.ok, true);
  assert.equal(storage.hasVaultPin(), true);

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

test('Storage: leitura de JSON corrompido não quebra inicialização e escrita persiste tarefas/clipboard', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const dataDir = path.join(dir, 'assistant-data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tasks.json'), '{json-quebrado', 'utf8');

  const storage = new MuseStorage(dir);
  assert.deepEqual(storage.getTasks(), []);

  storage.addTask({ title: 'Tarefa de teste', priority: 'high', due: 'hoje' });
  storage.addClipboardText('texto copiado de teste');

  const reloaded = new MuseStorage(dir);
  assert.equal(reloaded.getTasks().length, 1);
  assert.equal(reloaded.getTasks()[0].title, 'Tarefa de teste');
  assert.equal(reloaded.getClipboard().length, 1);
  assert.equal(reloaded.getClipboard()[0].text, 'texto copiado de teste');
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
