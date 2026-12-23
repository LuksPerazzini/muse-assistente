'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SupabaseHubProvider, isMissingTableError } = require('../lib/supabase-hub-provider.js');

function makeFakeSync(supabaseMock, instanceTag = 'a') {
  let seq = 0;
  return {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    e2eeKey: Buffer.alloc(32, 7),
    supabase: supabaseMock,
    _encrypt(txt) {
      seq += 1;
      const iv = 'AAAAAAAAAAAAAAAA';
      const ct = Buffer.from(`${txt}#${instanceTag}#${seq}`).toString('base64').padEnd(24, 'A');
      return `e2ee:v2:${iv}:${ct}`;
    },
    _decrypt(raw) {
      return String(raw || '');
    }
  };
}

test('Tarefa 4 (Desktop novo + Banco antigo): PGRST204/42703/PGRST202 degradam limpo sem falso sucesso e sem escrita insegura', async () => {
  // 1) isMissingTableError cobre tabela, função e coluna ausente (PGRST204 / 42703)
  assert.equal(isMissingTableError({ code: 'PGRST204', message: "Could not find the 'e2ee_check_enc' column of 'devices' in the schema cache" }), true);
  assert.equal(isMissingTableError({ code: '42703', message: 'column "e2ee_check_enc" does not exist' }), true);
  assert.equal(isMissingTableError({ code: 'PGRST202', message: 'Could not find the function public.hub_register_device' }), true);
  assert.equal(isMissingTableError({ code: '42501', message: 'permission denied for table devices' }), false);

  // 2) Cenário A: coluna e2ee_check_enc ausente (PGRST204) na consulta prévia -> fallback seguro para upsert legado em devices
  const upsertPayloads = [];
  const rpcCalls = [];
  const oldDbSupabase = {
    from(table) {
      assert.equal(table, 'devices', 'fallback nunca deve tocar commands/approvals/audit_log');
      return {
        select(cols) {
          return {
            eq() { return this; },
            async maybeSingle() {
              if (cols === 'e2ee_check_enc') {
                return { data: null, error: { code: 'PGRST204', message: "Could not find the 'e2ee_check_enc' column of 'devices' in the schema cache" } };
              }
              return { data: null, error: null };
            }
          };
        },
        upsert(payload) {
          upsertPayloads.push(payload);
          return {
            select() {
              return {
                async single() {
                  return { data: { id: 'dev-old-1', ...payload }, error: null };
                }
              };
            }
          };
        }
      };
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name === 'hub_claim_command' && Object.prototype.hasOwnProperty.call(args, 'p_device_id')) {
        return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.hub_claim_command(p_channel, p_command_id, p_device_id, p_expected_params_hash)' } };
      }
      if (name === 'hub_claim_command') {
        return { data: { ok: true, lease: 'lease-old-1', command: { id: args.p_command_id, status: 'running' } }, error: null };
      }
      if (name === 'hub_finish_command' && Object.prototype.hasOwnProperty.call(args, 'p_device_id')) {
        return { data: null, error: { code: '42883', message: 'function public.hub_finish_command does not exist' } };
      }
      if (name === 'hub_finish_command') {
        return { data: { ok: true, command: { id: args.p_command_id, status: args.p_status } }, error: null };
      }
      if (name === 'hub_renew_command_lease') {
        return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.hub_renew_command_lease' } };
      }
      return { data: null, error: { code: 'PGRST202', message: `function ${name} does not exist` } };
    }
  };

  const provider = new SupabaseHubProvider(makeFakeSync(oldDbSupabase));
  const reg = await provider.registerDevice({ deviceKey: 'pc-lucas-01', name: 'PC Lucas', platform: 'win32' });
  assert.equal(reg.ok, true);
  assert.equal(reg.legacyCompat, true);
  assert.equal(reg.e2eeSeedUnavailable, true);
  assert.equal(provider.schemaPending, true);
  assert.equal(upsertPayloads.length, 1);
  assert.equal('e2ee_check_enc' in upsertPayloads[0], false, 'upsert legado não envia e2ee_check_enc');
  assert.equal('device_type' in upsertPayloads[0], false, 'upsert legado não envia device_type');

  // claim(4)->claim(3), finish(7)->finish(6), renew fail-closed
  const cl = await provider.claimCommand('cmd-1', { channel: 'desktop', expectedParamsHash: 'a'.repeat(64), deviceId: 'dev-old-1' });
  assert.equal(cl.ok, true);
  assert.equal(cl.lease, 'lease-old-1');

  const rn = await provider.renewCommandLease('cmd-1', 'lease-old-1', { channel: 'desktop', deviceId: 'dev-old-1' });
  assert.equal(rn.ok, false);
  assert.equal(rn.schemaPending, true, 'renew ausente nunca devolve ok falso');

  const fn = await provider.finishCommand('cmd-1', 'lease-old-1', { status: 'completed', channel: 'desktop', deviceId: 'dev-old-1' });
  assert.equal(fn.ok, true);

  // Escritas diretas inseguras em commands/approvals/audit_log continuam 100% bloqueadas mesmo em schemaPending
  assert.equal((await provider.updateCommand()).ok, false);
  assert.equal((await provider.createApproval()).ok, false);
  assert.equal((await provider.updateApproval()).ok, false);
  assert.equal((await provider.appendAudit()).ok, false);

  // 3) Cenário B: se o fallback em devices também falhar (ex.: 42501 permission denied), retorna ok:false (sem falso sucesso)
  const deniedSupabase = {
    from() {
      return {
        select() {
          return {
            eq() { return this; },
            async maybeSingle() { return { data: null, error: { code: '42703', message: 'column e2ee_check_enc does not exist' } }; }
          };
        },
        upsert() {
          return {
            select() {
              return {
                async single() { return { data: null, error: { code: '42501', message: 'permission denied for table devices' } }; }
              };
            }
          };
        }
      };
    },
    async rpc() {
      return { data: null, error: { code: 'PGRST202', message: 'Could not find function' } };
    }
  };
  const deniedProvider = new SupabaseHubProvider(makeFakeSync(deniedSupabase));
  const deniedReg = await deniedProvider.registerDevice({ deviceKey: 'pc-denied', name: 'PC Denied', platform: 'win32' });
  assert.equal(deniedReg.ok, false, 'se fallback em devices falhar com 42501, nunca devolve ok:true');
  assert.match(deniedReg.error, /permission denied/i);
});

test('Tarefa 4 (Corrida concorrente de primeiro registro device_key + seed divergente): exatamente 1 vence e o perdedor recebe seedConflict explícito', async () => {
  // Simula a semântica exata de hub_register_device (INSERT ON CONFLICT DO NOTHING + SELECT FOR UPDATE)
  // sob 2 chamadas concorrentes para o mesmo device_key novo com seeds distintos.
  const devicesTable = new Map();
  let insertYieldCount = 0;

  const raceSupabase = {
    from() {
      return {
        select() {
          return {
            eq() { return this; },
            async maybeSingle() {
              // Ambos consultam antes do primeiro INSERT existir -> ambos enviam seus próprios seeds!
              await new Promise((r) => setTimeout(r, 5));
              return { data: null, error: null };
            }
          };
        }
      };
    },
    async rpc(name, args) {
      assert.equal(name, 'hub_register_device');
      // Simula atraso assíncrono antes da seção crítica atômica do Postgres
      insertYieldCount += 1;
      await new Promise((r) => setTimeout(r, insertYieldCount === 1 ? 10 : 10));

      const key = args.p_device_key;
      if (!devicesTable.has(key)) {
        const row = {
          id: 'dev-race-winner',
          device_key: key,
          name: args.p_name,
          platform: args.p_platform,
          device_type: args.p_device_type,
          e2ee_check_enc: args.p_e2ee_check_enc || ''
        };
        devicesTable.set(key, row);
        return { data: { ok: true, created: true, device: row }, error: null };
      }

      const existing = devicesTable.get(key);
      if (existing.device_type !== args.p_device_type) {
        return { data: { ok: false, conflict: true, error: 'Não é permitido alterar device_type após o registro inicial.' }, error: null };
      }
      if (existing.platform !== args.p_platform) {
        return { data: { ok: false, conflict: true, error: 'Não é permitido alterar platform após o registro inicial.' }, error: null };
      }
      if (existing.e2ee_check_enc && args.p_e2ee_check_enc && args.p_e2ee_check_enc !== existing.e2ee_check_enc) {
        return {
          data: {
            ok: false,
            conflict: true,
            seedConflict: true,
            error: 'e2ee_check_enc já definido (write-once); tentativa de sobrescrever com seed divergente recusada.'
          },
          error: null
        };
      }
      return { data: { ok: true, created: false, device: existing }, error: null };
    }
  };

  const p1 = new SupabaseHubProvider(makeFakeSync(raceSupabase, 'p1'));
  const p2 = new SupabaseHubProvider(makeFakeSync(raceSupabase, 'p2'));

  const [r1, r2] = await Promise.all([
    p1.registerDevice({ deviceKey: 'pc-race-01', name: 'PC A', platform: 'win32' }),
    p2.registerDevice({ deviceKey: 'pc-race-01', name: 'PC B', platform: 'win32' })
  ]);

  const winners = [r1, r2].filter((r) => r.ok === true);
  const losers = [r1, r2].filter((r) => r.ok === false);
  assert.equal(winners.length, 1, 'exatamente 1 concorrente vence o primeiro registro');
  assert.equal(winners[0].created, true);
  assert.equal(losers.length, 1, 'perdedor com seed divergente deve receber erro explícito, não ok falso');
  assert.equal(losers[0].conflict, true);
  assert.equal(losers[0].seedConflict, true);

  // Reinício legítimo após registro: consulta encontra e2ee_check_enc existente -> envia p_e2ee_check_enc=null -> ok:true preservando seed
  const restartSupabase = {
    from() {
      return {
        select() {
          return {
            eq() { return this; },
            async maybeSingle() {
              return { data: { e2ee_check_enc: winners[0].device.e2ee_check_enc }, error: null };
            }
          };
        }
      };
    },
    rpc: raceSupabase.rpc
  };
  const pRestart = new SupabaseHubProvider(makeFakeSync(restartSupabase));
  const rRestart = await pRestart.registerDevice({ deviceKey: 'pc-race-01', name: 'PC A', platform: 'win32' });
  assert.equal(rRestart.ok, true, 'reinício legítimo preservando seed existente deve suceder');
  assert.equal(rRestart.created, false);
  assert.equal(rRestart.device.e2ee_check_enc, winners[0].device.e2ee_check_enc);
});

test('Tarefa 4 (Contrato SQL + Rollout/Rollback docs): ON CONFLICT DO NOTHING race-safe, seedConflict explícito e runbook completo', () => {
  const mig = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261221_mobile_pwa_central.sql'), 'utf8');
  const rb = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'rollbacks', '20261221_mobile_pwa_central.rollback.sql'), 'utf8');
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'mobile-pwa-rollout-rollback.md'), 'utf8');

  // Race-safe first registration & explicit seedConflict
  assert.match(mig, /ON CONFLICT \(user_id, device_key\) DO NOTHING/);
  assert.match(mig, /'seedConflict', true/);
  assert.match(mig, /tentativa de sobrescrever com seed divergente recusada/);

  // Rollback sem BEGIN/COMMIT internos para ensaio transacional e aplicação controlada
  assert.doesNotMatch(rb, /^\s*BEGIN\s*;/m);
  assert.doesNotMatch(rb, /^\s*COMMIT\s*;/m);

  // Documentação de rollout e rollback completa
  assert.match(doc, /Desktop novo DEVE ser atualizado ANTES da migration/i);
  assert.match(doc, /Backup cifrado portável/i);
  assert.match(doc, /Sinais de Falha/i);
  assert.match(doc, /Rollback do App Desktop/i);
});
