# Muse Central Mobile/PWA — Arquitetura, Segurança e Runbook de Staging

> **Status:** Em validação na branch `feat/mobile-pwa-central`. **Não** mergeado na `main`, **não** aplicado em produção (`uvhcjjyphvcnprxxvwih`) e **não** conectado a contas reais.

## 1. Arquitetura & Fluxo Real

| Camada | Arquivo | Papel |
|---|---|---|
| Núcleo UMD (Node + Browser) | `lib/pwa-central.js` (sincronizado byte-a-byte em `pwa/pwa-core.js`) | E2EE v2 (`HKDF-SHA256` + `AES-256-GCM`), regex RFC 4648 canônica, `stableStringify` para `params_hash`, validação de config por host, filtro de voz e revisão atômica |
| Interface PWA | `pwa/index.html`, `pwa/app.js`, `pwa/styles.css`, `pwa/env-config.js`, `pwa/sw.js` | Login com pin de projeto por ambiente, desbloqueio E2EE exigindo prova contra registros cifrados, aprovação informada sem truncamento decisório, SW com atualização segura (sem `skipWaiting()` cego) |
| Executor Desktop | `lib/local-agent.js`, `lib/command-engine.js`, `lib/supabase-hub-provider.js`, `main.js` | Passa `deviceId` ponta a ponta (`local-agent` → `command-engine` → `supabase-hub-provider`) em `claim` e `finish`, recalcula `params_hash` antes/depois do claim e grava instruções/revisões remotas como tarefas + notificação local via `onRemoteInstruction` (fail-closed se não configurado) |
| Migration Aditiva | `supabase/migrations/20261221_mobile_pwa_central.sql` | Endurece `public.devices` (revoga escrita direta + RPCs `hub_register_device`/`hub_device_heartbeat`/`hub_mark_device_offline`), alvo fail-closed + multi-desktop explícito + revisão sem fallback silencioso, `claim`/`finish` fechados sem dispositivo e com checagem de `lease_expires_at` |
| Rollback Autossuficiente | `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` | Fora de `supabase/migrations/` para nunca ser auto-executado pelo CLI; reverte tabelas/colunas/policies e restaura integralmente as funções `20261214` (`hub_submit_command`, `hub_claim_command`, `hub_finish_command`) com grants |
| Validação RLS/RPC | `supabase/tests/pwa_rls_validation.sql` | Validação transacional (zero resíduo via `RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED'`) em staging descartável |

## 2. Limites e Escopo Honesto

- **Web Push remoto e publicação automática de status:** não estão implantados nesta branch. O card do PWA salva apenas preferências locais de silêncio/prioridade. `supabase/functions/pwa-push-sender/index.ts` é mantido apenas como rascunho type-checked no CI (não implantado).
- **Modelo de confiança JWT vs dispositivo:** revogar escrita direta em `public.devices` e exigir `hub_register_device` impede fabricação direta via REST e impede promoção de dispositivo `mobile`/`pwa` para `desktop`. Como ambos os clientes usam o JWT do mesmo usuário, a proteção completa contra **JWT roubado** continua dependendo de atestação criptográfica por chave de dispositivo protegida no PC (etapa futura).
- **Prova E2EE:** sem registros `e2ee:v2` existentes no hub, o PWA não libera a chave como validada (`unverifiedNoSamples: true`).

## 3. Janela Coordenada de Rollout e Rollback (Migration × Desktop)

### Compatibilidade Bidirecional
- **Desktop novo + Banco pré-`20261221` (20261214):** `SupabaseHubProvider` detecta `42883`/`PGRST202` nas novas RPCs (`hub_register_device`, `hub_device_heartbeat`, `hub_mark_device_offline`, `hub_claim_command(4)`, `hub_finish_command(7)`) e degrada de forma segura apenas para o caminho legado compatível (`devices` upsert/update + assinaturas 3/6 args com `p_expected_params_hash`), **nunca** reabrindo escrita direta em `commands`/`approvals`/`audit_log`.
- **Ordem obrigatória de rollout:**
  1. Atualizar o app Electron desktop (compatível com ambos os schemas).
  2. Aplicar `supabase/migrations/20261221_mobile_pwa_central.sql`.
  3. Publicar/habilitar o PWA com `pwa/env-config.js` configurado para o host exato.
- **Ordem obrigatória de rollback:**
  1. Ensaiar rollback sem alterar o banco: `BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; ROLLBACK;`.
  2. Aplicar rollback real: `BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; COMMIT;`.
  3. O desktop novo continua operando automaticamente contra as RPCs `20261214` restauradas; caso necessário, fazer rollback do binário desktop para a versão da tag anterior (`main` pré-merge).

## 4. Como Executar Validação em Staging Descartável

1. Aplicar `supabase/migrations/20261221_mobile_pwa_central.sql` **somente** em `muse-staging-test` (`gzihhrnebuzvsbicqnyf`).
2. Executar `supabase/tests/pwa_rls_validation.sql` com role administrativa — resultado esperado: `PWA_STAGING_RLS_ALL_PASSED` (zero resíduo).
3. Ensaiar `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` dentro de `BEGIN; ... ROLLBACK;` em staging (o arquivo não contém `BEGIN`/`COMMIT` internos).
4. Consultar evidência registrada em `docs/staging-validation-evidence.md`.
5. Nunca aplicar em produção (`uvhcjjyphvcnprxxvwih`) sem aprovação explícita do Lucas.
