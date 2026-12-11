'use strict';

const crypto = require('node:crypto');

const FILE_MAGIC_V1 = Buffer.from('MUSEF1', 'utf8');

function deriveFileKeyV1(secret) {
  if (!secret) return null;
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(String(secret), 'utf8'),
      Buffer.from('muse-file-salt-v1', 'utf8'),
      Buffer.from('muse-file-aes256gcm', 'utf8'),
      32
    )
  );
}

function encryptFileBuffer(plainBuf, fileKey) {
  if (!Buffer.isBuffer(plainBuf)) throw new Error('Expected Buffer for file encryption');
  if (!fileKey || fileKey.length !== 32) throw new Error('Invalid file E2EE key');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', fileKey, iv);
  const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([FILE_MAGIC_V1, iv, tag, enc]);
}

function decryptFileBuffer(rawBuf, fileKey) {
  if (!Buffer.isBuffer(rawBuf)) throw new Error('Expected Buffer for file decryption');
  if (rawBuf.length < 6 || !rawBuf.subarray(0, 6).equals(FILE_MAGIC_V1)) {
    // Arquivo legado em texto plano já existente no bucket
    return { data: rawBuf, encrypted: false };
  }
  if (!fileKey || fileKey.length !== 32) throw new Error('Chave E2EE indisponível para decifrar arquivo.');
  if (rawBuf.length < 34) throw new Error('Arquivo cifrado corrompido ou truncado.');
  const iv = rawBuf.subarray(6, 18);
  const tag = rawBuf.subarray(18, 34);
  const ciphertext = rawBuf.subarray(34);
  const decipher = crypto.createDecipheriv('aes-256-gcm', fileKey, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return { data: plain, encrypted: true };
}

module.exports = {
  FILE_MAGIC_V1,
  deriveFileKeyV1,
  encryptFileBuffer,
  decryptFileBuffer
};
