# Evidência Versionada de Validação em Staging — Muse Central Mobile/PWA

> **Sem segredos:** nenhum token, senha, chave E2EE, secret OAuth ou dado pessoal consta neste registro.

## 1. Identificação do Ambiente e Hashes Finais

| Campo | Valor |
|---|---|
| **Branch** | `feat/mobile-pwa-central` |
| **Commit base revisado** | `77ef1c5` → Tarefa 3 (device/E2EE na fronteira JWT: `e2ee_check_enc` exclusivo desktop write-once, recusa explícita de troca de `platform`/`device_type`, `DELETE` negado em `devices`, heartbeat/offline validados) |
| **Projeto Supabase (descartável)** | `muse-staging-test` (`ref: gzihhrnebuzvsbicqnyf`) — **produção (`uvhcjjyphvcnprxxvwih`) intocada** |
| **Timestamp da execução** | `2026-12-22T12:07:00Z` (`2026-12-22 09:07 BRT`) |
| **SHA-256 `supabase/migrations/20261221_mobile_pwa_central.sql`** | `E3F29587974E4B6194AF4AB9E8CA23D0E3C74BA46B9D61E006D3DF87A42A9ECC` |
| **SHA-256 `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql`** | `0D14296A8C0F142D1697B6D8F658DECB38A1388D4C50D6907C5619A7867DFA80` |
| **SHA-256 `supabase/tests/pwa_rls_validation.sql`** | `0ED59F2B28274C2D7D6546550A45401F110FCF25F60E06D4C81EA3990A5584B4` |

## 2. Resultados Executados no Staging Descartável (`gzihhrnebuzvsbicqnyf`)

1. **Migration `20261221` (Tarefa 3) + Validação RLS/RPC/Devices/Seed/Lease/Idempotência (`pwa_rls_validation.sql`):**
   - Saída: `ERROR: P0001: PWA_STAGING_RLS_ALL_PASSED` (zero resíduo).
   - Comprovado em execução real na Tarefa 3: `INSERT`/`UPDATE`/`DELETE` diretos negados em `public.devices` para `authenticated`/`anon`; `hub_register_device` recusa `mobile`/`pwa` gravando `e2ee_check_enc`, recusa promoção `mobile->desktop`, recusa troca `desktop->mobile`, recusa troca de `platform` (`win32->linux`), e preserva `e2ee_check_enc` write-once sem sobrescrever amostra existente; `hub_device_heartbeat` e `hub_mark_device_offline` recusam `device_key` inexistente ou de outro usuário; demais cenários de `last_finished_lease`, idempotência divergente, plaintext recusado, reclaim seguro, revisão sem fallback silencioso e isolamento cross-user/`anon` permanecem verdes.
2. **Rollback Real com `COMMIT` + Smoke Desktop Legado:**
   - Rollback `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` executado com `BEGIN; ... COMMIT;` em `gzihhrnebuzvsbicqnyf`.
   - Smoke pós-rollback (escrita legada em `public.devices` + `hub_submit_command` + `hub_claim_command(3)` + `hub_finish_command(6)`): **`LEGACY_DESKTOP_POST_ROLLBACK_COMMIT_PASSED`**.
3. **Reaplicação Limpa da `20261221` pós-rollback + Validação Tarefa 1.1:**
   - Reaplicação: `{"reapplied": true, "hasLastFinishedLease": true}`.
   - Novos cenários Tarefa 1.1 executados em `gzihhrnebuzvsbicqnyf` (zero resíduo): **`TAREFA_1_1_STAGING_ALL_PASSED`** — comprovou: (a) ordem de `target_device_id` antes de forçar `unknown` (desktop errado recusado sem mutar estado); (b) `running` idempotente com lease expirado e `expires_at` vencido (`TTL == lease`) saindo de `running` para `expired`; (c) par `claimed_by_device_id IS NULL` / `p_device_id IS NULL` consistente em `hub_finish_command` (`unknown` expirado + retry idempotente com `last_finished_lease`).

## 3. Fronteira de Confiança e Pendências Declaradas

- **Fronteira JWT (declarada explicitamente):** `e2ee_check_enc` é um seed write-once de UX para pareamento da chave E2EE do usuário e **não** prova autenticidade de dispositivo contra um JWT roubado; a fronteira de segurança atual é o JWT do usuário autenticado até a futura implementação de atestação criptográfica por chave de dispositivo protegida no PC.
- **Push remoto fora do MVP:** `pwa-push-sender` permanece desativado (`501`, `notImplemented: true`) e sem falso sucesso; o PWA gerencia apenas preferências locais.
- **Nota Tarefa 1.2 (sem alteração SQL):** a Tarefa 1.2 alterou apenas código de cliente/memória (`lib/command-engine.js`, `lib/hub-provider.js`), documentação e testes, mantendo os 3 arquivos SQL byte-idênticos aos hashes SHA-256 acima (`43A7DBB8...`, `0D14296A...`, `874C51B2...`). Revalidação completa em staging descartável permanece **obrigatória** antes de qualquer promoção/rollout para produção.
- **Teste mobile HTTPS real:** fluxo completo (login, E2EE, seletor multi-desktop, aprovação com `paramsHashOk` fail-closed + exibição dos parâmetros decifrados, revisão atômica, tratamento offline e SW update `SKIP_WAITING`) validado em automação (`test/mobile-pwa-central.test.js`); validação em navegador mobile físico sobre HTTPS permanece pendente de Lucas criar/provar posse do host HTTPS de staging e piná-lo em `pwa/env-config.js` (nenhum deploy executado nesta etapa).
