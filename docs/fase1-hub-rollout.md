# Fase 1 — Roteiro de Aplicação no Supabase (Hub de Comandos)

Este documento descreve o que precisa ser aplicado fora deste repositório (no projeto Supabase) para ativar a **Fase 1 (Hub de Comandos)** em produção, **sem quebrar** o contrato atual do WhatsApp (`muse-sync`).

> **Importante:** Enquanto esta migração não for aplicada em produção, o app Electron detecta automaticamente a ausência das tabelas (`schemaPending: true`) e opera em modo **Hub Local** sem erro nem regressão.

---

## Ordem segura de aplicação

### Passo 1 — Aplicar a migração SQL
1. Revise o arquivo `supabase/migrations/20261211_fase1_hub_comandos.sql`.
2. Aplique no SQL Editor do Supabase (ou via CLI `supabase db push` / MCP após sua aprovação explícita).
3. A migração é **100% aditiva** — cria apenas:
   - `public.devices`
   - `public.commands` (com `UNIQUE (user_id, idempotency_key)`)
   - `public.approvals`
   - `public.audit_log` (append-only: apenas `SELECT` e `INSERT`)
   - `public.notifications`
   - RLS ativa em todas com `(SELECT auth.uid()) = user_id`.

### Passo 2 — Adicionar rotas versionadas `/v1/*` na Edge Function `muse-sync` (opcional/aditivo)
Todas as rotas existentes (`/tasks`, `/reminders`, `/email-drafts`, `/contacts`, `/files`, `/delegated-tasks`, `/messages`, `/health`) permanecem **idênticas**.

Novas rotas aditivas para permitir que o WhatsApp (Muse) participe do Hub com o mesmo header único `x-muse-sync-token`:

| Rota | Método | Comportamento |
| :--- | :--- | :--- |
| `/v1/commands` | `POST` | Cria comando validado com `idempotency_key`; se já existir, retorna `{ ok: true, deduplicated: true, command }` sem duplicar efeito. |
| `/v1/commands` | `GET` | Lista comandos recentes (filtro opcional `?status=...`). |
| `/v1/approvals` | `GET` | Lista aprovações `pending` com resumo decifrado via chave E2EE do header. |
| `/v1/approvals/:id/decide` | `POST` | Body `{ decision: "approved" \| "rejected" }`; valida expiração, atualiza `approvals` + `commands` e grava em `audit_log`. |
| `/v1/audit` | `GET` | Retorna últimas entradas sanitizadas de `audit_log`. |
| `/v1/devices` | `GET` | Lista dispositivos cadastrados e `last_seen_at` (prepara a Fase 3). |

### Passo 3 — Validação
1. Abrir o app no Windows conectado à nuvem (`☁️ Sync ON`) e verificar que o selo do Hub muda de `Local (aguardando SQL)` para `☁️ Hub Nuvem`.
2. Confirmar que o PC aparece em `public.devices` com `status = 'online'`.
3. Testar uma ação sensível/em lote na aba IA e verificar o registro em `public.commands`, `public.approvals` e `public.audit_log` (confirmando que `audit_log.metadata` não contém nenhum segredo).

---

## Rollback seguro
Como a migração é 100% aditiva e não altera tabelas existentes:
```sql
BEGIN;
DROP TABLE IF EXISTS public.notifications;
DROP TABLE IF EXISTS public.audit_log;
DROP TABLE IF EXISTS public.approvals;
DROP TABLE IF EXISTS public.commands;
DROP TABLE IF EXISTS public.devices;
DROP FUNCTION IF EXISTS public.muse_set_updated_at();
COMMIT;
```
O app volta automaticamente para o modo local sem perda de dados das tabelas originais.
