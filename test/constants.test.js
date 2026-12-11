const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_DROPPED_FILE_BYTES,
  MAX_AUDIO_BYTES,
  MAX_AUDIO_SECONDS,
  BLOCKED_OPEN_EXTS,
  ALLOWED_AUDIO_MIMES,
  VALID_AVATAR_STATES
} = require('../lib/constants.js');
const {
  FILE_MAGIC_V1,
  deriveFileKeyV1,
  encryptFileBuffer,
  decryptFileBuffer
} = require('../lib/e2ee-files.js');

test('Constants: extensões perigosas obrigatórias estão bloqueadas e limites são coerentes', () => {
  const mustBlock = [
    '.url', '.iso', '.img', '.msix', '.appx', '.jar', '.hta', '.scr',
    '.cpl', '.reg', '.vbs', '.js', '.jse', '.wsf', '.wsh', '.ps1',
    '.bat', '.cmd', '.com', '.msi', '.exe'
  ];
  for (const ext of mustBlock) {
    assert.equal(BLOCKED_OPEN_EXTS.has(ext), true, `Esperava ${ext} em BLOCKED_OPEN_EXTS`);
  }
  assert.equal(MAX_DROPPED_FILE_BYTES, 100 * 1024 * 1024);
  assert.equal(MAX_AUDIO_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_AUDIO_SECONDS, 90);
  assert.equal(ALLOWED_AUDIO_MIMES.has('audio/webm'), true);
  assert.equal(VALID_AVATAR_STATES.has('working'), true);
});

test('lib/e2ee-files: módulo extraído cifra, decifra e rejeita chave errada', () => {
  const k1 = deriveFileKeyV1('segredo-teste-fase4-a');
  const k2 = deriveFileKeyV1('segredo-teste-fase4-b');
  const plain = Buffer.from('Relatório confidencial da Fase 4', 'utf8');

  const enc = encryptFileBuffer(plain, k1);
  assert.equal(enc.subarray(0, 6).equals(FILE_MAGIC_V1), true);
  assert.equal(enc.includes(plain), false);

  const dec = decryptFileBuffer(enc, k1);
  assert.equal(dec.encrypted, true);
  assert.equal(dec.data.equals(plain), true);

  assert.throws(() => decryptFileBuffer(enc, k2));
});
