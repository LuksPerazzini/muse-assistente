-- Proposta de Migration Aditiva: Muse Central Mobile/PWA (21/12/2026 — Revisão Final)
-- ATENÇÃO: NÃO APLICAR EM PRODUÇÃO SEM APROVAÇÃO EXPLÍCITA DO LUCAS E VALIDAÇÃO EM STAGING.
-- Garantias de segurança:
--   1. public.project_status_snapshots: authenticated tem APENAS SELECT do próprio dono; escrita exclusiva service_role.
--   2. public.push_subscriptions: ZERO grants e ZERO policies para PUBLIC/anon/authenticated;
--      metadados sem endpoint/chaves apenas via hub_list_my_mobile_devices().
--   3. Contrato *_enc imposto no servidor: canal 'pwa' e tools pwa.* exigem prefixo 'e2ee:v2:' em params_enc e summary_enc.
--   4. Validação estrita: canal válido, target_device_id pertencente ao próprio usuário (com resolução automática do
--      dispositivo desktop mais recente para pwa.instruction / pwa.request_revision), provider na allowlist e expires_at futuro.
--   5. Separação executor/PWA: hub_claim_command recusa p_channel = 'pwa' (celular nunca executa comandos do desktop).
--   6. hub_request_approval_revision: transação atômica (trava aprovação + comando, cria revisão cifrada, rejeita original e audita).
--   7. Zero alterações nas tabelas da muse-sync.
--   8. Rollback completo documentado em docs/mobile-pwa-central.md.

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
DECLARE pol RECORD;
BEGIN
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'project_status_snapshots'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.project_status_snapshots', pol.policyname); END LOOP;
END;
$$;

ALTER TABLE public.project_status_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.project_status_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.project_status_snapshots TO authenticated;

CREATE POLICY project_status_snapshots_select_own ON public.project_status_snapshots
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- ==================== 2. ASSINATURAS PUSH (100% FECHADA AO CLIENTE) ====================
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
DECLARE pol RECORD;
BEGIN
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'push_subscriptions'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.push_subscriptions', pol.policyname); END LOOP;
END;
$$;

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.push_subscriptions FROM PUBLIC, anon, authenticated;

DO $$
DECLARE v_total integer; v_bad integer;
BEGIN
  SELECT count(*) INTO v_total FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('project_status_snapshots', 'push_subscriptions');
  SELECT count(*) INTO v_bad FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('project_status_snapshots', 'push_subscriptions')
    AND NOT (
      tablename = 'project_status_snapshots'
      AND policyname = 'project_status_snapshots_select_own'
      AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
    );
  IF v_total <> 1 OR v_bad > 0 THEN
    RAISE EXCEPTION 'Migration abortada: policies divergentes nas tabelas PWA (total=%, bad=%).', v_total, v_bad;
  END IF;
END;
$$;

-- ==================== 3. hub_submit_command ENDURECIDO ====================
CREATE OR REPLACE FUNCTION public.hub_submit_command(
  p_tool text,
  p_params_enc text,
  p_params_hash text,
  p_summary_enc text,
  p_source_channel text DEFAULT 'desktop',
  p_target_device_id uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT '',
  p_expires_at timestamptz DEFAULT NULL,
  p_provider text DEFAULT NULL,
  p_force_approval boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_requires_approval boolean;
  v_risk_level text;
  v_initial_status text;
  v_expires_at timestamptz;
  v_target_device_id uuid := p_target_device_id;
  v_device_ok boolean := false;
  v_cmd public.commands%ROWTYPE;
  v_app public.approvals%ROWTYPE;
  v_existing public.commands%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  IF p_source_channel IS NULL OR p_source_channel NOT IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Canal de origem inválido.');
  END IF;

  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Chave de idempotência obrigatória.');
  END IF;

  IF p_params_hash IS NULL OR length(trim(p_params_hash)) < 32 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Hash de parâmetros obrigatório.');
  END IF;

  IF p_provider IS NOT NULL AND p_provider NOT IN ('google', 'microsoft', 'github', 'meta') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Provedor OAuth inválido.');
  END IF;

  IF p_expires_at IS NOT NULL AND p_expires_at <= now() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Expiração deve ser futura.');
  END IF;

  -- Contrato *_enc imposto no servidor para canal PWA e tools pwa.* (recusa texto puro)
  IF p_source_channel = 'pwa' OR p_tool IN ('pwa.instruction', 'pwa.request_revision') THEN
    IF p_params_enc IS NULL OR p_params_enc NOT LIKE 'e2ee:v2:%' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'params_enc deve estar cifrado (e2ee:v2:) para comandos do PWA.');
    END IF;
    IF p_summary_enc IS NULL OR p_summary_enc NOT LIKE 'e2ee:v2:%' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'summary_enc deve estar cifrado (e2ee:v2:) para comandos do PWA.');
    END IF;
  END IF;

  -- Valida dono de target_device_id quando informado; para pwa.*, resolve automaticamente o desktop mais recente do usuário
  IF v_target_device_id IS NOT NULL THEN
    SELECT EXISTS(
      SELECT 1 FROM public.devices d WHERE d.id = v_target_device_id AND d.user_id = v_uid
    ) INTO v_device_ok;
    IF NOT v_device_ok THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo de destino inválido ou não pertence ao usuário.');
    END IF;
  ELSIF p_tool IN ('pwa.instruction', 'pwa.request_revision') THEN
    SELECT d.id INTO v_target_device_id
    FROM public.devices d
    WHERE d.user_id = v_uid
    ORDER BY d.last_seen_at DESC NULLS LAST, d.created_at DESC
    LIMIT 1;
  END IF;

  IF p_tool IN (
    'tasks.bulk_apply', 'email.send_draft', 'credentials.rotate',
    'gmail.send_mail', 'gcal.create_event', 'outlook.create_event',
    'oauth.revoke'
  ) THEN
    v_requires_approval := true;
    v_risk_level := 'high';
  ELSIF p_tool IN (
    'tasks.delegate', 'device.request_file', 'device.open_outlook_draft',
    'gmail.create_draft', 'outlook.create_draft'
  ) THEN
    v_requires_approval := true;
    v_risk_level := 'medium';
  ELSIF p_tool IN (
    'email.confirm_sent', 'device.get_status', 'device.search_docs',
    'pwa.instruction', 'pwa.request_revision'
  ) THEN
    v_requires_approval := COALESCE(p_force_approval, false);
    v_risk_level := 'low';
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'Ferramenta não permitida.');
  END IF;

  v_expires_at := COALESCE(p_expires_at, now() + interval '15 minutes');
  IF v_expires_at > now() + interval '24 hours' THEN
    v_expires_at := now() + interval '24 hours';
  END IF;

  v_initial_status := CASE WHEN v_requires_approval THEN 'awaiting_approval' ELSE 'pending' END;

  INSERT INTO public.commands (
    user_id, tool, params_enc, params_hash, summary_enc,
    source_channel, target_device_id, status, idempotency_key, expires_at
  )
  VALUES (
    v_uid, p_tool, COALESCE(p_params_enc, ''), trim(p_params_hash), COALESCE(p_summary_enc, ''),
    p_source_channel, v_target_device_id, v_initial_status, trim(p_idempotency_key), v_expires_at
  )
  ON CONFLICT (user_id, idempotency_key) DO NOTHING
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    SELECT * INTO v_existing
    FROM public.commands
    WHERE user_id = v_uid AND idempotency_key = trim(p_idempotency_key);
    RETURN jsonb_build_object('ok', true, 'deduplicated', true, 'command', to_jsonb(v_existing));
  END IF;

  IF v_requires_approval THEN
    INSERT INTO public.approvals (
      user_id, command_id, summary_enc, risk_level, status,
      tool, provider, params_hash, expires_at
    )
    VALUES (
      v_uid, v_cmd.id, COALESCE(p_summary_enc, ''), v_risk_level, 'pending',
      p_tool, p_provider, trim(p_params_hash), v_expires_at
    )
    RETURNING * INTO v_app;
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    v_uid, v_cmd.id, 'command.created', p_source_channel,
    jsonb_build_object('tool', p_tool, 'status', v_initial_status, 'requiresApproval', v_requires_approval, 'riskLevel', v_risk_level, 'hasTargetDevice', (v_target_device_id IS NOT NULL))
  );

  RETURN jsonb_build_object(
    'ok', true,
    'deduplicated', false,
    'command', to_jsonb(v_cmd),
    'approval', CASE WHEN v_requires_approval THEN to_jsonb(v_app) ELSE NULL END
  );
END;
$$;

-- ==================== 4. hub_claim_command (SEPARA EXECUTOR DESKTOP DE SESSÃO PWA) ====================
CREATE OR REPLACE FUNCTION public.hub_claim_command(
  p_command_id uuid,
  p_channel text DEFAULT 'desktop',
  p_expected_params_hash text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_lease uuid := gen_random_uuid();
  v_cmd public.commands%ROWTYPE;
  v_exp_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  -- Separação de papéis: sessão PWA (celular) NUNCA pode reivindicar execução de comandos
  IF p_channel IS NULL OR p_channel NOT IN ('desktop', 'system') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Somente o executor desktop/system pode reivindicar comandos.');
  END IF;

  UPDATE public.commands
  SET status = 'expired'
  WHERE id = p_command_id
    AND user_id = v_uid
    AND status IN ('pending', 'approved')
    AND expires_at IS NOT NULL
    AND expires_at <= now()
  RETURNING id INTO v_exp_id;

  IF FOUND THEN
    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
    VALUES (v_uid, v_exp_id, 'command.expired', p_channel, '{}'::jsonb);
    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Comando expirado.');
  END IF;

  UPDATE public.commands
  SET status = 'running',
      execution_lease = v_lease,
      lease_expires_at = now() + interval '5 minutes',
      approval_consumed_at = CASE WHEN status = 'approved' THEN now() ELSE approval_consumed_at END
  WHERE id = p_command_id
    AND user_id = v_uid
    AND (expires_at IS NULL OR expires_at > now())
    AND (p_expected_params_hash IS NULL OR params_hash = p_expected_params_hash)
    AND (
      (
        status = 'approved'
        AND length(params_hash) >= 32
        AND EXISTS (
          SELECT 1 FROM public.approvals a
          WHERE a.command_id = public.commands.id
            AND a.user_id = v_uid
            AND a.tool = public.commands.tool
            AND a.tool <> ''
            AND a.params_hash = public.commands.params_hash
            AND a.status = 'approved'
            AND a.consumed_at IS NULL
            AND a.expires_at > now()
        )
      )
      OR (
        status = 'pending'
        AND tool IN (
          'email.confirm_sent', 'device.get_status', 'device.search_docs',
          'pwa.instruction', 'pwa.request_revision'
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.approvals a
          WHERE a.command_id = public.commands.id
        )
      )
    )
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando indisponível para execução, sem aprovação válida ou ferramenta não autorizada.');
  END IF;

  UPDATE public.approvals
  SET consumed_at = now(), consumed_by = p_channel
  WHERE command_id = v_cmd.id
    AND user_id = v_uid
    AND status = 'approved'
    AND consumed_at IS NULL;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, 'command.claimed', p_channel, jsonb_build_object('tool', v_cmd.tool));

  RETURN jsonb_build_object('ok', true, 'lease', v_lease, 'command', to_jsonb(v_cmd));
END;
$$;

-- ==================== 5. RPC ATÔMICA PARA PEDIR CORREÇÃO (COM target_device_id + e2ee:v2) ====================
CREATE OR REPLACE FUNCTION public.hub_request_approval_revision(
  p_approval_id uuid,
  p_params_enc text,
  p_params_hash text,
  p_summary_enc text,
  p_idempotency_key text,
  p_channel text DEFAULT 'pwa'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_app public.approvals%ROWTYPE;
  v_cmd public.commands%ROWTYPE;
  v_rev_cmd public.commands%ROWTYPE;
  v_target_device_id uuid;
  v_cmd_rows integer;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Canal inválido.');
  END IF;
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Chave de idempotência obrigatória.');
  END IF;
  IF p_params_hash IS NULL OR length(trim(p_params_hash)) < 32 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Hash de parâmetros obrigatório.');
  END IF;
  IF p_params_enc IS NULL OR p_params_enc NOT LIKE 'e2ee:v2:%' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'params_enc da revisão deve estar cifrado (e2ee:v2:).');
  END IF;
  IF p_summary_enc IS NULL OR p_summary_enc NOT LIKE 'e2ee:v2:%' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'summary_enc da revisão deve estar cifrado (e2ee:v2:).');
  END IF;

  SELECT * INTO v_app FROM public.approvals WHERE id = p_approval_id AND user_id = v_uid FOR UPDATE;
  IF NOT FOUND OR v_app.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Aprovação não encontrada ou já decidida.');
  END IF;

  SELECT * INTO v_cmd FROM public.commands WHERE id = v_app.command_id AND user_id = v_uid FOR UPDATE;
  IF NOT FOUND OR v_cmd.status <> 'awaiting_approval' THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando vinculado não está aguardando aprovação.');
  END IF;

  IF v_app.expires_at <= now() OR (v_cmd.expires_at IS NOT NULL AND v_cmd.expires_at <= now()) THEN
    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Esta solicitação expirou.');
  END IF;

  -- Herda target_device_id do comando original ou resolve o dispositivo desktop mais recente do usuário
  v_target_device_id := v_cmd.target_device_id;
  IF v_target_device_id IS NULL THEN
    SELECT d.id INTO v_target_device_id
    FROM public.devices d
    WHERE d.user_id = v_uid
    ORDER BY d.last_seen_at DESC NULLS LAST, d.created_at DESC
    LIMIT 1;
  END IF;

  INSERT INTO public.commands (
    user_id, tool, params_enc, params_hash, summary_enc,
    source_channel, target_device_id, status, idempotency_key, expires_at
  )
  VALUES (
    v_uid, 'pwa.request_revision', p_params_enc, trim(p_params_hash), p_summary_enc,
    p_channel, v_target_device_id, 'pending', trim(p_idempotency_key), now() + interval '24 hours'
  )
  ON CONFLICT (user_id, idempotency_key) DO NOTHING
  RETURNING * INTO v_rev_cmd;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Pedido de revisão já registrado para esta chave.');
  END IF;

  UPDATE public.commands
  SET status = 'rejected'
  WHERE id = v_cmd.id AND user_id = v_uid AND status = 'awaiting_approval';
  GET DIAGNOSTICS v_cmd_rows = ROW_COUNT;
  IF v_cmd_rows <> 1 THEN
    RAISE EXCEPTION 'Falha atômica ao atualizar comando original.';
  END IF;

  UPDATE public.approvals
  SET status = 'rejected', decided_channel = p_channel, decided_at = now()
  WHERE id = v_app.id AND user_id = v_uid AND status = 'pending';

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    v_uid, v_cmd.id, 'approval.revision_requested', p_channel,
    jsonb_build_object('approvalId', v_app.id, 'revisionCommandId', v_rev_cmd.id, 'tool', v_cmd.tool)
  );

  RETURN jsonb_build_object('ok', true, 'approvalId', v_app.id, 'revisionCommandId', v_rev_cmd.id, 'targetDeviceId', v_target_device_id);
END;
$$;

-- ==================== 6. RPCs DE STATUS E PUSH ====================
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
DECLARE v_row public.project_status_snapshots%ROWTYPE;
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
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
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

CREATE OR REPLACE FUNCTION public.hub_revoke_push_subscription(p_subscription_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE v_uid uuid := auth.uid(); v_sub public.push_subscriptions%ROWTYPE;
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

CREATE OR REPLACE FUNCTION public.hub_list_my_mobile_devices()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE v_uid uuid := auth.uid(); v_items jsonb;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'deviceLabel', device_label, 'minPriority', min_priority,
    'quietHoursEnabled', quiet_hours_enabled, 'quietStart', quiet_start,
    'quietEnd', quiet_end, 'revokedAt', revoked_at, 'updatedAt', updated_at
  ) ORDER BY updated_at DESC), '[]'::jsonb)
  INTO v_items
  FROM public.push_subscriptions
  WHERE user_id = v_uid;
  RETURN jsonb_build_object('ok', true, 'devices', v_items);
END;
$$;

-- ==================== 7. PERMISSÕES ====================
REVOKE ALL ON FUNCTION public.hub_request_approval_revision(uuid, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_request_approval_revision(uuid, text, text, text, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text) TO service_role;

REVOKE ALL ON FUNCTION public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_revoke_push_subscription(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_revoke_push_subscription(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_list_my_mobile_devices() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_list_my_mobile_devices() TO authenticated;

COMMIT;
