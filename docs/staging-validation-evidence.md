# Evidência Versionada de Validação em Staging — Muse Central Mobile/PWA

> **Sem segredos:** nenhum token, senha, chave E2EE, secret OAuth ou dado pessoal consta neste registro.

## 1. Identificação do Ambiente e Artefatos

| Campo | Valor |
|---|---|
| **Branch** | `feat/mobile-pwa-central` |
| **Commit base auditado** | `d08f663` (correções P0/P1 aplicadas na sequência) |
| **Projeto Supabase (descartável)** | `muse-staging-test` (`ref: gzihhrnebuzvsbicqnyf`) — **produção (`uvhcjjyphvcnprxxvwih`) intocada** |
| **Timestamp da execução** | `2026-12-21T17:58:00Z` (`2026-12-21 14:58 BRT`) |
| **SHA-256 `supabase/migrations/20261221_mobile_pwa_central.sql`** | `45FDAB57CA09F6E028758E151AD87EF6F812CD436159D4AF3C45CDF51590411E` |
| **SHA-256 `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql`** | `0372BD4AEE60522A90A7198ACE7B4F4AF93F7574BC74B4FC1C8C987116FDA93C` |
| **SHA-256 `supabase/tests/pwa_rls_validation.sql`** | `74FD3EE432F3E52248FFD03E016DEEEA0046F8ED02956DBB00B885C897B0711D` |

## 2. Resultado — Validação RLS / RPC / Lease / Alvos (`pwa_rls_validation.sql`)

- **Saída obtida:** `ERROR: P0001: PWA_STAGING_RLS_ALL_PASSED` (transação abortada ao final propositalmente, **zero resíduo**).
- **Cobertura provada em execução real no Postgres de staging:**
  - `anon`: bloqueado em `devices`, `project_status_snapshots`, `push_subscriptions`, `hub_submit_command`, `hub_publish_project_status`.
  - `authenticated`: bloqueado em escrita direta em `devices`, `project_status_snapshots`, leitura direta em `push_subscriptions` e chamada direta a `hub_publish_project_status`.
  - `hub_register_device`: rejeita promoção `mobile/pwa -> desktop`, rejeita `desktop` com `platform=ios` e rejeita `e2ee_check_enc` em texto puro.
  - `hub_submit_command`: rejeita `pwa.request_revision` direto, falha fechado com 0 desktops (`deviceOffline`), rejeita alvos `stale`/`mobile`/`cross-user`, exige seleção explícita com >1 desktop (`multipleDesktops`), valida regex RFC 4648 canônica `e2ee:v2`.
  - `hub_claim_command` / `hub_renew_command_lease` / `hub_finish_command`: renovação de lease apenas pelo desktop dono; `finish('completed')` bloqueado com lease expirado; `finish('unknown')` tratável com `leaseExpired: true`; `finish` idempotente (`idempotent: true`) em retry; reclaim seguro (`reclaimed: true`) apenas para tools idempotentes não-sensíveis com lease expirado.
  - `hub_request_approval_revision`: sem fallback silencioso quando desktop original está offline; sucesso atômico quando original retorna online.
  - Isolamento cross-user B: 0 linhas visíveis e decisões/finalizações em registros de A negadas.

## 3. Resultado — Ensaio Transacional do Rollback (`BEGIN; ... ROLLBACK;`)

- **Script:** `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` (sem `BEGIN`/`COMMIT` internos).
- **Saída obtida:**
  ```json
  {
    "rollbackDryRun": "ROLLBACK_DRY_RUN_PASSED",
    "stillHasHubRegisterDevice": true,
    "stillHasHubRenewLease": true,
    "stillHasE2eeCheckCol": true
  }
  ```
- **Comprovação:** `hub_submit_command`, `hub_claim_command(3)` e `hub_finish_command(6)` executaram com sucesso dentro do ensaio pós-rollback e, após `ROLLBACK`, o staging permaneceu 100% intacto com a `20261221`.

## 4. Resultado — Fluxo E2E PWA + Desktop

- **Coberto e provado em automação (`test/mobile-pwa-central.test.js`):**
  - Pin fail-closed de `env-config.js` (host desconhecido ou `env-config` ausente bloqueia login e nunca cai para produção).
  - Bootstrap E2EE via `devices.e2ee_check_enc` (sem amostra continua recusando).
  - Seletor de desktop quando há múltiplos online (`p_target_device_id` explícito).
  - Aprovação informada: rejeita `summary_enc` plaintext em modo cloud, valida `params_hash` dos parâmetros decifrados, preserva destinatários sem scrub silencioso e sem truncamento.
  - Executor desktop (`LocalDeviceAgent` → `CommandEngine` → `SupabaseHubProvider`): passa `p_device_id` em `claim`/`finish`, renova lease, compatibilidade bidirecional contra banco pré-`20261221` e `20261221`, deduplica tarefa local por `commandId`.
- **Pendente de ambiente externo (não simulado):** teste manual em navegador mobile HTTPS real após publicação do build estático em host HTTPS de staging (nenhum deploy/hospedagem foi executado nesta etapa).
