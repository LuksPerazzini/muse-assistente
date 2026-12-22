# Evidência Versionada de Validação em Staging — Muse Central Mobile/PWA

> **Sem segredos:** nenhum token, senha, chave E2EE, secret OAuth ou dado pessoal consta neste registro.

## 1. Identificação do Ambiente e Hashes Recomputáveis (Tarefa 4)

| Campo | Valor |
|---|---|
| **Branch** | `feat/mobile-pwa-central` |
| **Escopo validado** | Tarefas 0 → 4 (escopo congelado, estados de comando, aprovação informada fail-closed, device/E2EE na fronteira JWT, corrida `device_key`/`seedConflict`, matriz de compatibilidade `migration × desktop` e rollback real com `COMMIT`) |
| **Projeto Supabase (descartável)** | `muse-staging-test` (`ref: gzihhrnebuzvsbicqnyf`) — **produção (`uvhcjjyphvcnprxxvwih`) 100% intocada** |
| **Timestamp da execução** | `2026-12-22T13:38:00Z` (`2026-12-22 10:38 BRT`) |
| **SHA-256 `supabase/migrations/20261221_mobile_pwa_central.sql`** | `2149258103FCC67788F8068F6B1DCCA4E68E33A6A63925B11EEE26D5AA5F4179` |
| **SHA-256 `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql`** | `0D14296A8C0F142D1697B6D8F658DECB38A1388D4C50D6907C5619A7867DFA80` |
| **SHA-256 `supabase/tests/pwa_rls_validation.sql`** | `EFDB89709373BC114CEB902848E1F7A57E87307D10E07978231D966A098B9CC2` |

> Para recomputar os hashes localmente:
> `Get-FileHash -Algorithm SHA256 supabase/migrations/20261221_mobile_pwa_central.sql, supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql, supabase/tests/pwa_rls_validation.sql`

---

## 2. Matriz de Compatibilidade e Resultados Executados em `gzihhrnebuzvsbicqnyf`

1. **Rollback Real com `COMMIT` (`20261221_mobile_pwa_central.rollback.sql`):**
   - Executado dentro de `BEGIN; ... COMMIT;` em `gzihhrnebuzvsbicqnyf`.
   - Removeu tabelas/colunas/RPCs da `20261221` e restaurou `public.devices` (grants/policy pré-`20261221`) + `hub_submit_command(10)`, `hub_claim_command(3)` e `hub_finish_command(6)` da `20261214`, mantendo escrita direta em `commands`/`approvals`/`audit_log` bloqueada (`42501`).
2. **Smoke Pós-Rollback — Desktop Antigo + Banco Antigo & Desktop Novo + Banco Antigo:**
   - Saída: `ERROR: P0001: OLD_DB_MATRIX_BOTH_DESKTOPS_PASSED` (zero resíduo).
   - Comprovou em execução real:
     - **Desktop antigo + Banco antigo:** escrita em `devices` + `hub_submit_command` + `hub_claim_command(3)` + `hub_finish_command(6)` com sucesso.
     - **Desktop novo + Banco antigo:** `e2ee_check_enc` ausente (`42703`) e `hub_register_device` ausente (`42883`) detectados; fallback em `devices` funcional sem reabrir escrita direta em `commands` (`42501`).
3. **Reaplicação Limpa da `20261221_mobile_pwa_central.sql` + Validação Completa (`pwa_rls_validation.sql`):**
   - Saída: `ERROR: P0001: PWA_STAGING_RLS_ALL_PASSED` (zero resíduo).
   - Comprovou em execução real:
     - **Desktop novo + Banco novo:** `INSERT`/`UPDATE`/`DELETE` diretos negados em `public.devices` para `authenticated`/`anon`; `hub_register_device` race-safe (`INSERT ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE`), recusando `mobile`/`pwa` gravando `e2ee_check_enc`, recusando troca de `platform`/`device_type`, retornando `ok: false, seedConflict: true` para seed divergente e preservando seed original quando `p_e2ee_check_enc IS NULL`; `hub_device_heartbeat` e `hub_mark_device_offline` recusando `device_key` inexistente ou de outro usuário; `claim(4)`, `renew`, `finish(7)` idempotente com `last_finished_lease`, `hub_request_approval_revision` atômica sem fallback silencioso e isolamento cross-user/`anon`.
     - **Desktop antigo + Banco novo (fail-closed):** escrita direta em `public.devices` negada com `42501` e `hub_claim_command` sem `p_device_id` recusado para comandos sensíveis `approved` e `pwa.*`.

---

## 3. Fronteira de Confiança e Pendência Declarada

- **Fronteira JWT ratificada no MVP:** conforme `docs/mobile-pwa-scope-freeze.md`, a fronteira aceita no MVP é o JWT do usuário autenticado; `e2ee_check_enc` é auxílio de UX write-once e `Sair deste aparelho` / `hub_mark_device_offline` não revogam JWT stateless já emitido antes do `exp`.
- **Ordem de rollout e rollback do app desktop:** documentada em `docs/mobile-pwa-rollout-rollback.md` (atualizar Desktop novo **antes** da migration `20261221`; nunca rodar desktop antigo contra banco `20261221`).
- **Pendência fora desta etapa (Tarefa 5):** teste ponta a ponta em navegador mobile físico sobre HTTPS no host oficial de staging (após Lucas criar/provar posse do host e piná-lo em `pwa/env-config.js`).
