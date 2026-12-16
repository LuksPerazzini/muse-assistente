# Correção dos Críticos 1 e 2 (Auditoria 14/12/2026) — Decisões, Deploy, Validação e Rollback

## Decisões de segurança aplicadas
1. **Allowlist fechada em `hub_claim_command`:** somente `email.confirm_sent`, `device.get_status` e `device.search_docs` podem executar em `pending` (e somente se não houver registro em `approvals`). Qualquer ferramenta desconhecida/legada é recusada.
2. **`device.request_file` exige aprovação por padrão:** nasce em `awaiting_approval` no servidor e no `CommandEngine` (possui handler real em `lib/local-agent.js`).
3. **RLS total + revogação de privilégios:** todas as policies existentes (incluindo `SELECT` amplo legado) são removidas em `commands`, `approvals` e `audit_log`; privilégios de escrita/truncate são revogados de `PUBLIC`, `anon` e `authenticated`; recriam-se exatamente 3 policies `SELECT` do próprio dono com asserção pós-limpeza que aborta a migration se houver divergência.
4. **Consistência de estado e legados:** `hub_decide_approval` e `hub_consume_broker_approval` travam e conferem comando + aprovação + `tool` + `params_hash` não vazio; registros legados sem `tool`/`params_hash` não executam.
5. **Desfecho real no broker:** `hub_consume_broker_approval` consome a aprovação permanentemente e move o comando para `running` com `execution_lease`; `hub_finalize_broker_command` (exclusiva `service_role`) registra `completed`, `failed` ou `unknown` (timeout/perda de resposta) após a resposta real do provedor.
6. **Escritas externas e escopos OAuth:** `microsoft:outlook.send_mail` desabilitada e `Mail.Send` removido dos escopos Microsoft; `gmail.create_draft`, `outlook.create_draft` e `oauth.revoke` exigem aprovação de uso único no servidor; `/oauth/:provider/start` usa allowlist fechada de escopos no servidor.
7. **Resumo derivado dos parâmetros reais:** `submitCommand` recusa resumo divergente dos parâmetros reais e `listPendingApprovals` reconstrói o resumo exibido a partir de `command.params` decifrado.

## Limite declarado — JWT roubado
- **Fluxo atual:** o cliente autenticado (JWT) chama `hub_submit_command` → o usuário chama `hub_decide_approval` → `oauth-broker` (`service_role`) consome via `hub_consume_broker_approval` e finaliza via `hub_finalize_broker_command`.
- **Limite:** com um **JWT válido roubado do usuário**, um atacante ainda consegue encadear submissão → autoaprovação → envio pelo broker (deixando rastro imutável em `audit_log`). A aprovação atual protege contra a IA/ferramenta pular confirmação, contra reuso/corrida, adulteração de parâmetros e forja de auditoria, **mas não contra roubo da própria sessão/JWT**.
- **Proteção proposta para próxima rodada:** exigir assinatura **Ed25519** por chave privada do dispositivo armazenada no **Windows DPAPI** (`public_key` em `public.devices`) ou confirmação out-of-band pelo WhatsApp (`x-muse-sync-token`).

## Ordem segura de deploy (somente após aprovação do Lucas)
1. **Expirar comandos/aprovações legados antes de produção** (sem aprovar nada automaticamente):
   ```sql
   UPDATE public.approvals
   SET status = 'expired', decided_at = now()
   WHERE status = 'pending' AND (tool = '' OR length(params_hash) < 32);

   UPDATE public.commands
   SET status = 'expired'
   WHERE status IN ('pending', 'awaiting_approval', 'approved')
     AND (params_hash = '' OR length(params_hash) < 32);
   ```
2. **Aplicar a migration SQL** `supabase/migrations/20261214_security_server_approvals.sql` (não toca em nenhuma tabela da `muse-sync`).
3. **Validar pós-deploy com `pg_policies`:**
   ```sql
   SELECT tablename, policyname, roles, cmd, qual, with_check
   FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename IN ('commands', 'approvals', 'audit_log')
   ORDER BY tablename, cmd, policyname;
   ```
   **Resultado esperado exato:** 3 linhas (`commands_select_own`, `approvals_select_own`, `audit_log_select_own`), todas `cmd = 'SELECT'`, `roles = '{authenticated}'`, `qual = '(( SELECT auth.uid() AS uid) = user_id)'`, `with_check = NULL`.
4. **Reimplantar Edge Function `oauth-broker`** (`supabase/functions/oauth-broker/index.ts`).
5. **Fazer merge da branch `fix/aprovacao-servidor-criticos` na `main`** e atualizar o app Electron.

## Roteiro de validação em projeto Supabase de teste (nunca em produção sem ok)
1. Aplicar schema base + `20261214_security_server_approvals.sql` **duas vezes** (provar idempotência), inclusive após criar uma policy `SELECT` permissiva fictícia (`USING (true)`) para provar remoção automática.
2. Com JWT `authenticated`: `POST /rest/v1/commands`, `PATCH /rest/v1/commands`, `POST /rest/v1/audit_log`, `POST /rest/v1/rpc/hub_consume_broker_approval` e `POST /rest/v1/rpc/hub_finalize_broker_command` → todos negados (`403`).
3. `SELECT` em `commands`/`approvals`/`audit_log` com JWT de outro usuário → 0 linhas.
4. `POST /functions/v1/oauth-broker/tools/google/gmail.send_mail`, `gmail.create_draft`, `oauth/google/revoke` sem `approvalId` e `outlook.send_mail` → `403`.
5. `POST /functions/v1/oauth-broker/oauth/microsoft/start` com `scopes: ['Mail.Send']` → `400`.
6. Corrida concorrente de duas chamadas `hub_claim_command` ou duas chamadas `gmail.send_mail` com mesma aprovação → exatamente 1 vencedora.

## Plano de Rollback Seguro (não reabre escrita direta nem envio sem aprovação)
- **Não** restaurar políticas antigas de `INSERT`/`UPDATE`/`DELETE` para `authenticated` nem reativar `outlook.send_mail` / envio sem aprovação no `oauth-broker`.
- Em caso de regressão funcional nas RPCs, fazer rollback apenas da versão da Edge Function (mantendo envio bloqueado) ou corrigir a RPC em nova migration forward-only, mantendo `REVOKE ALL` e RLS somente-leitura intactos.
