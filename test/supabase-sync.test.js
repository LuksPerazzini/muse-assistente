const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { installElectronMock, makeTempDir, cleanupTempDir } = require('./helpers.js');

installElectronMock();
const { MuseSupabaseSync, deriveFileKeyV1, encryptFileBuffer, decryptFileBuffer } = require('../supabase-sync.js');

test('SupabaseSync: cifragem E2EE v2 (HKDF-SHA256) compatível com WebCrypto e leitura legada v1', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const sync = new MuseSupabaseSync(dir);
  t.after(() => sync.destroy());

  // Sem chave E2EE deve falhar fechado
  assert.throws(() => sync._encrypt('dado-sensivel'));

  const secret = 'muse_key_' + crypto.randomBytes(32).toString('hex');
  const legacyToken = 'muse_' + crypto.randomBytes(24).toString('hex');
  sync.e2eeSecret = secret;
  sync.e2eeKey = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('muse-e2ee-salt-v2', 'utf8'),
      Buffer.from('muse-e2ee-aes256gcm', 'utf8'),
      32
    )
  );
  sync.legacyE2eeKey = crypto.createHash('sha256').update(`muse-e2ee-v1:${legacyToken}`, 'utf8').digest();

  const ciphertext = sync._encrypt('Mensagem confidencial de teste');
  assert.ok(ciphertext.startsWith('e2ee:v2:'));
  assert.equal(sync._decrypt(ciphertext), 'Mensagem confidencial de teste');

  // Verifica compatibilidade exata com WebCrypto (usado na Edge Function Deno)
  const enc = new TextEncoder();
  const baseKey = await crypto.webcrypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  const webKey = await crypto.webcrypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('muse-e2ee-salt-v2'), info: enc.encode('muse-e2ee-aes256gcm') },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const parts = ciphertext.split(':');
  const plainBuf = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(parts[2], 'base64') },
    webKey,
    Buffer.from(parts[3], 'base64')
  );
  assert.equal(new TextDecoder().decode(plainBuf), 'Mensagem confidencial de teste');

  // Compatibilidade de decifragem com formato legado e2ee:v1:
  const iv1 = crypto.randomBytes(12);
  const c1 = crypto.createCipheriv('aes-256-gcm', sync.legacyE2eeKey, iv1);
  const e1 = Buffer.concat([c1.update('Registro legado v1', 'utf8'), c1.final()]);
  const legacyCt = `e2ee:v1:${iv1.toString('base64')}:${Buffer.concat([e1, c1.getAuthTag()]).toString('base64')}`;
  assert.equal(sync._decrypt(legacyCt), 'Registro legado v1');
});

test('SupabaseSync: bloqueia URLs inseguras / SSRF em signIn e signUp', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const sync = new MuseSupabaseSync(dir);
  t.after(() => sync.destroy());

  const badUrls = [
    'http://example.com',
    'https://localhost:54321',
    'https://127.0.0.1',
    'https://169.254.169.254/latest',
    'https://[::1]/test'
  ];

  for (const url of badUrls) {
    const r1 = await sync.signIn({ url, publishableKey: 'fake-key', email: 'a@example.com', password: 'password123' });
    assert.equal(r1.ok, false, `signIn deveria rejeitar ${url}`);
    const r2 = await sync.signUp({ url, publishableKey: 'fake-key', email: 'a@example.com', password: 'password123' });
    assert.equal(r2.ok, false, `signUp deveria rejeitar ${url}`);
  }
});

test('SupabaseSync: pullTasks decifra registros remotos e aciona callback de sincronização', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  let synced = null;
  const sync = new MuseSupabaseSync(dir, {
    onTasksSynced: (items) => {
      synced = items;
    }
  });
  t.after(() => sync.destroy());

  const secret = 'muse_key_' + crypto.randomBytes(32).toString('hex');
  sync.user = { id: '00000000-0000-0000-0000-000000000001', email: 'teste@example.com' };
  sync.e2eeSecret = secret;
  sync.e2eeKey = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('muse-e2ee-salt-v2', 'utf8'),
      Buffer.from('muse-e2ee-aes256gcm', 'utf8'),
      32
    )
  );

  const encryptedTitle = sync._encrypt('Validar backup local');
  const encryptedNotes = sync._encrypt('amanhã 10h');

  sync.supabase = {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            limit: async () => ({
              data: [
                {
                  id: 'task-1',
                  title: encryptedTitle,
                  notes: encryptedNotes,
                  priority: 'high',
                  status: 'todo',
                  source: 'muse',
                  created_at: '2026-12-11T10:00:00.000Z',
                  updated_at: '2026-12-11T10:05:00.000Z'
                }
              ],
              error: null
            })
          })
        })
      })
    })
  };

  const result = await sync.pullTasks();
  assert.equal(result.length, 1);
  assert.equal(result[0].title, 'Validar backup local');
  assert.equal(result[0].due, 'amanhã 10h');
  assert.equal(result[0].priority, 'high');
  assert.equal(synced.length, 1);
});

test('SupabaseSync: pullTasks pagina mais de 200 itens sem truncar', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const sync = new MuseSupabaseSync(dir);
  t.after(() => sync.destroy());

  const secret = 'muse_key_' + crypto.randomBytes(32).toString('hex');
  sync.user = { id: '00000000-0000-0000-0000-000000000001', email: 'teste@example.com' };
  sync.e2eeSecret = secret;
  sync.e2eeKey = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from('muse-e2ee-salt-v2', 'utf8'), Buffer.from('muse-e2ee-aes256gcm', 'utf8'), 32)
  );

  const allRows = Array.from({ length: 250 }, (_, i) => ({
    id: `task-${i + 1}`,
    title: sync._encrypt(`Tarefa ${i + 1}`),
    notes: null,
    priority: 'medium',
    status: 'todo',
    source: 'electron',
    created_at: '2026-12-11T10:00:00.000Z',
    updated_at: '2026-12-11T10:00:00.000Z'
  }));

  sync.supabase = {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            range: async (from, to) => ({ data: allRows.slice(from, to + 1), error: null })
          })
        })
      })
    })
  };

  const result = await sync.pullTasks();
  assert.equal(result.length, 250);
  assert.equal(result[249].title, 'Tarefa 250');
});

test('SupabaseSync: rotação segura recifra dados e faz rollback automático se falhar no meio', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const sync = new MuseSupabaseSync(dir);
  t.after(() => sync.destroy());

  const initialAuth = 'muse_auth_' + crypto.randomBytes(24).toString('hex');
  const initialSecret = 'muse_key_' + crypto.randomBytes(32).toString('hex');
  sync.user = { id: '00000000-0000-0000-0000-000000000001', email: 'teste@example.com' };
  sync.syncToken = initialAuth;
  sync.e2eeSecret = initialSecret;
  sync.e2eeKey = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(initialSecret, 'utf8'), Buffer.from('muse-e2ee-salt-v2', 'utf8'), Buffer.from('muse-e2ee-aes256gcm', 'utf8'), 32)
  );

  const db = {
    tasks: [{ id: 't1', owner_id: sync.user.id, title: sync._encrypt('Tarefa Secreta'), notes: null, created_at: '2026-12-11T10:00:00Z' }],
    contacts: [{ id: 'c1', owner_id: sync.user.id, name: sync._encrypt('Jean'), email: sync._encrypt('jean@example.com'), role_note: null, created_at: '2026-12-11T10:00:00Z' }],
    email_drafts: [],
    reminders: [],
    user_files: [],
    user_sync_tokens: []
  };

  let failOnContactsUpsert = true;
  sync.supabase = {
    from: (table) => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            range: async (from, to) => ({ data: (db[table] || []).slice(from, to + 1), error: null })
          })
        })
      }),
      upsert: async (payload) => {
        if (table === 'contacts' && failOnContactsUpsert) {
          return { error: { message: 'simulated network failure' } };
        }
        const rows = Array.isArray(payload) ? payload : [payload];
        db[table] = rows;
        return { error: null };
      }
    })
  };

  // 1) Rotação interrompida -> deve fazer rollback e manter chave antiga funcionando!
  const originalTaskCt = db.tasks[0].title;
  const failedRot = await sync.rotateCredentialsSafely();
  assert.equal(failedRot.ok, false);
  assert.equal(sync.syncToken, initialAuth);
  assert.equal(sync.e2eeSecret, initialSecret);
  assert.equal(db.tasks[0].title, originalTaskCt);
  assert.equal(sync._decrypt(db.tasks[0].title), 'Tarefa Secreta');

  // 2) Rotação completa -> deve recifrar, verificar leitura e trocar a chave!
  failOnContactsUpsert = false;
  const okRot = await sync.rotateCredentialsSafely();
  assert.equal(okRot.ok, true);
  assert.notEqual(sync.syncToken, initialAuth);
  assert.notEqual(sync.e2eeSecret, initialSecret);
  assert.notEqual(db.tasks[0].title, originalTaskCt);
  assert.equal(sync._decrypt(db.tasks[0].title), 'Tarefa Secreta');
  assert.equal(sync._decrypt(db.contacts[0].name), 'Jean');
});

test('SupabaseSync: arquivos E2EE (MUSEF1) não são legíveis sem chave, detectam adulteração e mantêm leitura legada', (t) => {
  const secret = 'muse_key_' + crypto.randomBytes(32).toString('hex');
  const fileKey = deriveFileKeyV1(secret);
  const plain = Buffer.from('Conteúdo confidencial do relatório PDF fake', 'utf8');

  const encrypted = encryptFileBuffer(plain, fileKey);
  assert.equal(encrypted.subarray(0, 6).toString('utf8'), 'MUSEF1');
  assert.equal(encrypted.toString('utf8').includes('confidencial'), false);

  const dec = decryptFileBuffer(encrypted, fileKey);
  assert.equal(dec.encrypted, true);
  assert.deepEqual(dec.data, plain);

  // Adulteração de 1 byte deve falhar na autenticação GCM
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptFileBuffer(tampered, fileKey));

  // Arquivo legado em texto plano continua abrindo sem erro
  const legacyPlain = Buffer.from('%PDF-1.4 arquivo antigo', 'utf8');
  const legDec = decryptFileBuffer(legacyPlain, fileKey);
  assert.equal(legDec.encrypted, false);
  assert.deepEqual(legDec.data, legacyPlain);
});

test('SupabaseSync: getWhatsAppPairing não expõe segredo em claro ao renderer e signOut apaga sync-token.enc', async (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));

  const fs = require('node:fs');
  const sync = new MuseSupabaseSync(dir);
  t.after(() => sync.destroy());

  sync.user = { id: '00000000-0000-0000-0000-000000000001', email: 'teste@example.com' };
  sync.supabase = {
    auth: { signOut: async () => ({ error: null }) },
    from: () => ({ upsert: async () => ({ error: null }) }),
    removeChannel: () => {}
  };

  const pairing = await sync.getWhatsAppPairing(false);
  assert.equal(pairing.ok, true);
  assert.equal('token' in pairing, false);
  assert.equal('e2eeKey' in pairing, false);
  assert.equal('combinedCredential' in pairing, false);
  assert.ok(pairing.maskedCredential.includes('••••••••'));
  assert.ok(sync.getCombinedCredential().includes('.'));
  assert.equal(fs.existsSync(sync.tokenPath), true);

  await sync.signOut();
  assert.equal(fs.existsSync(sync.tokenPath), false);
  assert.equal(sync.getCombinedCredential(), '');
});
