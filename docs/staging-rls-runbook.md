# Roteiro Reproduzível de Staging e Validação Real de RLS

> **Status atual:** **PENDENTE DE EXECUÇÃO EM BANCO DE TESTE.**
> Não há projeto Supabase/Postgres de staging ativo neste momento (apenas o projeto de produção `muse-sync`, que não foi tocado). Os testes unitários de Node.js não substituem esta validação real em Postgres.

## 1. Pré-requisitos do banco de staging
1. Use um projeto Supabase descartável/de staging (ou `supabase start` local). **Nunca** use produção.
2. **Role de conexão obrigatória:** conecte o `psql` com uma role administrativa (ex.: `postgres` na connection string direta do Supabase) que tenha permissão para executar `SET LOCAL ROLE authenticated`, `SET LOCAL ROLE anon` e `SET LOCAL ROLE service_role`.
3. **Usuários em `auth.users`:** recomenda-se criar 2 usuários reais de teste no painel Authentication do projeto de staging (ex.: `staging-a@exemplo.com` e `staging-b@exemplo.com`) para satisfazer as FKs para `auth.users(id)`. Caso existam menos de 2 usuários em `auth.users`, o script cria 2 usuários temporários dentro da própria transação `BEGIN ... ROLLBACK` (requer permissão de `INSERT` em `auth.users`, padrão da role `postgres`).

## 2. Ordem obrigatória das migrations (inclui dependência de `audit_log`)
Aplique exatamente nesta ordem:

1. `supabase/migrations/20261211_fase1_hub_comandos.sql` — cria `commands`, `approvals`, `audit_log` e `devices`.
2. `supabase/migrations/20261211_fase2_oauth_connections.sql` — cria `oauth_connections`, `oauth_tokens` e `oauth_states`.
3. `supabase/migrations/20261211_fase4_memory_automations.sql` — cria `user_memory` e `automation_rules`.
4. `supabase/migrations/20261214_security_server_approvals.sql` — remove policies permissivas de `commands`, `approvals` e `audit_log`, revoga escrita direta e cria RPCs `SECURITY DEFINER`.
5. `supabase/migrations/20261215_framework_events_connectors.sql` — cria `hub_events` (depende de `audit_log` da etapa 1), revoga escrita direta de `PUBLIC`/`anon`/`authenticated`, mantém apenas `hub_events_select_own` e cria `hub_emit_event` e `hub_mark_event_delivery` restritas a `service_role`.

> **Teste de idempotência:** reaplique as migrations 4 e 5 uma segunda vez. Ambas devem concluir sem erro.

## 3. Executar o teste real de RLS e RPCs
```bash
psql "$STAGING_POSTGRES_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_validation.sql
```

O script roda em `BEGIN ... ROLLBACK` e valida:
- Exatamente 4 policies (`1 SELECT` do dono em `commands`, `approvals`, `audit_log` e `hub_events`).
- Assinatura real de `public.hub_emit_event` e `public.hub_mark_event_delivery` via `service_role`, validando retorno `{"ok": true, "eventId": ...}`.
- Perspectiva do **usuário A** (`authenticated`): lê apenas o próprio evento; `INSERT`/`UPDATE`/`DELETE` diretos negados em `hub_events`, `commands`, `approvals`, `audit_log`; `hub_emit_event` e `hub_mark_event_delivery` negadas; `oauth_tokens` inacessível; `hub_submit_command` cria comando `awaiting_approval`.
- Perspectiva do **usuário B** (`authenticated`): leitura cruzada retorna `0` em `hub_events`, `commands`, `approvals`, `audit_log` e `oauth_connections`.
- Perspectiva `anon`: bloqueada em `hub_events` e `commands`.

## 4. Sobre o CI (GitHub Actions)
- O workflow `.github/workflows/ci.yml` executa `npm run lint`, `npm test`, validação de `<script>` HTML (`drawer.html` / `renderer.html`) e `deno check supabase/functions/oauth-broker/index.ts`.
- O script `supabase/tests/rls_validation.sql` **não** roda diretamente no CI genérico porque depende do schema `auth.users` e das roles `authenticated`/`anon`/`service_role` do Supabase; em vez disso, a suíte unitária verifica a compatibilidade exata da assinatura de `hub_emit_event` entre a migration e `rls_validation.sql`, e a execução real fica obrigatória neste runbook de staging.

## 5. Critério de liberação para primeiro lote
Só considerar pronto para primeiro lote/produção após:
1. Executar este runbook com `ON_ERROR_STOP=1` em projeto Supabase de staging sem falhas.
2. Validar o `oauth-broker` atualizado em staging (primeiro consentimento somente leitura, recusa de escrita no primeiro consentimento, `/tools` e `/revoke` com finalize).
3. Implementar adapter real de escrita aprovado (ou manter escrita exclusivamente via broker) e obter aprovação explícita do Lucas.
