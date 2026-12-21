# Muse Assistente Mobile / PWA — Central Remota

## 1. Objetivo
Permitir que o Lucas, longe do notebook, acompanhe pelo celular o status do projeto, a linha do tempo de eventos, decida aprovações pendentes (aprovar / recusar / pedir correção) e envie instruções seguras ao hub — **sem nenhum segredo privilegiado no celular**.

## 2. Arquitetura e Segurança
- **Sem duplicação (`lib/pwa-central.js` ≡ `pwa/pwa-core.js`):** módulo UMD dual (Node + Browser) sem bundler, testado para igualdade byte a byte.
- **Zero exposição em `window`:** `pwa/app.js` não expõe nenhuma API de teste ou estado interno/segredo no escopo global.
- **Contrato `*_enc` imposto no cliente e no servidor (`e2ee:v2:`):**
  - Compatível byte a byte com o desktop (`HKDF-SHA256` `muse-e2ee-salt-v2` / `muse-e2ee-aes256gcm` + `AES-256-GCM`).
  - A chave E2EE fica **somente em memória** (desbloqueada no login ou na barra **Desbloquear / Trancar E2EE**; nunca salva em `localStorage`/`sessionStorage`; limpa no **Trancar** ou **Revogar e Sair**).
  - O servidor (`hub_submit_command` e `hub_request_approval_revision`) rejeita texto puro em `params_enc`/`summary_enc` vindos do canal `pwa` ou tools `pwa.*`.
  - **Aprovação informada:** sem desbloqueio E2EE para ler o resumo, os botões **Aprovar / Recusar / Pedir correção** ficam desabilitados; ações `risk_level = 'high'` exigem confirmação reforçada por checkbox e proteção anti-duplo-clique.
- **Separação executor desktop × sessão PWA:**
  - `hub_submit_command` e `hub_request_approval_revision` resolvem automaticamente o `target_device_id` do desktop mais recente do usuário (ou validam dono quando informado).
  - `hub_claim_command` recusa `p_channel = 'pwa'` — somente o executor desktop/system reivindica e executa comandos.
- **Voz segura:** `confidence: null` ou `< 0.8` mantém origem `voice` e bloqueia envio até confirmação visual explícita; **qualquer edição no texto após ditado ou confirmação prévia invalida confiança e confirmação**, exigindo nova marcação visual.
- **Configuração por ambiente e hospedagem HTTPS:**
  - `pwa/env-config.js` define `allowedProjectRefs` (`uvhcjjyphvcnprxxvwih` produção e `gzihhrnebuzvsbicqnyf` staging).
  - `pwa/_headers` e `scripts/serve-pwa.js` aplicam `Content-Security-Policy` com `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` e `Permissions-Policy`.
  - Modo **Demo local** é ocultado e bloqueado fora de `localhost`/`127.0.0.1`.
- **Notificações Push (Status atual: Preview local):**
  - Preferências de prioridade mínima e horário de silêncio funcionam localmente e no Service Worker (`pwa/sw.js` v2), sempre mascarando conteúdo sensível na tela bloqueada.
  - `supabase/functions/pwa-push-sender/index.ts` implementa seleção/silêncio/sanitização server-side (validada no CI via `deno check`), **mas o envio Web Push real (RFC 8291 com chaves VAPID e hospedagem HTTPS) permanece em preview** até a etapa dedicada de staging HTTPS.

## 3. Validação em Staging Descartável (`muse-staging-test` / `gzihhrnebuzvsbicqnyf`)
1. Aplicar `supabase/migrations/20261221_mobile_pwa_central.sql` **somente** em staging.
2. Executar `supabase/tests/pwa_rls_validation.sql` com role administrativa (toda a transação é revertida ao final via `RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED'`, sem deixar resíduos):
   - Prova `SELECT` negado em `push_subscriptions` para `authenticated`.
   - Prova `hub_list_my_mobile_devices()` sem vazar `endpoint`/`p256dh`/`auth_secret_enc`.
   - Prova rejeição de texto puro em `*_enc`, canal inválido e `target_device_id` de outro usuário.
   - Prova resolução automática de `target_device_id`, bloqueio de `hub_claim_command(..., 'pwa')`, claim único do desktop (`2º claim` falha) e conclusão.
   - Prova `hub_request_approval_revision` atômico, bloqueio de duplicata e isolamento do usuário B.

## 4. Rollback Completo (caso necessário após futura aprovação em produção)
```sql
BEGIN;
DROP FUNCTION IF EXISTS public.hub_request_approval_revision(uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text);
DROP FUNCTION IF EXISTS public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text);
DROP FUNCTION IF EXISTS public.hub_revoke_push_subscription(uuid);
DROP FUNCTION IF EXISTS public.hub_list_my_mobile_devices();
DROP TABLE IF EXISTS public.push_subscriptions CASCADE;
DROP TABLE IF EXISTS public.project_status_snapshots CASCADE;
-- Reaplicar definições de hub_submit_command e hub_claim_command da migration 20261214_security_server_approvals.sql
COMMIT;
```
