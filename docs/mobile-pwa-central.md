# Muse Assistente Mobile / PWA — Central Remota (MVP)

## 1. Objetivo
Permitir que o Lucas, longe do notebook, acompanhe pelo celular o status do projeto, a linha do tempo de eventos, decida aprovações pendentes (aprovar / recusar / pedir correção) e envie instruções seguras ao hub — **sem nenhum segredo privilegiado no dispositivo móvel**.

## 2. Arquitetura (MVP)
- **Cliente instalável (`pwa/`):** HTML/CSS/JS puro (zero build chain pesada), `manifest.webmanifest`, `icon.svg` e Service Worker (`pwa/sw.js`).
  - `sw.js` cacheia **apenas o shell estático** (nunca respostas de API ou tokens) e sanitiza payloads de Push para que a tela bloqueada jamais exiba OTPs, tokens, e-mails ou dados sensíveis.
  - UI construída exclusivamente com `textContent` / `createElement` (sem `innerHTML` com dados remotos) e CSP restritiva.
- **Núcleo compartilhado e testável (`lib/pwa-central.js`):**
  - `validatePwaConfig`: exige HTTPS (exceto `localhost`/`127.0.0.1`), recusa `service_role`, `sb_secret_*`, tokens GitHub (`ghp_`/`github_pat_`) e tokens OAuth (`ya29.`/`GOCSPX-`).
  - `sanitizeLockScreenNotification` + `isWithinQuietHours`: filtra por prioridade (`urgent`/`important`/`info`), respeita horário de silêncio (inclusive virada de meia-noite) e substitui conteúdo sensível ou aprovações por aviso genérico na tela bloqueada.
  - `buildApprovalDecisionRequest`: `approve` e `reject` chamam `hub_decide_approval` no servidor; `request_correction` recusa a aprovação e cria `pwa.request_revision` via `hub_submit_command` com `params_hash` canônico.
  - `buildPwaInstructionCommand`: envia `pwa.instruction` via `hub_submit_command`; se vier por voz com confiança STT ausente ou `< 0.8`, exige revisão/confirmação visual antes do envio.
  - `formatProjectStatusSummary` e `filterTimelineEvents`: sanitizam campos e filtram por origem (`github`, `antigravity`, `muse`, `codex`, `hub`).
- **Servidor local para teste (`scripts/serve-pwa.js`):** `npm run pwa:dev` serve `pwa/` apenas em `http://127.0.0.1:4173` com modo **Demo local** (sem conectar conta real) ou login em projeto Supabase de staging.

## 3. Segurança
- **Zero segredos no celular/Git/notificação:** o PWA usa apenas a chave pública (`sb_publishable_...` / `anon`) + JWT de sessão do próprio usuário (revogável em **Revogar e Sair**).
- **RLS por usuário:** leitura própria (`SELECT`) em `approvals`, `hub_events`, `project_status_snapshots` e `push_subscriptions`; toda escrita passa por RPCs `SECURITY DEFINER` com `auth.uid()` ou `service_role`.
- **Ação sensível nunca executa direto do celular:** o PWA apenas decide a aprovação no servidor (`hub_decide_approval`) ou enfileira uma instrução segura (`pwa.instruction` / `pwa.request_revision`).

## 4. Migration proposta (NÃO aplicada em produção)
Arquivo: `supabase/migrations/20261221_mobile_pwa_central.sql`
- Cria `public.project_status_snapshots` (`SELECT` próprio para `authenticated`; escrita exclusiva `service_role` via `hub_publish_project_status`).
- Cria `public.push_subscriptions` (`SELECT` próprio para `authenticated`; registro/revogação via `hub_register_push_subscription` / `hub_revoke_push_subscription`).
- Não toca em nenhuma tabela da `muse-sync` nem nas policies/grants existentes de `commands`, `approvals`, `audit_log` ou `oauth_*`.
- **Nota para etapa de staging:** para que o PWA envie comandos `pwa.instruction` e `pwa.request_revision` em banco real, a allowlist de `hub_submit_command` precisará incluir essas duas tools de risco `low` na mesma rodada de staging (mantendo `awaiting_approval` obrigatório para todas as ações sensíveis).
- **Rollback seguro:** dropar as duas novas tabelas e as três novas RPCs, sem impacto nas tabelas existentes.

## 5. Como testar localmente
```powershell
npm run pwa:dev
```
Abra `http://127.0.0.1:4173` no navegador e clique em **Demo local** para navegar por **Status**, **Aprovações**, **Eventos** e **Comando** sem conectar conta real.
