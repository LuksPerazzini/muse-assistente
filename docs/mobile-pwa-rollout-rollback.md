# Ordem de Rollout, Matriz de Compatibilidade e Rollback — Muse Central Mobile/PWA

> **Escopo:** Procedimento operacional para entrada em produção da migration `20261221_mobile_pwa_central.sql`, atualização do app desktop Electron e ativação do PWA. **Nenhum passo abaixo deve ser executado em produção sem aprovação explícita do Lucas.**

---

## 1. Matriz de Compatibilidade (`Migration 20261221` × `App Desktop`)

| Combinação | Comportamento Esperado | Segurança / Observação |
|---|---|---|
| **Desktop antigo (`d1f84ff`) + Banco antigo (`20261214`)** | Fluxo legado normal (`devices` direto + `hub_claim_command(3)` + `hub_finish_command(6)`). | Baseline atual de produção. |
| **Desktop novo + Banco antigo (`20261214`)** | **Compatível (degradação limpa):** `registerDevice`/`heartbeat`/`markDeviceOffline` detectam RPC/coluna ausente (`PGRST202`/`PGRST204`/`42883`/`42703`, incluindo `e2ee_check_enc` ausente) e usam fallback em `devices` sinalizando `legacyCompat: true, e2eeSeedUnavailable: true, schemaPending: true`; `claim`/`finish` degradam para assinatura `20261214` (3 e 6 args); `renewCommandLease` retorna `{ ok: false, schemaPending: true }`. | **Nunca** reabre escrita direta em `commands`, `approvals` ou `audit_log`; **nunca** devolve falso sucesso se `devices` falhar. |
| **Desktop novo + Banco novo (`20261221`)** | **Estado-alvo completo:** ciclo de vida de `devices` 100% via RPC (`hub_register_device` race-safe com `ON CONFLICT DO NOTHING` + `seedConflict` explícito), `claim(4)`, `renew`, `finish(7)` idempotente com `last_finished_lease`, `hub_request_approval_revision` atômica. | Fronteira JWT ratificada; escrita direta em `devices` fechada. |
| **Desktop antigo (`d1f84ff`) + Banco novo (`20261221`)** | **Fail-closed (janela coordenada obrigatória):** escrita direta em `devices` falha explicitamente com `42501 permission denied` (nunca quebra silenciosa); `hub_claim_command(3)` sem `p_device_id` recusa comandos sensíveis aprovados e `pwa.*` (`ok: false, conflict: true`). | Por isso o **Desktop novo DEVE ser atualizado ANTES da migration `20261221`**. |

---

## 2. Ordem Obrigatória de Rollout (Janela Coordenada)

1. **Gate 0 — Backup cifrado portável pré-rollout:**
   - Gerar dump fora do Git, cifrar com AES-256-GCM portável, verificar round-trip, salvar no Google Drive privado e apagar texto puro local.
2. **Gate 1 — Atualizar App Desktop PRIMEIRO (antes do banco):**
   - Atualizar o Electron no PC do Lucas para o build da `main` pós-merge.
   - Validar que o desktop novo conecta no banco atual (`20261214`) sem erro (`legacyCompat: true`) e que tarefas, lembretes, agenda, Gmail readonly e `muse-sync` continuam normais.
3. **Gate 2 — Aplicar Migration `20261221_mobile_pwa_central.sql`:**
   - Aplicar a migration aditiva em janela curta com desktop fechado ou pronto para reconectar.
   - Reabrir o desktop novo e confirmar: registro via `hub_register_device` (`ok: true`, `e2ee_check_enc` gravado), heartbeat via `hub_device_heartbeat` e `schemaPending = false`.
4. **Gate 3 — Ativar / Publicar PWA HTTPS (apenas após host exato pinado em `pwa/env-config.js`):**
   - Gerar `pwa/_headers` específico de produção com `node scripts/render-pwa-headers.js production` (nunca promover `pwa/_headers` staging-only para produção).
   - Testar login, desbloqueio E2EE via `e2ee_check_enc`, seletor de desktop, aprovação informada, recusa e revisão atômica.

---

## 3. Sinais de Falha que Exigem Parada / Rollback

- Erro `42501 permission denied for table devices` contínuo (indica cliente desktop antigo ainda conectado após a migration).
- Erro `seedConflict: true` recorrente em reinício legítimo do desktop.
- Comandos legítimos entrando em `unknown` inesperadamente ou `hub_claim_command`/`hub_finish_command` retornando `conflict: true` em loop.
- Quebra em qualquer fluxo da `muse-sync` (WhatsApp, tarefas, lembretes, arquivos, Briefing do Dia).

---

## 4. Procedimento de Rollback (Banco + App Desktop)

### 4.1 Rollback do Banco (`supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql`)
- O script **não** contém `BEGIN`/`COMMIT` internos; o operador controla a transação:
  - **Ensaio (dry-run):** `BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; ROLLBACK;`
  - **Aplicação real:** `BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; COMMIT;`
- Restaura integralmente `public.devices` (grants/policy pré-`20261221`) e as funções `hub_submit_command(10)`, `hub_claim_command(3)` e `hub_finish_command(6)` da `20261214`, **sem** reabrir escrita direta em `commands`, `approvals` ou `audit_log`.

### 4.2 Rollback do App Desktop
- Como o **Desktop novo** é compatível com o **Banco revertido (`20261214`)**, o banco pode ser revertido imediatamente sem tirar o desktop novo do ar.
- Caso também seja necessário reverter o app desktop:
  1. Reverter primeiro o banco (passo 4.1) — **nunca** voltar para desktop antigo enquanto o banco estiver em `20261221`.
  2. Fazer checkout/rebuild do desktop na tag/commit anterior (`d1f84ff`).
  3. Validar registro de dispositivo, heartbeat, agenda/Gmail readonly e `muse-sync`.
