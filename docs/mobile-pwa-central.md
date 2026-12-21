# Muse Central Mobile/PWA — Arquitetura, Segurança e Runbook de Staging

> **Status:** Em validação na branch `feat/mobile-pwa-central`. **Não** mergeado na `main`, **não** aplicado em produção (`uvhcjjyphvcnprxxvwih`) e **não** conectado a contas reais. Escopo e modelo de confiança congelados em `docs/mobile-pwa-scope-freeze.md`.

## 1. Arquitetura & Fluxo Real

| Camada | Arquivo | Papel |
|---|---|---|
| Núcleo UMD (Node + Browser) | `lib/pwa-central.js` (sincronizado byte-a-byte em `pwa/pwa-core.js`) | E2EE v2 (`HKDF-SHA256` + `AES-256-GCM`), regex RFC 4648 canônica, `stableStringify` para `params_hash`, validação de config por host, filtro de voz e revisão atômica |
| Interface PWA | `pwa/index.html`, `pwa/app.js`, `pwa/styles.css`, `pwa/env-config.js`, `pwa/sw.js` | Login com pin de projeto por ambiente, desbloqueio E2EE exigindo prova contra registros cifrados, aprovação informada sem truncamento decisório, SW com atualização segura (sem `skipWaiting()` cego) |
| Executor Desktop | `lib/local-agent.js`, `lib/command-engine.js`, `lib/supabase-hub-provider.js`, `main.js` | Passa `deviceId` ponta a ponta (`local-agent` → `command-engine` → `supabase-hub-provider`) em `claim` e `finish`, recalcula `params_hash` antes/depois do claim e grava instruções/revisões remotas como tarefas + notificação local via `onRemoteInstruction` (fail-closed se não configurado) |
| Migration Aditiva | `supabase/migrations/20261221_mobile_pwa_central.sql` | Endurece `public.devices` (revoga escrita direta + RPCs `hub_register_device`/`hub_device_heartbeat`/`hub_mark_device_offline`), alvo fail-closed + multi-desktop explícito + revisão sem fallback silencioso, `claim`/`finish` fechados sem dispositivo e com checagem de `lease_expires_at` |
| Rollback Autossuficiente | `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` | Fora de `supabase/migrations/` para nunca ser auto-executado pelo CLI; reverte tabelas/colunas/policies e restaura integralmente as funções `20261214` (`hub_submit_command`, `hub_claim_command`, `hub_finish_command`) com grants |
| Validação RLS/RPC | `supabase/tests/pwa_rls_validation.sql` | Validação transacional (zero resíduo via `RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED'`) em staging descartável |

## 2. Limites, Fronteira de Confiança e Escopo Honesto

- **Web Push remoto fora do MVP:** não está implementado nem ativo nesta branch. `supabase/functions/pwa-push-sender/index.ts` retorna HTTP `501` (`ok: false, notImplemented: true`, zero falso sucesso). O card do PWA salva apenas preferências locais de silêncio/prioridade.
- **Fronteira de confiança = JWT do usuário:** `public.devices` revoga escrita direta via REST, impede promoção `mobile/pwa -> desktop`, e mantém `platform` e `e2ee_check_enc` imutáveis após registro inicial. Ainda assim, como desktop e PWA autenticam com o JWT do mesmo usuário, **o JWT é a fronteira de confiança atual**: `e2ee_check_enc` serve apenas como bootstrap de UX para verificar a chave E2EE do próprio usuário e **não** impede um JWT roubado de registrar um novo `device_key`. Proteção contra sessão roubada exige atestação por chave criptográfica protegida no PC (etapa futura).
- **TTL (`expires_at`) vs Lease (`lease_expires_at`):** `expires_at` é o **prazo para claim/reclaim**, não um teto absoluto de execução para handlers longos; após o claim (`running`), a execução é mantida por `lease_expires_at` renovável via `hub_renew_command_lease`.
- **`InMemoryHubProvider`:** uso exclusivo para testes/dev, mantido em paridade de contrato com `20261221_mobile_pwa_central.sql` por `test/command-state-contract.test.js` (não substitui validação real em Postgres).
- **Hostnames exatos (`pwa/env-config.js`):** atualmente apenas `127.0.0.1` e `localhost` estão pinados (exclusivamente para o staging descartável `gzihhrnebuzvsbicqnyf`). Hosts HTTPS de staging e produção permanecem **pendentes** até Lucas criar e comprovar posse; qualquer outro host ou ausência de `env-config.js` falha fechado (`allowedProjectRefs: []`).

## 3. Matriz de Compatibilidade e Janela Coordenada (Migration × Desktop)

| Desktop \ Banco | Pré-`20261221` (`20261214`) | `20261221` (Nova) | Pós-Rollback (`20261214`) |
|---|---|---|---|
| **Desktop antigo** | OK (nativo) | Falha escrita direta em `devices` (esperado: atualizar desktop antes) | OK (validado em staging com `COMMIT`) |
| **Desktop novo** | OK (fallback seguro em `42883`/`PGRST202` para `devices` e 3/6 args) | OK (RPCs `hub_register_device`, `hub_claim_command(4)`, `hub_renew_command_lease`, `hub_finish_command(7)`) | OK (degrada automaticamente para 3/6 args) |

### Ordem Obrigatória de Rollout / Rollback
- **Rollout:** 1) Atualizar Electron desktop → 2) Aplicar `20261221_mobile_pwa_central.sql` → 3) Publicar PWA no host exato configurado em `pwa/env-config.js`.
- **Rollback:** 1) Ensaiar com `BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; ROLLBACK;` → 2) Aplicar com `BEGIN; ... COMMIT;` → 3) Desktop novo segue operando automaticamente ou pode retornar à tag anterior da `main`.

## 4. Como Executar Validação em Staging Descartável

1. Aplicar `supabase/migrations/20261221_mobile_pwa_central.sql` **somente** em `muse-staging-test` (`gzihhrnebuzvsbicqnyf`).
2. Executar `supabase/tests/pwa_rls_validation.sql` com role administrativa — resultado esperado: `PWA_STAGING_RLS_ALL_PASSED` (zero resíduo).
3. Ensaiar `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` dentro de `BEGIN; ... ROLLBACK;` em staging (o arquivo não contém `BEGIN`/`COMMIT` internos).
4. Consultar evidência registrada em `docs/staging-validation-evidence.md`.
5. Nunca aplicar em produção (`uvhcjjyphvcnprxxvwih`) sem aprovação explícita do Lucas.
