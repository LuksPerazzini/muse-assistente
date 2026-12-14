# Correção dos Críticos 1 e 2 (Auditoria 14/12/2026) — Deploy, Validação e Rollback

## Ordem segura de deploy (somente após aprovação do Lucas)
1. **Primeiro aplicar a migration SQL** `supabase/migrations/20261214_security_server_approvals.sql`
   - Adiciona colunas `params_hash`, `execution_lease`, `lease_expires_at`, `approval_consumed_at` em `commands` e `tool`, `provider`, `params_hash`, `consumed_at`, `consumed_by` em `approvals`.
   - Revoga `INSERT`/`UPDATE`/`DELETE` diretos de `authenticated` em `commands`, `approvals` e `audit_log` (mantém `SELECT` do próprio dono).
   - Cria as 5 RPCs `SECURITY DEFINER` com `SET search_path = ''`: `hub_submit_command`, `hub_decide_approval`, `hub_claim_command`, `hub_finish_command` (para `authenticated`) e `hub_consume_broker_approval` (exclusiva para `service_role`).
   - **Não altera nenhuma tabela da `muse-sync`** (`tasks`, `reminders`, `email_drafts`, `contacts`, `delegated_tasks`, `user_files`, `messages`, `user_sync_tokens`, `user_profiles`).
   - **Registros antigos:** comandos/aprovações já existentes em estados pendentes continuam intactos e **nunca** são aprovados automaticamente.
2. **Segundo implantar a Edge Function `oauth-broker`** (`supabase/functions/oauth-broker/index.ts`)
   - Desabilita `microsoft:outlook.send_mail` (regra de produto: rascunho + confirmação manual no Outlook).
   - Exige e consome atomicamente via `hub_consume_broker_approval` aprovação de uso único para `google:gmail.send_mail`, `google:gcal.create_event` e `microsoft:outlook.create_event`, recalculando `paramsHash` no servidor.
3. **Terceiro atualizar o app Electron** (merge da branch `fix/aprovacao-servidor-criticos`).

## Roteiro manual de validação em projeto Supabase de teste (nunca em produção sem ok)
Com um JWT de usuário `authenticated` (sem `service_role`):
1. `POST /rest/v1/commands` com `{ status: 'approved', ... }` → deve retornar `403` (RLS bloqueia INSERT direto).
2. `PATCH /rest/v1/commands?id=eq.<id>` com `{ status: 'completed' }` → deve retornar `403` ou 0 linhas (RLS bloqueia UPDATE direto).
3. `POST /rest/v1/audit_log` → deve retornar `403` (RLS bloqueia INSERT direto).
4. `POST /rest/v1/rpc/hub_consume_broker_approval` com JWT comum → deve retornar `403 permission denied` (exclusiva `service_role`).
5. `POST /functions/v1/oauth-broker/tools/google/gmail.send_mail` sem `approvalId` ou com `{ approved: true }` → deve retornar `403` e não enviar e-mail.
6. `POST /functions/v1/oauth-broker/tools/microsoft/outlook.send_mail` → deve retornar `403` (ação desabilitada).
7. Fluxo legítimo: `hub_submit_command` → `hub_decide_approval('approved')` → 1ª chamada `gmail.send_mail` com `approvalId` e mesmos parâmetros envia 1x; 2ª chamada com mesmo `approvalId` retorna `403`.

## Plano de Rollback (se necessário)
```sql
BEGIN;
DROP FUNCTION IF EXISTS public.hub_consume_broker_approval(uuid, uuid, text, text, text);
DROP FUNCTION IF EXISTS public.hub_finish_command(uuid, uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.hub_claim_command(uuid, text, text);
DROP FUNCTION IF EXISTS public.hub_decide_approval(uuid, text, text);
DROP FUNCTION IF EXISTS public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean);
-- Opcional: restaurar políticas antigas apenas se fizer rollback completo do cliente/broker.
COMMIT;
```
*(As colunas novas são nullable/com default e não quebram versões anteriores.)*
