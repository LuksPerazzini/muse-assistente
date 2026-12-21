-- Rollback executável da migration 20261221_mobile_pwa_central.sql
-- Reverte as novas tabelas, colunas opcionais e RPCs PWA sem reabrir escrita direta em commands/approvals/audit_log.
-- ATENÇÃO: Após executar este rollback, reaplicar as funções hub_submit_command, hub_claim_command e hub_finish_command
-- da migration 20261214_security_server_approvals.sql para restaurar as assinaturas anteriores de 3/6 argumentos.

BEGIN;

DROP FUNCTION IF EXISTS public.hub_request_approval_revision(uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text);
DROP FUNCTION IF EXISTS public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text);
DROP FUNCTION IF EXISTS public.hub_revoke_push_subscription(uuid);
DROP FUNCTION IF EXISTS public.hub_list_my_mobile_devices();
DROP FUNCTION IF EXISTS public.hub_claim_command(uuid, text, text, uuid);
DROP FUNCTION IF EXISTS public.hub_finish_command(uuid, uuid, text, text, text, text, uuid);

DROP TABLE IF EXISTS public.push_subscriptions CASCADE;
DROP TABLE IF EXISTS public.project_status_snapshots CASCADE;

ALTER TABLE public.commands DROP COLUMN IF EXISTS claimed_by_device_id;
ALTER TABLE public.devices DROP COLUMN IF EXISTS device_type;

COMMIT;
