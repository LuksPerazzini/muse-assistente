# Evidência Versionada de Validação em Staging — Muse Central Mobile/PWA

> **Sem segredos:** nenhum token, senha, chave E2EE, secret OAuth ou dado pessoal consta neste registro.

## 1. Identificação do Ambiente e Hashes Finais

| Campo | Valor |
|---|---|
| **Branch** | `feat/mobile-pwa-central` |
| **Commit base revisado** | `833fd05` (atualizado na Tarefa 1.1 com paridade TTL/lease, target order e par device nulo) |
| **Projeto Supabase (descartável)** | `muse-staging-test` (`ref: gzihhrnebuzvsbicqnyf`) — **produção (`uvhcjjyphvcnprxxvwih`) intocada** |
| **Timestamp da execução** | `2026-12-21T19:40:00Z` (`2026-12-21 16:40 BRT`) |
| **SHA-256 `supabase/migrations/20261221_mobile_pwa_central.sql`** | `43A7DBB8B90E829B0362EC81AFBEFD5656086E9C2CDA2E5796F17BE553BF1113` |
| **SHA-256 `supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql`** | `0D14296A8C0F142D1697B6D8F658DECB38A1388D4C50D6907C5619A7867DFA80` |
| **SHA-256 `supabase/tests/pwa_rls_validation.sql`** | `874C51B2A56B756CF49451DCAFDDE27B5C597649912B3C73C7C3F0476F23E985` |

## 2. Resultados Executados no Staging Descartável (`gzihhrnebuzvsbicqnyf`)

1. **Migration `20261221` + Validação RLS/RPC/Lease/Idempotência (`pwa_rls_validation.sql`):**
   - Saída: `ERROR: P0001: PWA_STAGING_RLS_ALL_PASSED` (zero resíduo).
   - Comprovado em execução real: `last_finished_lease` exigido em retry idempotente (lease diferente recusado); idempotência divergente retorna `conflict: true`; plaintext recusado inclusive no canal `desktop`; `platform` e `e2ee_check_enc` imutáveis em `hub_register_device`; `email.confirm_sent` (não-reclaimável) com lease expirado vira `unknown`; reclaim seguro apenas para tools idempotentes; `pwa.request_revision` bloqueada em submit direto; revisão sem fallback silencioso; isolamento cross-user e `anon`.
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
