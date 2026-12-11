-- Fase 1: Hub de Comandos (devices, commands, approvals, audit_log, notifications)
-- Compatibilidade: 100% aditivo — não altera nem remove nenhuma tabela existente.
-- Segurança: RLS habilitada em todas as tabelas com (SELECT auth.uid()) = user_id.
-- Conteúdo sensível (params_enc, summary_enc, result_enc, title_enc, body_enc) trafega cifrado em E2EE.

BEGIN;

-- Função auxiliar de updated_at com search_path fixo
CREATE OR REPLACE FUNCTION public.muse_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- 1. Dispositivos (PCs e futuros clientes do ecossistema)
CREATE TABLE IF NOT EXISTS public.devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_key text NOT NULL,
  name text NOT NULL,
  platform text NOT NULL DEFAULT 'win32',
  capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'online'
    CHECK (status IN ('online', 'offline')),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT devices_user_device_key_unique UNIQUE (user_id, device_key)
);

CREATE INDEX IF NOT EXISTS idx_devices_user_last_seen
  ON public.devices (user_id, last_seen_at DESC);

DROP TRIGGER IF EXISTS trg_devices_updated_at ON public.devices;
CREATE TRIGGER trg_devices_updated_at
  BEFORE UPDATE ON public.devices
  FOR EACH ROW EXECUTE FUNCTION public.muse_set_updated_at();

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS devices_select_own ON public.devices;
CREATE POLICY devices_select_own ON public.devices
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS devices_insert_own ON public.devices;
CREATE POLICY devices_insert_own ON public.devices
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS devices_update_own ON public.devices;
CREATE POLICY devices_update_own ON public.devices
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS devices_delete_own ON public.devices;
CREATE POLICY devices_delete_own ON public.devices
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 2. Fila de Comandos (idempotente, auditável e multi-canal)
CREATE TABLE IF NOT EXISTS public.commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tool text NOT NULL,
  params_enc text NOT NULL DEFAULT '',
  summary_enc text NOT NULL DEFAULT '',
  source_channel text NOT NULL DEFAULT 'desktop'
    CHECK (source_channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system')),
  target_device_id uuid REFERENCES public.devices(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'awaiting_approval', 'approved', 'running', 'completed', 'failed', 'rejected', 'expired')),
  idempotency_key text NOT NULL,
  result_enc text,
  error_message text,
  expires_at timestamptz,
  executed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commands_user_idempotency_unique UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_commands_user_status_created
  ON public.commands (user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commands_target_device_status
  ON public.commands (target_device_id, status)
  WHERE target_device_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_commands_updated_at ON public.commands;
CREATE TRIGGER trg_commands_updated_at
  BEFORE UPDATE ON public.commands
  FOR EACH ROW EXECUTE FUNCTION public.muse_set_updated_at();

ALTER TABLE public.commands ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS commands_select_own ON public.commands;
CREATE POLICY commands_select_own ON public.commands
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS commands_insert_own ON public.commands;
CREATE POLICY commands_insert_own ON public.commands
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS commands_update_own ON public.commands;
CREATE POLICY commands_update_own ON public.commands
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS commands_delete_own ON public.commands;
CREATE POLICY commands_delete_own ON public.commands
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 3. Aprovações humanas para ações sensíveis
CREATE TABLE IF NOT EXISTS public.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  command_id uuid NOT NULL REFERENCES public.commands(id) ON DELETE CASCADE,
  summary_enc text NOT NULL DEFAULT '',
  risk_level text NOT NULL DEFAULT 'medium'
    CHECK (risk_level IN ('low', 'medium', 'high')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  decided_channel text
    CHECK (decided_channel IS NULL OR decided_channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system')),
  decided_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT approvals_command_unique UNIQUE (command_id)
);

CREATE INDEX IF NOT EXISTS idx_approvals_user_status_created
  ON public.approvals (user_id, status, created_at DESC);

ALTER TABLE public.approvals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approvals_select_own ON public.approvals;
CREATE POLICY approvals_select_own ON public.approvals
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS approvals_insert_own ON public.approvals;
CREATE POLICY approvals_insert_own ON public.approvals
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS approvals_update_own ON public.approvals;
CREATE POLICY approvals_update_own ON public.approvals
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- 4. Auditoria append-only (sem segredos nos metadados)
CREATE TABLE IF NOT EXISTS public.audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  command_id uuid REFERENCES public.commands(id) ON DELETE SET NULL,
  event_type text NOT NULL,
  channel text NOT NULL DEFAULT 'desktop'
    CHECK (channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system')),
  actor_device_id uuid REFERENCES public.devices(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_log_user_created
  ON public.audit_log (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_log_command
  ON public.audit_log (command_id)
  WHERE command_id IS NOT NULL;

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS audit_log_select_own ON public.audit_log;
CREATE POLICY audit_log_select_own ON public.audit_log
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS audit_log_insert_own ON public.audit_log;
CREATE POLICY audit_log_insert_own ON public.audit_log
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- Sem política de UPDATE/DELETE em audit_log para preservar trilha append-only.

-- 5. Notificações unificadas entre canais
CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'system'
    CHECK (kind IN ('approval_needed', 'command_done', 'command_failed', 'device_offline', 'system')),
  title_enc text NOT NULL DEFAULT '',
  body_enc text NOT NULL DEFAULT '',
  related_command_id uuid REFERENCES public.commands(id) ON DELETE SET NULL,
  channels_delivered text[] NOT NULL DEFAULT '{}'::text[],
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON public.notifications (user_id, created_at DESC)
  WHERE read_at IS NULL;

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notifications_select_own ON public.notifications;
CREATE POLICY notifications_select_own ON public.notifications
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS notifications_insert_own ON public.notifications;
CREATE POLICY notifications_insert_own ON public.notifications
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS notifications_update_own ON public.notifications;
CREATE POLICY notifications_update_own ON public.notifications
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

COMMIT;
