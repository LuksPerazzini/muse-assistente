'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Replica a função pura `classifyDeviceError` de pwa/app.js (T7-D) para testar a
// decisao de fallback quando o banco nao tem a coluna `trusted` (erro 400/PGRST204).
function classifyDeviceError(err) {
  if (!err) return false;
  const code = err.code || err.status || err.statusCode;
  const msg = String((err && err.message) || err || '');
  return code === 400 || code === 404 || code === 'PGRST204' || code === 'PGRST205'
    || /column .*does not exist|schema cache|not found/i.test(msg);
}

test('T7.1: erro 400 (coluna trusted ausente) -> true (faz fallback sem trusted)', () => {
  assert.equal(classifyDeviceError({ code: 400, message: 'column "trusted" does not exist' }), true);
});

test('T7.1: erro PGRST204 (schema cache, coluna ausente) -> true', () => {
  assert.equal(classifyDeviceError({ code: 'PGRST204', message: 'Could not find the column' }), true);
});

test('T7.1: erro 404 nao encontrado de coluna -> true', () => {
  assert.equal(classifyDeviceError({ status: 404, message: 'Not found' }), true);
});

test('T7.1: erro de rede/outro (nao e coluna ausente) -> false (propaga)', () => {
  assert.equal(classifyDeviceError({ code: 500, message: 'internal error' }), false);
  assert.equal(classifyDeviceError({ message: 'network failure' }), false);
  assert.equal(classifyDeviceError(null), false);
});
