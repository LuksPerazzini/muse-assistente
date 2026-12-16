# Roteiro Reproduzível de Staging e Validação Real de RLS

> **Status atual:** **PENDENTE DE EXECUÇÃO EM SUPABASE DESCARTÁVEL/STAGING.**
> Não há projeto Supabase/Postgres de staging ativo neste momento (apenas o projeto de produção `muse-sync`, que não foi tocado). Os testes unitários de Node.js não substituem esta validação real em Postgres.

## 1. Escopo honesto do staging (o que ENTRA e o que fica FORA)
- **Dentro do escopo deste staging:**
  - Migrations SQL da Fase 1/2/4 + `20261214_security_server_approvals.sql` + `20261215_framework_events_connectors.sql` + `20261216_security_oauth_grants_hardening.sql`.
  - Validação real de RLS/grants/RPCs em `commands`, `approvals`, `audit_log`, `hub_events`, `oauth_connections`, `oauth_tokens` e `oauth_states`.
  - Edge Function `oauth-broker` (primeiro consentimento somente leitura, recusa server-side de escopos de escrita no primeiro consentimento, conferência de escopos no callback, `/tools` e `/revoke` com detecção de divergência/reconciliação).
- **Explicitamente FORA do escopo do staging (scaffold isolado):**
  - `connector.execute_write`: infraestrutura de contrato/validação pronta, mas **sem adapter real nem chamador UI/IA/voz** ligado no Electron. A escrita real neste estágio ocorre exclusivamente via `oauth-broker`.
  - **UI de consentimento OAuth incremental:** o servidor (`oauth-broker`) já impõe a regra recusando escopos de escrita no primeiro consentimento, mas `main.js`/`drawer.html` ainda **não** implementam fluxo UI enviando `consentMode: 'incremental'`.
  - **Ditado de voz em `drawer.html`:** segue enviando áudio ao chat Gemini, ainda sem STT local com `confidence` real ligado ao `drawer:voice-command`.
  - **Conectores futuros (`github`, `meta`):** manifests planejados sem adapters reais nem contas conectadas.

## 2. Pré-requisitos do banco de staging
1. Use um projeto Supabase descartável/de staging (ou `supabase start` local). **Nunca** use produção.
2. **Role de conexão obrigatória:** conecte o `psql` com uma role administrativa (ex.: `postgres` na connection string direta do Supabase) com permissão para `SET LOCAL ROLE authenticated`, `SET LOCAL ROLE anon` e `SET LOCAL ROLE service_role`.
3. **Usuários em `auth.users`:** recomenda-se criar 2 usuários reais de teste no painel Authentication do staging para satisfazer FKs para `auth.users(id)`. Se houver menos de 2 usuários, o script cria 2 sintéticos temporários dentro de `BEGIN ... ROLLBACK` (requer permissão de `INSERT` em `auth.users`, padrão da role `postgres`).

## 3. Ordem obrigatória das migrations (inclui dependência de `audit_log`)
Aplique exatamente nesta ordem:
1. `supabase/migrations/20261211_fase1_hub_comandos.sql` — cria `commands`, `approvals`, `audit_log` e `devices`.
2. `supabase/migrations/20261211_fase2_oauth_connections.sql` — cria `oauth_connections`, `oauth_tokens` e `oauth_states`.
3. `supabase/migrations/20261211_fase4_memory_automations.sql` — cria `user_memory` e `automation_rules`.
4. `supabase/migrations/20261214_security_server_approvals.sql` — fecha policies de `commands`, `approvals` e `audit_log` e cria RPCs `SECURITY DEFINER`.
5. `supabase/migrations/20261215_framework_events_connectors.sql` — cria `hub_events` (depende de `audit_log`), fecha RLS e cria `hub_emit_event` e `hub_mark_event_delivery` (`service_role`).
6. `supabase/migrations/20261216_security_oauth_grants_hardening.sql` — revoga grants padrão amplos de `PUBLIC`/`anon`/`authenticated` em `oauth_connections`, `oauth_tokens` e `oauth_states`, remove `oauth_connections_delete_own` e mantém apenas `SELECT` do dono em `oauth_connections`.

> **Teste de idempotência:** reaplique as migrations 4, 5 e 6 uma segunda vez; todas devem concluir sem erro.

## 4. Executar o teste real de RLS e RPCs
```bash
psql "$STAGING_POSTGRES_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_validation.sql
```

O script usa chaves únicas por execução (`v_run_id`), roda em `BEGIN ... ROLLBACK` e valida exatamente:
- Contagem de policies (`5` policies `SELECT` do dono em `commands`, `approvals`, `audit_log`, `hub_events`, `oauth_connections` e `0` em `oauth_tokens`/`oauth_states`).
- `public.hub_emit_event` (assinatura real) e `public.hub_mark_event_delivery` via `service_role`, além de linha real em `oauth_connections` e `oauth_tokens`.
- **Usuário A (`authenticated`):** lê apenas seu próprio evento; `INSERT`/`UPDATE`/`DELETE` diretos negados em `hub_events`, `commands`, `approvals` e `audit_log`; RPCs `service_role` negadas; `SELECT` em `oauth_tokens`/`oauth_states` e `UPDATE`/`DELETE` em `oauth_connections` negados por `insufficient_privilege`; `hub_submit_command` cria comando `awaiting_approval`.
- **Usuário B (`authenticated`):** leitura cruzada retorna `0` em `hub_events`, `commands`, `approvals`, `audit_log` e `oauth_connections`; `SELECT` em `oauth_tokens` negado por `insufficient_privilege`.
- **`anon`:** bloqueado por `insufficient_privilege` em todas as 7 tabelas (`hub_events`, `commands`, `approvals`, `audit_log`, `oauth_connections`, `oauth_tokens`, `oauth_states`).

## 5. Validação no CI (GitHub Actions)
- `.github/workflows/ci.yml` executa: `npm run lint`, `deno check supabase/functions/oauth-broker/index.ts`, `npm run check:html` e `npm test`.
- `supabase/tests/rls_validation.sql` não roda no CI genérico pois depende de `auth.users` e roles do Supabase; a suíte de testes verifica automaticamente a sintaxe do workflow CI e o alinhamento exato de assinatura entre a migration e `rls_validation.sql`.
