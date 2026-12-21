-- Proposta de Migration Aditiva: Muse Central Mobile/PWA (21/12/2026)
-- ATENÇÃO: NÃO APLICAR EM PRODUÇÃO SEM APROVAÇÃO EXPLÍCITA DO LUCAS E VALIDAÇÃO EM STAGING.
-- Segurança:
--   1. public.project_status_snapshots: cliente authenticated tem APENAS SELECT do próprio dono;
--      escrita exclusiva via RPC SECURITY DEFINER (service_role).
--   2. public.push_subscriptions: cliente authenticated tem APENAS SELECT do próprio dono;
--      registro e revogação de dispositivo/push via RPCs SECURITY DEFINER com auth.uid().
--   3. Não altera nenhuma tabela da muse-sync nem enfraquece RLS/grants de commands/approvals/audit_log/oauth_*.
--   4. Rollback seguro: DROP TABLE IF EXISTS public.push_subscriptions, public.project_status_snapshots CASCADE;
--      DROP FUNCTION IF EXISTS public.hub_publish_project_status, public.hub_register_push_subscription, public.hub_revoke_push_subscription;

BEGIN;

-- ==================== 1. SNAPSHOTS DE STATUS DO PROJETO ====================
CREATE TABLE IF NOT EXISTS public.project_status_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_key text NOT NULL DEFAULT 'muse-assistente',
  branch text NOT NULL DEFAULT 'main',
  head text NOT NULL DEFAULT '',
  ci_status text NOT NULL DEFAULT 'unknown',
  staging_status text NOT NULL DEFAULT '',
  prod_status text NOT NULL DEFAULT '',
  blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
  next_step text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_status_user_key_unique UNIQUE (user_id, project_key)
);

DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'project_status_snapshots'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.project_status_snapshots', pol.policyname);
  END LOOP;
END;
$$;

ALTER TABLE public.project_status_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.project_status_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.project_status_snapshots TO authenticated;

CREATE POLICY project_status_snapshots_select_own ON public.project_status_snapshots
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ==================== 2. ASSINATURAS PUSH E DISPOSITIVOS MÓVEIS ====================
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_label text NOT NULL DEFAULT 'Celular PWA',
  endpoint text NOT NULL,
  p256dh text NOT NULL DEFAULT '',
  auth_secret_enc text NOT NULL DEFAULT '',
  min_priority text NOT NULL DEFAULT 'important'
    CHECK (min_priority IN ('urgent', 'important', 'info')),
  quiet_hours_enabled boolean NOT NULL DEFAULT true,
  quiet_start text NOT NULL DEFAULT '22:00',
  quiet_end text NOT NULL DEFAULT '07:00',
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT push_subscriptions_user_endpoint_unique UNIQUE (user_id, endpoint)
);

DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'push_subscriptions'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.push_subscriptions', pol.policyname);
  END LOOP;
END;
$$;

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.push_subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.push_subscriptions TO authenticated;

CREATE POLICY push_subscriptions_select_own ON public.push_subscriptions
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Asserção pós-limpeza nas novas tabelas
DO $$
DECLARE
  v_total integer;
  v_bad integer;
BEGIN
  SELECT count(*) INTO v_total
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('project_status_snapshots', 'push_subscriptions');

  SELECT count(*) INTO v_bad
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('project_status_snapshots', 'push_subscriptions')
    AND NOT (
      (tablename = 'project_status_snapshots' AND policyname = 'project_status_snapshots_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[])
      OR (tablename = 'push_subscriptions' AND policyname = 'push_subscriptions_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[])
    );

  IF v_total <> 2 OR v_bad > 0 THEN
    RAISE EXCEPTION 'Migration abortada: policies divergentes nas tabelas PWA (total=%, bad=%).', v_total, v_bad;
  END IF;
END;
$$;

-- ==================== 3. RPCs SECURITY DEFINER ====================

-- 3.1 Publicar snapshot de status (EXCLUSIVO service_role)
CREATE OR REPLACE FUNCTION public.hub_publish_project_status(
  p_user_id uuid,
  p_project_key text DEFAULT 'muse-assistente',
  p_branch text DEFAULT 'main',
  p_head text DEFAULT '',
  p_ci_status text DEFAULT 'unknown',
  p_staging_status text DEFAULT '',
  p_prod_status text DEFAULT '',
  p_blockers jsonb DEFAULT '[]'::jsonb,
  p_next_step text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.project_status_snapshots%ROWTYPE;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Usuário obrigatório.');
  END IF;

  INSERT INTO public.project_status_snapshots (
    user_id, project_key, branch, head, ci_status,
    staging_status, prod_status, blockers, next_step, updated_at
  )
  VALUES (
    p_user_id, left(COALESCE(p_project_key, 'muse-assistente'), 60),
    left(COALESCE(p_branch, 'main'), 80), left(COALESCE(p_head, ''), 40),
    left(COALESCE(p_ci_status, 'unknown'), 40),
    left(COALESCE(p_staging_status, ''), 80), left(COALESCE(p_prod_status, ''), 80),
    COALESCE(p_blockers, '[]'::jsonb), left(COALESCE(p_next_step, ''), 200), now()
  )
  ON CONFLICT (user_id, project_key) DO UPDATE SET
    branch = EXCLUDED.branch,
    head = EXCLUDED.head,
    ci_status = EXCLUDED.ci_status,
    staging_status = EXCLUDED.staging_status,
    prod_status = EXCLUDED.prod_status,
    blockers = EXCLUDED.blockers,
    next_step = EXCLUDED.next_step,
    updated_at = now()
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('ok', true, 'id', v_row.id, 'updatedAt', v_row.updated_at);
END;
$$;

-- 3.2 Registrar / atualizar assinatura push do dispositivo autenticado (auth.uid())
CREATE OR REPLACE FUNCTION public.hub_register_push_subscription(
  p_device_label text,
  p_endpoint text,
  p_p256dh text DEFAULT '',
  p_auth_secret_enc text DEFAULT '',
  p_min_priority text DEFAULT 'important',
  p_quiet_hours_enabled boolean DEFAULT true,
  p_quiet_start text DEFAULT '22:00',
  p_quiet_end text DEFAULT '07:00'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sub public.push_subscriptions%ROWTYPE;
  v_prio text := CASE WHEN p_min_priority IN ('urgent', 'important', 'info') THEN p_min_priority ELSE 'important' END;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;
  IF p_endpoint IS NULL OR p_endpoint NOT LIKE 'https://%' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Endpoint push inválido (exige HTTPS).');
  END IF;

  INSERT INTO public.push_subscriptions (
    user_id, device_label, endpoint, p256dh, auth_secret_enc,
    min_priority, quiet_hours_enabled, quiet_start, quiet_end, revoked_at, updated_at
  )
  VALUES (
    v_uid, left(COALESCE(p_device_label, 'Celular PWA'), 60), left(p_endpoint, 500),
    left(COALESCE(p_p256dh, ''), 200), left(COALESCE(p_auth_secret_enc, ''), 300),
    v_prio, COALESCE(p_quiet_hours_enabled, true),
    left(COALESCE(p_quiet_start, '22:00'), 5), left(COALESCE(p_quiet_end, '07:00'), 5),
    NULL, now()
  )
  ON CONFLICT (user_id, endpoint) DO UPDATE SET
    device_label = EXCLUDED.device_label,
    p256dh = EXCLUDED.p256dh,
    auth_secret_enc = EXCLUDED.auth_secret_enc,
    min_priority = EXCLUDED.min_priority,
    quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
    quiet_start = EXCLUDED.quiet_start,
    quiet_end = EXCLUDED.quiet_end,
    revoked_at = NULL,
    updated_at = now()
  RETURNING * INTO v_sub;

  INSERT INTO public.audit_log (user_id, event_type, channel, metadata)
  VALUES (v_uid, 'pwa.device_registered', 'pwa', jsonb_build_object('subscriptionId', v_sub.id, 'minPriority', v_prio));

  RETURN jsonb_build_object('ok', true, 'subscriptionId', v_sub.id);
END;
$$;

-- 3.3 Revogar dispositivo/assinatura push do próprio usuário
CREATE OR REPLACE FUNCTION public.hub_revoke_push_subscription(
  p_subscription_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sub public.push_subscriptions%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR p_subscription_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado ou ID inválido.');
  END IF;

  UPDATE public.push_subscriptions
  SET revoked_at = now(), updated_at = now()
  WHERE id = p_subscription_id AND user_id = v_uid AND revoked_at IS NULL
  RETURNING * INTO v_sub;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo não encontrado ou já revogado.');
  END IF;

  INSERT INTO public.audit_log (user_id, event_type, channel, metadata)
  VALUES (v_uid, 'pwa.device_revoked', 'pwa', jsonb_build_object('subscriptionId', v_sub.id));

  RETURN jsonb_build_object('ok', true, 'subscriptionId', v_sub.id);
END;
$$;

-- ==================== 4. PERMISSÕES ====================
REVOKE ALL ON FUNCTION public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text) TO service_role;

REVOKE ALL ON FUNCTION public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_revoke_push_subscription(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_revoke_push_subscription(uuid) TO authenticated;

COMMIT;
