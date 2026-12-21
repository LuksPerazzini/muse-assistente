# Evidência Versionada de Validação em Staging — Muse Central Mobile/PWA

> **Sem segredos:** nenhum token, senha, chave E2EE, secret OAuth ou dado pessoal consta neste registro.

## 1. Identificação do Ambiente e Hashes Finais

| Campo | Valor |
|---|---|
| **Branch** | `feat/mobile-pwa-central` |
| **Commit base revisado** | `09986fc` (esta evidência corresponde aos arquivos finais commitados neste HEAD) |
| **Projeto Supabase (descartável)** | `muse-staging-test` (`ref: gzihhrnebuzvsbicqnyf`) — **produção (`uvhcjjyphvcnprxxvwih`) intocada** |
| **Timestamp da execução** | `2026-12-21T18:22:00Z` (`2026-12-21 15:22 BRT`) |
| **SHA-256 `supabase/migrations/20261221_mobile_pwa_central.sql`** | `FC7B35D292243C8848D4A5CEA3B5F3F81CE0624FC1E7BBD3ACD06617E2C633F3` |
| **SHA-256 `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql`** | `0D14296A8C0F142D1697B6D8F658DECB38A1388D4C50D6907C5619A7867DFA80` |
| **SHA-256 `supabase/tests/pwa_rls_validation.sql`** | `BD7B0259F73C8D5B4EE62F07414C79B2C2DC90829AAC4348B1E52F13761A18AD` |

## 2. Resultados Executados no Staging Descartável (`gzihhrnebuzvsbicqnyf`)

1. **Migration `20261221` + Validação RLS/RPC/Lease/Idempotência (`pwa_rls_validation.sql`):**
   - Saída: `ERROR: P0001: PWA_STAGING_RLS_ALL_PASSED` (zero resíduo).
   - Comprovado em execução real: `last_finished_lease` exigido em retry idempotente (lease diferente recusado); idempotência divergente retorna `conflict: true`; plaintext recusado inclusive no canal `desktop`; `platform` e `e2ee_check_enc` imutáveis em `hub_register_device`; `email.confirm_sent` (não-reclaimável) com lease expirado vira `unknown`; reclaim seguro apenas para tools idempotentes; `pwa.request_revision` bloqueada em submit direto; revisão sem fallback silencioso; isolamento cross-user e `anon`.
2. **Rollback Real com `COMMIT` + Smoke Desktop Legado:**
   - Rollback `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql` executado com `BEGIN; ... COMMIT;` em `gzihhrnebuzvsbicqnyf`.
   - Smoke pós-rollback (escrita legada em `public.devices` + `hub_submit_command` + `hub_claim_command(3)` + `hub_finish_command(6)`): **`LEGACY_DESKTOP_POST_ROLLBACK_COMMIT_PASSED`**.
3. **Reaplicação Limpa da `20261221` pós-rollback:**
   - Saída: `{"reapplied": true, "hasLastFinishedLease": true}`.

## 3. Fronteira de Confiança e Pendências Declaradas

- **Fronteira JWT (declarada explicitamente):** `e2ee_check_enc` é um seed write-once de UX para pareamento da chave E2EE do usuário e **não** prova autenticidade de dispositivo contra um JWT roubado; a fronteira de segurança atual é o JWT do usuário autenticado até a futura implementação de atestação criptográfica por chave de dispositivo protegida no PC.
- **Push remoto fora do MVP:** `pwa-push-sender` permanece desativado (`501`, `notImplemented: true`) e sem falso sucesso; o PWA gerencia apenas preferências locais.
- **Teste mobile HTTPS real:** fluxo completo (login, E2EE, seletor multi-desktop, aprovação com `paramsHashOk` fail-closed + exibição dos parâmetros decifrados, revisão atômica, tratamento offline e SW update `SKIP_WAITING`) validado em automação (`test/mobile-pwa-central.test.js`); validação em navegador mobile físico sobre HTTPS permanece pendente de Lucas criar/provar posse do host HTTPS de staging e piná-lo em `pwa/env-config.js` (nenhum deploy executado nesta etapa).
