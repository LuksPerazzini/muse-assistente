const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let mockInstalled = false;
let encryptionAvailable = true;

function installElectronMock() {
  if (mockInstalled) return;
  mockInstalled = true;
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        safeStorage: {
          isEncryptionAvailable: () => encryptionAvailable,
          encryptString: (plain) => Buffer.from(`MOCK_DPAPI:${String(plain)}`, 'utf8'),
          decryptString: (buf) => {
            const str = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
            if (!str.startsWith('MOCK_DPAPI:')) {
              throw new Error('Invalid mock DPAPI payload');
            }
            return str.slice('MOCK_DPAPI:'.length);
          }
        }
      };
    }
    return origLoad.apply(this, arguments);
  };
}

function setEncryptionAvailable(val) {
  encryptionAvailable = Boolean(val);
}

function makeTempDir(prefix = 'muse-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

module.exports = {
  installElectronMock,
  setEncryptionAvailable,
  makeTempDir,
  cleanupTempDir
};
