'use strict';

/**
 * Runner local isolado de desktop para testes em staging descartável (muse-staging-test / gzihhrnebuzvsbicqnyf).
 * - NUNCA aponta para produção (uvhcjjyphvcnprxxvwih bloqueada por assertStagingSupabaseUrl).
 * - NUNCA instancia LocalDeviceAgent nem registra handlers reais de arquivo/busca/status/Outlook.
 * - Allowlist fechada SOMENTE para tools sintéticas seguras + pwa.instruction / pwa.request_revision.
 * - NUNCA grava senha ou frase E2EE em disco/log e NÃO aplica trim silencioso nem vaza comprimento na máscara.
 */

const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { createClient } = require('@supabase/supabase-js');
const {
  STAGING_SUPABASE_URL,
  STAGING_SUPABASE_PUBLISHABLE_KEY,
  resolveDeviceKey,
  assertStagingSupabaseUrl,
  assertStagingPublishableKey,
  validateStagingPassphrase,
  buildSyntheticStagingApprovals
} = require('../lib/staging-profile.js');
const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');
const { CommandEngine } = require('../lib/command-engine.js');

const STAGING_SYNTHETIC_TOOLS = new Set([
  'device.open_outlook_draft',
  'gcal.create_event',
  'tasks.delegate'
]);

const STAGING_ALLOWED_TOOLS = new Set([
  'pwa.instruction',
  'pwa.request_revision',
  ...STAGING_SYNTHETIC_TOOLS
]);

function deriveE2eeKeyV2(secret) {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(String(secret), 'utf8'),
      Buffer.from('muse-e2ee-salt-v2', 'utf8'),
      Buffer.from('muse-e2ee-aes256gcm', 'utf8'),
      32
    )
  );
}

function encryptV2(text, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `e2ee:v2:${iv.toString('base64')}:${Buffer.concat([ct, tag]).toString('base64')}`;
}

function decryptV2(raw, key) {
  const str = String(raw || '');
  if (!str.startsWith('e2ee:v2:')) return str;
  const parts = str.split(':');
  if (parts.length !== 4) throw new Error('Envelope e2ee:v2 inválido.');
  const iv = Buffer.from(parts[2], 'base64');
  const combined = Buffer.from(parts[3], 'base64');
  const tag = combined.subarray(combined.length - 16);
  const ct = combined.subarray(0, combined.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/**
 * Monta o runtime do runner de staging SEM LocalDeviceAgent:
 * - Zero handlers reais de arquivo/busca/status/Outlook.
 * - Allowlist fechada: apenas pwa.instruction, pwa.request_revision e as 3 tools sintéticas seguras.
 */
function createStagingRunnerRuntime({ provider, engine, deviceKey, deviceName, onLog = () => {}, now = () => Date.now() }) {
  const logs = [];
  const log = (msg) => {
    logs.push(msg);
    onLog(msg);
  };

  let deviceId = null;
  const loggedDisallowedIds = new Set();

  for (const syntheticTool of STAGING_SYNTHETIC_TOOLS) {
    engine.registerHandler(syntheticTool, async (params) => {
      log(`[STAGING] ✅ Handler sintético executado (${syntheticTool}) — sem efeito externo real.`);
      return { ok: true, simulated: true, tool: syntheticTool, receivedKeys: Object.keys(params || {}) };
    });
  }

  engine.registerHandler('pwa.instruction', async (params) => {
    const len = String((params && params.instruction) || '').length;
    log(`[STAGING] 📩 Instrução remota recebida e executada pelo desktop staging (${len} chars).`);
    return { ok: true, kind: 'instruction', simulated: true, executedAt: new Date(now()).toISOString() };
  });

  engine.registerHandler('pwa.request_revision', async (params) => {
    const approvalId = String((params && params.approvalId) || '').slice(0, 8);
    const noteLen = String((params && params.note) || '').length;
    log(`[STAGING] 📝 Pedido de correção recebido do PWA (approvalId=${approvalId}..., nota=${noteLen} chars).`);
    return { ok: true, kind: 'revision', simulated: true, acknowledgedAt: new Date(now()).toISOString() };
  });

  async function register() {
    const res = await provider.registerDevice({
      deviceKey,
      name: deviceName,
      platform: os.platform(),
      deviceType: 'desktop',
      capabilities: Array.from(STAGING_ALLOWED_TOOLS)
    });
    if (res && res.ok && res.device && res.device.id) {
      deviceId = res.device.id;
    }
    return res;
  }

  async function seedApprovals({ runTag } = {}) {
    const tag = runTag || new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
    const synthetics = buildSyntheticStagingApprovals({ targetDeviceId: deviceId, runTag: tag });
    const results = [];
    for (const item of synthetics) {
      const res = await engine.submitCommand(item);
      results.push({ item, res });
      if (res.ok) {
        log(`[STAGING] 📋 ${item.label}: ${res.deduplicated ? 'já existente' : 'criada'} (commandId=${res.command.id}).`);
      } else {
        log(`[STAGING] ⚠️ ${item.label} falhou: ${res.error}`);
      }
    }
    return results;
  }

  async function pollAndExecute() {
    if (!deviceId) return { ok: false, processed: 0, skippedDisallowed: 0, error: 'Desktop staging não registrado.' };
    const [pending, approved, running] = await Promise.all([
      provider.listCommands({ status: 'pending', limit: 20 }),
      provider.listCommands({ status: 'approved', limit: 20 }),
      provider.listCommands({ status: 'running', limit: 20 })
    ]);
    const nowMs = now();
    const expiredRunning = (running || []).filter((c) => c && c.leaseExpiresAt && Date.parse(c.leaseExpiresAt) <= nowMs);
    const candidates = [...(approved || []), ...(pending || []), ...expiredRunning];
    let processed = 0;
    let skippedDisallowed = 0;

    for (const cmd of candidates) {
      if (!cmd || !cmd.id) continue;
      if (cmd.targetDeviceId && cmd.targetDeviceId !== deviceId) continue;
      // Contrato de alvo: pwa.instruction e pwa.request_revision EXIGEM targetDeviceId explícito igual a este desktop
      if (!cmd.targetDeviceId && (cmd.tool === 'pwa.instruction' || cmd.tool === 'pwa.request_revision')) {
        skippedDisallowed += 1;
        if (!loggedDisallowedIds.has(cmd.id)) {
          loggedDisallowedIds.add(cmd.id);
          log(`[STAGING] 🛡️ Comando PWA sem targetDeviceId recusado conforme contrato (${cmd.tool}).`);
        }
        continue;
      }
      if (!STAGING_ALLOWED_TOOLS.has(cmd.tool)) {
        skippedDisallowed += 1;
        if (!loggedDisallowedIds.has(cmd.id)) {
          loggedDisallowedIds.add(cmd.id);
          log(`[STAGING] 🛡️ Ferramenta fora da allowlist de staging ignorada (${cmd.tool}).`);
        }
        continue;
      }
      await engine.executeCommand(cmd.id, { channel: 'desktop', deviceId });
      processed += 1;
    }
    return { ok: true, processed, skippedDisallowed };
  }

  return {
    get deviceId() { return deviceId; },
    allowedTools: STAGING_ALLOWED_TOOLS,
    logs,
    register,
    seedApprovals,
    pollAndExecute
  };
}

/**
 * Prompt interativo local:
 * - Para campos ocultos (senha/frase E2EE): NÃO aplica trim silencioso e NÃO ecoa '*' por caractere (não vaza comprimento).
 */
function askPrompt(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (!hidden) {
      rl.question(question, (ans) => {
        rl.close();
        resolve(String(ans || '').trim());
      });
      return;
    }
    let promptPrinted = false;
    rl._writeToOutput = function _writeToOutput(str) {
      if (!promptPrinted && str.startsWith(question)) {
        promptPrinted = true;
        process.stdout.write(question);
      } else if (str === '\r\n' || str === '\n' || str === '\r') {
        process.stdout.write('\n');
      }
      // Silencioso para cada caractere digitado (como sudo): não vaza comprimento nem conteúdo
    };
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans || '').replace(/[\r\n]+$/, ''));
    });
  });
}

async function main() {
  const urlCheck = assertStagingSupabaseUrl(STAGING_SUPABASE_URL);
  if (!urlCheck.ok) {
    console.error(`[STAGING] Bloqueado: ${urlCheck.error}`);
    process.exit(1);
  }
  const keyCheck = assertStagingPublishableKey(STAGING_SUPABASE_PUBLISHABLE_KEY);
  if (!keyCheck.ok) {
    console.error(`[STAGING] Bloqueado: ${keyCheck.error}`);
    process.exit(1);
  }

  console.log('=== Muse Desktop Staging Runner (Isolado da Produção) ===');
  console.log(`Projeto staging: ${urlCheck.url} (produção intocada)`);
  console.log('AVISO: nunca use credenciais, frase E2EE ou contas reais de produção neste ambiente.');
  console.log('Suas entradas ocultas ficam SOMENTE em memória e não exibem asteriscos (sem vazamento de tamanho).\n');

  const email = await askPrompt('E-mail do usuário de teste (staging): ');
  const password = await askPrompt('Senha do usuário de teste (staging — entrada oculta): ', { hidden: true });
  const e2eeSecret = await askPrompt('Frase E2EE de teste (mín. 12 chars — entrada oculta): ', { hidden: true });

  if (!email || !password) {
    console.error('[STAGING] E-mail e senha de teste são obrigatórios.');
    process.exit(1);
  }
  const passCheck = validateStagingPassphrase(e2eeSecret);
  if (!passCheck.ok) {
    console.error(`[STAGING] ${passCheck.error}`);
    process.exit(1);
  }

  const supabase = createClient(urlCheck.url, keyCheck.key, {
    auth: { persistSession: false, autoRefreshToken: true }
  });

  const signIn = await supabase.auth.signInWithPassword({ email, password });
  if (signIn.error || !signIn.data || !signIn.data.user) {
    console.error('[STAGING] Falha no login de staging:', (signIn.error && signIn.error.message) || 'credenciais inválidas');
    process.exit(1);
  }

  const e2eeKey = deriveE2eeKeyV2(e2eeSecret);
  const fakeSync = {
    supabase,
    user: signIn.data.user,
    e2eeKey,
    _encrypt: (txt) => encryptV2(txt, e2eeKey),
    _decrypt: (raw) => decryptV2(raw, e2eeKey)
  };

  const provider = new SupabaseHubProvider(fakeSync);
  const engine = new CommandEngine(provider);

  const rawKey = `${os.hostname()}|${os.platform()}|${os.arch()}`;
  const baseKey = `pc_${crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex').slice(0, 16)}`;
  const stagingDeviceKey = resolveDeviceKey(baseKey, { isStaging: true });

  const runtime = createStagingRunnerRuntime({
    provider,
    engine,
    deviceKey: stagingDeviceKey,
    deviceName: `PC Staging (${os.hostname()})`,
    onLog: (m) => console.log(m)
  });

  const reg = await runtime.register();
  if (!reg || !reg.ok) {
    console.error('[STAGING] Falha ao registrar desktop de staging:', (reg && reg.error) || 'erro desconhecido');
    process.exit(1);
  }
  console.log(`[STAGING] 🟢 Desktop registrado online (device_key=${stagingDeviceKey}, id=${runtime.deviceId}, e2ee_check_enc publicado).`);

  await runtime.seedApprovals();
  console.log('\n[STAGING] Aguardando comandos/aprovações do PWA em https://muse-assistente.pages.dev ... (Ctrl+C para encerrar)\n');

  const hbTimer = setInterval(async () => {
    const hb = await provider.heartbeat(stagingDeviceKey);
    if (!hb.ok) console.warn('[STAGING] ⚠️ Heartbeat falhou:', hb.error);
  }, 30000);

  const pollTimer = setInterval(async () => {
    try {
      const r = await runtime.pollAndExecute();
      if (r && r.processed > 0) {
        console.log(`[STAGING] 🔄 Polling processou ${r.processed} comando(s).`);
      }
    } catch (err) {
      console.warn('[STAGING] ⚠️ Erro no polling:', err.message);
    }
  }, 4000);

  const shutdown = async () => {
    clearInterval(hbTimer);
    clearInterval(pollTimer);
    console.log('\n[STAGING] Marcando desktop de staging como offline...');
    await provider.markDeviceOffline(stagingDeviceKey).catch(() => {});
    await supabase.auth.signOut().catch(() => {});
    console.log('[STAGING] Encerrado com segurança.');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[STAGING] Erro inesperado:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  STAGING_SYNTHETIC_TOOLS,
  STAGING_ALLOWED_TOOLS,
  createStagingRunnerRuntime,
  deriveE2eeKeyV2,
  encryptV2,
  decryptV2
};
