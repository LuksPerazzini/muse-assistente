'use strict';

/**
 * Runner local isolado de desktop para testes em staging descartável (muse-staging-test / gzihhrnebuzvsbicqnyf).
 * - NUNCA aponta para produção (uvhcjjyphvcnprxxvwih bloqueada por assertStagingSupabaseUrl).
 * - NUNCA armazena senha ou frase E2EE em disco, Git ou log; solicita localmente no terminal (entrada mascarada).
 * - Publica e2ee_check_enc write-once via hub_register_device, mantém heartbeat, cria 3 aprovações sintéticas
 *   seguras (sem efeito externo real) e executa pwa.instruction / pwa.request_revision recebidas do celular.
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
  buildSyntheticStagingApprovals
} = require('../lib/staging-profile.js');
const { SupabaseHubProvider } = require('../lib/supabase-hub-provider.js');
const { CommandEngine } = require('../lib/command-engine.js');
const { LocalDeviceAgent } = require('../lib/local-agent.js');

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
    rl._writeToOutput = function _writeToOutput(str) {
      if (str.startsWith(question)) {
        process.stdout.write(question);
      } else if (str === '\r\n' || str === '\n' || str === '\r') {
        process.stdout.write('\n');
      } else {
        process.stdout.write('*');
      }
    };
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans || '').trim());
    });
  });
}

async function main() {
  const urlCheck = assertStagingSupabaseUrl(STAGING_SUPABASE_URL);
  if (!urlCheck.ok) {
    console.error(`[STAGING] Bloqueado: ${urlCheck.error}`);
    process.exit(1);
  }

  console.log('=== Muse Desktop Staging Runner (Isolado da Produção) ===');
  console.log(`Projeto staging: ${urlCheck.url} (produção intocada)`);
  console.log('Suas credenciais e frase E2EE de teste ficam SOMENTE na memória deste processo.\n');

  const email = await askPrompt('E-mail do usuário de teste (staging): ');
  const password = await askPrompt('Senha do usuário de teste (staging): ', { hidden: true });
  const e2eeSecret = await askPrompt('Frase E2EE de teste (a mesma que você usará no PWA): ', { hidden: true });

  if (!email || !password || e2eeSecret.length < 4) {
    console.error('[STAGING] E-mail, senha e frase E2EE (mínimo 4 caracteres) são obrigatórios.');
    process.exit(1);
  }

  const supabase = createClient(urlCheck.url, STAGING_SUPABASE_PUBLISHABLE_KEY, {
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

  // Handlers sintéticos seguros (zero efeito externo real em staging)
  for (const syntheticTool of ['device.open_outlook_draft', 'gcal.create_event', 'tasks.delegate']) {
    engine.registerHandler(syntheticTool, async (params) => {
      console.log(`[STAGING] ✅ Handler sintético executado (${syntheticTool}) — sem efeito externo real.`);
      return { ok: true, simulated: true, tool: syntheticTool, receivedKeys: Object.keys(params || {}) };
    });
  }

  const rawKey = `${os.hostname()}|${os.platform()}|${os.arch()}`;
  const baseKey = `pc_${crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex').slice(0, 16)}`;
  const stagingDeviceKey = resolveDeviceKey(baseKey, { isStaging: true });

  const agent = new LocalDeviceAgent({
    deviceKey: stagingDeviceKey,
    deviceName: `PC Staging (${os.hostname()})`,
    provider,
    engine,
    onRemoteInstruction: async ({ kind, instruction, note, approvalId }) => {
      if (kind === 'revision') {
        console.log(`[STAGING] 📝 Pedido de correção recebido do PWA (approvalId=${String(approvalId || '').slice(0, 8)}..., nota=${String(note || '').length} chars).`);
        return { ok: true, kind: 'revision', acknowledgedAt: new Date().toISOString() };
      }
      console.log(`[STAGING] 📩 Instrução remota recebida e executada pelo desktop staging (${String(instruction || '').length} chars).`);
      return { ok: true, kind: 'instruction', executedAt: new Date().toISOString() };
    }
  });

  const reg = await agent.register();
  if (!reg.ok) {
    console.error('[STAGING] Falha ao registrar desktop de staging:', reg.error);
    process.exit(1);
  }
  console.log(`[STAGING] 🟢 Desktop registrado online (device_key=${stagingDeviceKey}, id=${agent.deviceId}, e2ee_check_enc publicado).`);

  // Cria 3 aprovações sintéticas seguras (idempotentes por runTag de hoje)
  const runTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const synthetics = buildSyntheticStagingApprovals({ targetDeviceId: agent.deviceId, runTag });
  for (const item of synthetics) {
    const res = await engine.submitCommand(item);
    if (res.ok) {
      console.log(`[STAGING] 📋 ${item.label}: ${res.deduplicated ? 'já existente' : 'criada'} (commandId=${res.command.id}).`);
    } else {
      console.warn(`[STAGING] ⚠️ ${item.label} falhou: ${res.error}`);
    }
  }

  console.log('\n[STAGING] Aguardando comandos/aprovações do PWA em https://muse-assistente.pages.dev ... (Ctrl+C para encerrar)\n');

  const hbTimer = setInterval(async () => {
    const hb = await provider.heartbeat(stagingDeviceKey);
    if (!hb.ok) console.warn('[STAGING] ⚠️ Heartbeat falhou:', hb.error);
  }, 30000);

  const pollTimer = setInterval(async () => {
    try {
      const r = await agent.pollAndExecute();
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

main().catch((err) => {
  console.error('[STAGING] Erro inesperado:', err && err.message ? err.message : err);
  process.exit(1);
});
