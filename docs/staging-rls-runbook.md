# Roteiro Reproduzível de Staging e Validação Real de RLS

> **Status atual:** **PENDENTE DE EXECUÇÃO EM BANCO DE TESTE.**
> Não há projeto Supabase/Postgres de staging ativo neste momento (apenas o projeto de produção `muse-sync`, que não foi tocado). Os testes unitários de Node.js não substituem esta validação real em Postgres.

## 1. Ordem obrigatória das migrations (inclui dependência de `audit_log`)
Aplique em um banco Postgres/Supabase **de teste** (nunca produção) exatamente nesta ordem:

1. `supabase/migrations/20261211_fase1_hub_comandos.sql` — cria `commands`, `approvals`, `audit_log` e `devices`.
2. `supabase/migrations/20261211_fase2_oauth_connections.sql` — cria `oauth_connections`, `oauth_tokens` e `oauth_states`.
3. `supabase/migrations/20261211_fase4_memory_automations.sql` — cria `user_memory` e `automation_rules`.
4. `supabase/migrations/20261214_security_server_approvals.sql` — remove policies permissivas de `commands`, `approvals` e `audit_log`, revoga escrita direta e cria RPCs `SECURITY DEFINER`.
5. `supabase/migrations/20261215_framework_events_connectors.sql` — cria `hub_events` (depende de `audit_log` da etapa 1), revoga escrita direta de `PUBLIC`/`anon`/`authenticated`, mantém apenas `hub_events_select_own` e cria `hub_emit_event` e `hub_mark_event_delivery` restritas a `service_role`.

> **Teste de idempotência:** reaplique as migrations 4 e 5 uma segunda vez. Ambas devem concluir sem erro.

## 2. Executar o teste real de RLS e RPCs
Com `psql` conectado ao banco de staging/teste:

```bash
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_validation.sql
```

O script roda dentro de `BEGIN ... ROLLBACK` e valida:
- Exatamente 1 policy `SELECT` do dono em `commands`, `approvals`, `audit_log` e `hub_events`.
- Dono (`user_a`) lê apenas os próprios eventos; outro usuário (`user_b`) fica invisível (`count = 0`).
- `authenticated` é bloqueado em `INSERT` direto em `hub_events`, `commands` e `audit_log`.
- `authenticated` é bloqueado ao chamar `hub_emit_event` (exclusiva de `service_role`).
- `anon` é bloqueado ao ler `hub_events`.

## 3. Consulta manual de conferência de `pg_policies`
```sql
SELECT tablename, policyname, roles, cmd
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('commands', 'approvals', 'audit_log', 'hub_events')
ORDER BY tablename, policyname;
```

Resultado esperado (exatamente 4 linhas):
- `approvals` | `approvals_select_own` | `{authenticated}` | `SELECT`
- `audit_log` | `audit_log_select_own` | `{authenticated}` | `SELECT`
- `commands` | `commands_select_own` | `{authenticated}` | `SELECT`
- `hub_events` | `hub_events_select_own` | `{authenticated}` | `SELECT`

## 4. Critério de liberação para primeiro lote
Só considerar pronto para primeiro lote/produção após:
1. Executar este roteiro com `ON_ERROR_STOP=1` em banco de teste real sem falhas.
2. Validar o `oauth-broker` atualizado em ambiente de staging (incluindo `/oauth/*/start` com escopos mínimos, `/tools` e `/revoke` com falha de finalize).
3. Aprovação explícita do Lucas antes de qualquer merge ou deploy em produção.
