const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { installElectronMock, makeTempDir, cleanupTempDir } = require('./helpers.js');

installElectronMock();
const { MuseSupabaseSync } = require('../supabase-sync.js');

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
