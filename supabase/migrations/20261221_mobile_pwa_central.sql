-- Proposta de Migration Aditiva: Muse Central Mobile/PWA (21/12/2026 — Revisão P0/P1)
-- ATENÇÃO: NÃO APLICAR EM PRODUÇÃO SEM APROVAÇÃO EXPLÍCITA DO LUCAS E VALIDAÇÃO EM STAGING.
-- Garantias de segurança:
--   1. public.devices endurecida: escrita direta revogada de PUBLIC/anon/authenticated;
--      ciclo de vida exclusivamente via RPCs SECURITY DEFINER (hub_register_device com e2ee_check_enc opcional,
--      hub_device_heartbeat, hub_mark_device_offline).
--   2. pwa.request_revision BLOQUEADA em hub_submit_command direto (criação exclusivamente atômica via hub_request_approval_revision).
--   3. Alvo falha fechado: 0 desktops -> deviceOffline; >1 desktops sem p_target_device_id -> multipleDesktops;
--      revisão NUNCA faz fallback silencioso para outro desktop.
--   4. Lease robusto: hub_renew_command_lease para handlers longos, reclaim seguro apenas para tools idempotentes não-sensíveis,
--      transição para 'unknown' em lease expirado de comando sensível e hub_finish_command idempotente.
--   5. Validação canônica RFC 4648 de e2ee:v2 em params_enc, summary_enc e e2ee_check_enc.
--   6. push_subscriptions com ZERO grants e ZERO policies para PUBLIC/anon/authenticated.
--   7. Zero alterações nas tabelas da muse-sync. Rollback transacional seguro em supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql.

BEGIN;

-- ==================== 1. IDENTIDADE, SEED E2EE E HARDENING DE public.devices ====================
ALTER TABLE public.devices
  ADD COLUMN IF NOT EXISTS device_type text NOT NULL DEFAULT 'desktop'
    CHECK (device_type IN ('desktop', 'mobile', 'pwa'));

ALTER TABLE public.devices
  ADD COLUMN IF NOT EXISTS e2ee_check_enc text NOT NULL DEFAULT '';

ALTER TABLE public.commands
  ADD COLUMN IF NOT EXISTS claimed_by_device_id uuid REFERENCES public.devices(id) ON DELETE SET NULL;

ALTER TABLE public.commands
  ADD COLUMN IF NOT EXISTS last_finished_lease uuid;

DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'devices'
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON public.devices', pol.policyname); END LOOP;
END;
$$;

ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.devices FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.devices TO authenticated;

CREATE POLICY devices_select_own ON public.devices
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DO $$
DECLARE v_total integer; v_bad integer;
BEGIN
  SELECT count(*) INTO v_total FROM pg_policies WHERE schemaname = 'public' AND tablename = 'devices';
  SELECT count(*) INTO v_bad FROM pg_policies WHERE schemaname = 'public' AND tablename = 'devices'
    AND NOT (policyname = 'devices_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[]);
  IF v_total <> 1 OR v_bad > 0 THEN
    RAISE EXCEPTION 'Migration abortada: policies divergentes em public.devices (total=%, bad=%).', v_total, v_bad;
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.hub_register_device(text, text, text, text, jsonb);
CREATE OR REPLACE FUNCTION public.hub_register_device(
  p_device_key text,
  p_name text DEFAULT 'PC Windows',
  p_platform text DEFAULT 'win32',
  p_device_type text DEFAULT 'desktop',
  p_capabilities jsonb DEFAULT '[]'::jsonb,
  p_e2ee_check_enc text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_e2ee_re constant text := '^e2ee:v2:[A-Za-z0-9+/]{16}:(?:[A-Za-z0-9+/]{4}){5,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$';
  v_key text := left(trim(COALESCE(p_device_key, '')), 120);
  v_platform text := lower(left(trim(COALESCE(p_platform, 'win32')), 32));
  v_type text := lower(trim(COALESCE(p_device_type, 'desktop')));
  v_seed text := NULLIF(trim(COALESCE(p_e2ee_check_enc, '')), '');
  v_existing public.devices%ROWTYPE;
  v_dev public.devices%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF length(v_key) < 4 THEN RETURN jsonb_build_object('ok', false, 'error', 'device_key obrigatório (mínimo 4 caracteres).'); END IF;
  IF v_type NOT IN ('desktop', 'mobile', 'pwa') THEN RETURN jsonb_build_object('ok', false, 'error', 'device_type inválido.'); END IF;
  IF v_type = 'desktop' AND v_platform NOT IN ('win32', 'darwin', 'linux') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo desktop exige plataforma desktop válida (win32/darwin/linux).');
  END IF;
  IF v_type <> 'desktop' AND v_seed IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Somente dispositivos desktop podem registrar amostra inicial e2ee_check_enc.');
  END IF;
  IF v_seed IS NOT NULL AND v_seed !~ v_e2ee_re THEN
    RETURN jsonb_build_object('ok', false, 'error', 'e2ee_check_enc deve ser um envelope e2ee:v2 canônico válido.');
  END IF;

  -- Primeiro tenta INSERT atômico com ON CONFLICT DO NOTHING para eliminar corrida de primeiro registro:
  -- somente 1 concorrente vence o INSERT; qualquer perdedor cai no caminho SELECT ... FOR UPDATE abaixo
  -- e passa por todas as validações de device_type, platform e seed divergente (zero ok falso).
  INSERT INTO public.devices (
    user_id, device_key, name, platform, device_type, capabilities, e2ee_check_enc, status, last_seen_at
  )
  VALUES (
    v_uid, v_key, left(COALESCE(NULLIF(trim(p_name), ''), 'PC Windows'), 120),
    v_platform, v_type,
    CASE WHEN jsonb_typeof(p_capabilities) = 'array' THEN p_capabilities ELSE '[]'::jsonb END,
    CASE WHEN v_type = 'desktop' THEN COALESCE(v_seed, '') ELSE '' END, 'online', now()
  )
  ON CONFLICT (user_id, device_key) DO NOTHING
  RETURNING * INTO v_dev;

  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'created', true, 'device', to_jsonb(v_dev));
  END IF;

  SELECT * INTO v_existing FROM public.devices WHERE user_id = v_uid AND device_key = v_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Conflito concorrente ao registrar dispositivo; tente novamente.');
  END IF;
  IF v_existing.device_type <> v_type THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Não é permitido alterar device_type após o registro inicial (incluindo promoção mobile/pwa para desktop).');
  END IF;
  IF v_existing.platform <> v_platform THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Não é permitido alterar platform após o registro inicial.');
  END IF;
  IF v_existing.e2ee_check_enc <> '' AND v_seed IS NOT NULL AND v_seed <> v_existing.e2ee_check_enc THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'seedConflict', true, 'error', 'e2ee_check_enc já definido (write-once); tentativa de sobrescrever com seed divergente recusada.');
  END IF;

  UPDATE public.devices
  SET name = left(COALESCE(NULLIF(trim(p_name), ''), 'PC Windows'), 120),
      capabilities = CASE WHEN jsonb_typeof(p_capabilities) = 'array' THEN p_capabilities ELSE '[]'::jsonb END,
      e2ee_check_enc = CASE WHEN public.devices.e2ee_check_enc = '' AND public.devices.device_type = 'desktop' AND v_seed IS NOT NULL THEN v_seed ELSE public.devices.e2ee_check_enc END,
      status = 'online',
      last_seen_at = now()
  WHERE id = v_existing.id
  RETURNING * INTO v_dev;

  RETURN jsonb_build_object('ok', true, 'created', false, 'device', to_jsonb(v_dev));
END;
$$;

CREATE OR REPLACE FUNCTION public.hub_device_heartbeat(p_device_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_uid uuid := auth.uid(); v_key text := left(trim(COALESCE(p_device_key, '')), 120); v_dev public.devices%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR length(v_key) < 4 THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado ou device_key inválido.'); END IF;
  UPDATE public.devices SET status = 'online', last_seen_at = now() WHERE user_id = v_uid AND device_key = v_key RETURNING * INTO v_dev;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo não registrado.'); END IF;
  RETURN jsonb_build_object('ok', true, 'device', to_jsonb(v_dev));
END;
$$;

CREATE OR REPLACE FUNCTION public.hub_mark_device_offline(p_device_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_uid uuid := auth.uid(); v_key text := left(trim(COALESCE(p_device_key, '')), 120); v_dev public.devices%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR length(v_key) < 4 THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado ou device_key inválido.'); END IF;
  UPDATE public.devices SET status = 'offline' WHERE user_id = v_uid AND device_key = v_key RETURNING * INTO v_dev;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo não registrado.'); END IF;
  RETURN jsonb_build_object('ok', true, 'device', to_jsonb(v_dev));
END;
$$;

-- ==================== 2. SNAPSHOTS DE STATUS DO PROJETO ====================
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

-- ==================== 3. ASSINATURAS PUSH (100% FECHADA AO CLIENTE) ====================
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

-- ==================== 4. hub_submit_command (FECHA BYPASS pwa.request_revision DIRETO) ====================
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
  v_e2ee_re constant text := '^e2ee:v2:[A-Za-z0-9+/]{16}:(?:[A-Za-z0-9+/]{4}){5,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$';
  v_requires_approval boolean;
  v_risk_level text;
  v_initial_status text;
  v_expires_at timestamptz;
  v_target_device_id uuid := p_target_device_id;
  v_device_ok boolean := false;
  v_eligible_count integer := 0;
  v_cmd public.commands%ROWTYPE;
  v_app public.approvals%ROWTYPE;
  v_existing public.commands%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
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

  -- pwa.request_revision só pode ser criada atomicamente por hub_request_approval_revision (nunca via submit direto)
  IF p_tool = 'pwa.request_revision' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'pwa.request_revision deve ser criada exclusivamente via hub_request_approval_revision.');
  END IF;

  -- Separação estrita de canais: pwa.instruction só via canal 'pwa'; canal 'pwa' só submete pwa.instruction
  IF p_tool = 'pwa.instruction' AND p_source_channel <> 'pwa' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'pwa.instruction exige canal de origem pwa.');
  END IF;
  IF p_source_channel = 'pwa' AND p_tool <> 'pwa.instruction' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Canal PWA só pode submeter pwa.instruction via hub_submit_command.');
  END IF;

  -- Contrato estrutural canônico e2ee:v2 imposto no servidor:
  -- * Canal PWA exige params_enc e summary_enc preenchidos em e2ee:v2 canônico.
  -- * Demais canais: qualquer valor não-vazio em params_enc/summary_enc também deve ser e2ee:v2 canônico (bloqueia plaintext no servidor).
  IF p_source_channel = 'pwa' OR p_tool = 'pwa.instruction' THEN
    IF p_params_enc IS NULL OR p_params_enc !~ v_e2ee_re THEN
      RETURN jsonb_build_object('ok', false, 'error', 'params_enc deve ser um envelope e2ee:v2 canônico válido.');
    END IF;
    IF p_summary_enc IS NULL OR p_summary_enc !~ v_e2ee_re THEN
      RETURN jsonb_build_object('ok', false, 'error', 'summary_enc deve ser um envelope e2ee:v2 canônico válido.');
    END IF;
  ELSE
    IF p_params_enc IS NOT NULL AND p_params_enc <> '' AND p_params_enc !~ v_e2ee_re THEN
      RETURN jsonb_build_object('ok', false, 'error', 'params_enc não-vazio deve ser um envelope e2ee:v2 canônico (texto puro recusado).');
    END IF;
    IF p_summary_enc IS NOT NULL AND p_summary_enc <> '' AND p_summary_enc !~ v_e2ee_re THEN
      RETURN jsonb_build_object('ok', false, 'error', 'summary_enc não-vazio deve ser um envelope e2ee:v2 canônico (texto puro recusado).');
    END IF;
  END IF;

  -- Alvo falha fechado + seleção explícita em múltiplos desktops
  IF v_target_device_id IS NOT NULL THEN
    SELECT EXISTS(
      SELECT 1 FROM public.devices d
      WHERE d.id = v_target_device_id AND d.user_id = v_uid AND d.device_type = 'desktop'
        AND d.status = 'online' AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes'
    ) INTO v_device_ok;
    IF NOT v_device_ok THEN
      RETURN jsonb_build_object('ok', false, 'deviceOffline', true, 'error', 'Dispositivo desktop de destino inválido, offline ou inativo.');
    END IF;
  ELSIF p_tool = 'pwa.instruction' THEN
    SELECT count(*) INTO v_eligible_count
    FROM public.devices d
    WHERE d.user_id = v_uid AND d.device_type = 'desktop' AND d.status = 'online'
      AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes';
    IF v_eligible_count = 0 THEN
      RETURN jsonb_build_object('ok', false, 'deviceOffline', true, 'error', 'Nenhum dispositivo desktop online e ativo encontrado para receber o comando.');
    END IF;
    IF v_eligible_count > 1 THEN
      RETURN jsonb_build_object('ok', false, 'multipleDesktops', true, 'error', 'Múltiplos desktops online encontrados; selecione explicitamente o dispositivo alvo (p_target_device_id).');
    END IF;
    SELECT d.id INTO v_target_device_id FROM public.devices d
    WHERE d.user_id = v_uid AND d.device_type = 'desktop' AND d.status = 'online'
      AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes' LIMIT 1;
  END IF;

  IF p_tool IN ('tasks.bulk_apply', 'email.send_draft', 'credentials.rotate', 'gmail.send_mail', 'gcal.create_event', 'outlook.create_event', 'oauth.revoke') THEN
    v_requires_approval := true; v_risk_level := 'high';
  ELSIF p_tool IN ('tasks.delegate', 'device.request_file', 'device.open_outlook_draft', 'gmail.create_draft', 'outlook.create_draft') THEN
    v_requires_approval := true; v_risk_level := 'medium';
  ELSIF p_tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs', 'pwa.instruction') THEN
    v_requires_approval := COALESCE(p_force_approval, false); v_risk_level := 'low';
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'Ferramenta não permitida.');
  END IF;

  v_expires_at := COALESCE(p_expires_at, now() + interval '15 minutes');
  IF v_expires_at > now() + interval '24 hours' THEN v_expires_at := now() + interval '24 hours'; END IF;
  v_initial_status := CASE WHEN v_requires_approval THEN 'awaiting_approval' ELSE 'pending' END;

  INSERT INTO public.commands (user_id, tool, params_enc, params_hash, summary_enc, source_channel, target_device_id, status, idempotency_key, expires_at)
  VALUES (v_uid, p_tool, COALESCE(p_params_enc, ''), trim(p_params_hash), COALESCE(p_summary_enc, ''), p_source_channel, v_target_device_id, v_initial_status, trim(p_idempotency_key), v_expires_at)
  ON CONFLICT (user_id, idempotency_key) DO NOTHING RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    SELECT * INTO v_existing FROM public.commands WHERE user_id = v_uid AND idempotency_key = trim(p_idempotency_key);
    IF v_existing.tool <> p_tool OR v_existing.params_hash <> trim(p_params_hash) THEN
      RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Chave de idempotência já utilizada para ferramenta ou parâmetros divergentes.');
    END IF;
    RETURN jsonb_build_object('ok', true, 'deduplicated', true, 'command', to_jsonb(v_existing));
  END IF;

  IF v_requires_approval THEN
    INSERT INTO public.approvals (user_id, command_id, summary_enc, risk_level, status, tool, provider, params_hash, expires_at)
    VALUES (v_uid, v_cmd.id, COALESCE(p_summary_enc, ''), v_risk_level, 'pending', p_tool, p_provider, trim(p_params_hash), v_expires_at)
    RETURNING * INTO v_app;
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, 'command.created', p_source_channel, jsonb_build_object('tool', p_tool, 'status', v_initial_status, 'requiresApproval', v_requires_approval, 'riskLevel', v_risk_level, 'hasTargetDevice', (v_target_device_id IS NOT NULL)));

  RETURN jsonb_build_object('ok', true, 'deduplicated', false, 'command', to_jsonb(v_cmd), 'approval', CASE WHEN v_requires_approval THEN to_jsonb(v_app) ELSE NULL END);
END;
$$;

-- ==================== 5. hub_claim_command (RECLAIM SEGURO + LEASE EXPIRADO DE SENSÍVEL -> UNKNOWN) ====================
DROP FUNCTION IF EXISTS public.hub_claim_command(uuid, text, text);
CREATE OR REPLACE FUNCTION public.hub_claim_command(
  p_command_id uuid,
  p_channel text DEFAULT 'desktop',
  p_expected_params_hash text DEFAULT NULL,
  p_device_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_lease uuid := gen_random_uuid();
  v_device_ok boolean := false;
  v_cmd public.commands%ROWTYPE;
  v_exp_id uuid;
  v_unk_id uuid;
  v_was_reclaim boolean := false;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('desktop', 'system') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Somente o executor desktop/system pode reivindicar comandos.');
  END IF;

  IF p_device_id IS NOT NULL THEN
    SELECT EXISTS(
      SELECT 1 FROM public.devices d
      WHERE d.id = p_device_id AND d.user_id = v_uid AND d.device_type = 'desktop'
        AND d.status = 'online' AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes'
    ) INTO v_device_ok;
    IF NOT v_device_ok THEN RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo reclamante inválido, não-desktop ou offline.'); END IF;
  END IF;

  -- Expira pending/approved vencidos (respeitando target_device_id antes de mutar estado)
  UPDATE public.commands SET status = 'expired'
  WHERE id = p_command_id AND user_id = v_uid AND status IN ('pending', 'approved')
    AND (target_device_id IS NULL OR (p_device_id IS NOT NULL AND target_device_id = p_device_id))
    AND expires_at IS NOT NULL AND expires_at <= now()
  RETURNING id INTO v_exp_id;
  IF FOUND THEN
    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata) VALUES (v_uid, v_exp_id, 'command.expired', p_channel, '{}'::jsonb);
    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Comando expirado.');
  END IF;

  -- Comando sensível OU não-reclaimável (inclui email.confirm_sent) cujo lease expirou NUNCA reexecuta -> vira 'unknown'
  -- Valida target_device_id ANTES de mutar estado para evitar interferência de outro desktop
  UPDATE public.commands
  SET status = 'unknown',
      error_message = 'Lease expirado em comando sensível/não-reclaimável; resultado desconhecido.',
      execution_lease = NULL,
      lease_expires_at = NULL
  WHERE id = p_command_id
    AND user_id = v_uid
    AND status = 'running'
    AND (target_device_id IS NULL OR (p_device_id IS NOT NULL AND target_device_id = p_device_id))
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at <= now()
    AND (
      approval_consumed_at IS NOT NULL
      OR tool NOT IN ('device.get_status', 'device.search_docs', 'pwa.instruction', 'pwa.request_revision')
    )
  RETURNING id INTO v_unk_id;
  IF FOUND THEN
    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
    VALUES (v_uid, v_unk_id, 'command.lease_expired_unknown', p_channel, jsonb_build_object('deviceId', p_device_id));
    RETURN jsonb_build_object('ok', false, 'unknown', true, 'error', 'Lease de comando sensível/não-reclaimável expirou; marcado como unknown sem reexecução automática.');
  END IF;

  -- Comando idempotente em running cujo lease E expires_at (TTL) venceram (ex.: TTL == 5 min) -> sai de running para 'expired'
  UPDATE public.commands
  SET status = 'expired',
      execution_lease = NULL,
      lease_expires_at = NULL
  WHERE id = p_command_id
    AND user_id = v_uid
    AND status = 'running'
    AND approval_consumed_at IS NULL
    AND (target_device_id IS NULL OR (p_device_id IS NOT NULL AND target_device_id = p_device_id))
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at <= now()
    AND expires_at IS NOT NULL
    AND expires_at <= now()
    AND tool IN ('device.get_status', 'device.search_docs', 'pwa.instruction', 'pwa.request_revision')
  RETURNING id INTO v_exp_id;
  IF FOUND THEN
    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
    VALUES (v_uid, v_exp_id, 'command.expired', p_channel, jsonb_build_object('fromRunning', true, 'deviceId', p_device_id));
    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Comando em execução expirou (lease e TTL vencidos).');
  END IF;

  SELECT (status = 'running') INTO v_was_reclaim FROM public.commands WHERE id = p_command_id AND user_id = v_uid;

  UPDATE public.commands
  SET status = 'running',
      execution_lease = v_lease,
      lease_expires_at = now() + interval '5 minutes',
      claimed_by_device_id = p_device_id,
      approval_consumed_at = CASE WHEN status = 'approved' THEN now() ELSE approval_consumed_at END
  WHERE id = p_command_id AND user_id = v_uid AND (expires_at IS NULL OR expires_at > now())
    AND (p_expected_params_hash IS NULL OR params_hash = p_expected_params_hash)
    AND (
      (
        status = 'approved' AND p_device_id IS NOT NULL AND (target_device_id IS NULL OR target_device_id = p_device_id)
        AND length(params_hash) >= 32 AND EXISTS (
          SELECT 1 FROM public.approvals a
          WHERE a.command_id = public.commands.id AND a.user_id = v_uid AND a.tool = public.commands.tool AND a.tool <> ''
            AND a.params_hash = public.commands.params_hash AND a.status = 'approved' AND a.consumed_at IS NULL AND a.expires_at > now()
        )
      )
      OR (
        status = 'pending' AND tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs', 'pwa.instruction', 'pwa.request_revision')
        AND ((target_device_id IS NULL AND tool NOT IN ('pwa.instruction', 'pwa.request_revision')) OR (target_device_id IS NOT NULL AND p_device_id IS NOT NULL AND target_device_id = p_device_id))
        AND NOT EXISTS (SELECT 1 FROM public.approvals a WHERE a.command_id = public.commands.id)
      )
      -- Reclaim seguro SOMENTE para tools idempotentes não-sensíveis com lease expirado
      OR (
        status = 'running'
        AND approval_consumed_at IS NULL
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at <= now()
        AND tool IN ('device.get_status', 'device.search_docs', 'pwa.instruction', 'pwa.request_revision')
        AND ((target_device_id IS NULL AND tool NOT IN ('pwa.instruction', 'pwa.request_revision')) OR (target_device_id IS NOT NULL AND p_device_id IS NOT NULL AND target_device_id = p_device_id))
        AND NOT EXISTS (SELECT 1 FROM public.approvals a WHERE a.command_id = public.commands.id)
      )
    )
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando indisponível, dispositivo ausente/divergente, sem aprovação válida ou ferramenta não autorizada.');
  END IF;

  UPDATE public.approvals SET consumed_at = now(), consumed_by = p_channel
  WHERE command_id = v_cmd.id AND user_id = v_uid AND status = 'approved' AND consumed_at IS NULL;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, CASE WHEN COALESCE(v_was_reclaim, false) THEN 'command.reclaimed' ELSE 'command.claimed' END, p_channel, jsonb_build_object('tool', v_cmd.tool, 'deviceId', p_device_id));

  RETURN jsonb_build_object('ok', true, 'lease', v_lease, 'reclaimed', COALESCE(v_was_reclaim, false), 'command', to_jsonb(v_cmd));
END;
$$;

-- Renovação de lease para handlers longos
CREATE OR REPLACE FUNCTION public.hub_renew_command_lease(
  p_command_id uuid,
  p_lease uuid,
  p_device_id uuid,
  p_channel text DEFAULT 'desktop'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_new_exp timestamptz;
BEGIN
  IF v_uid IS NULL OR p_command_id IS NULL OR p_lease IS NULL OR p_device_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros inválidos para renovação de lease.');
  END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('desktop', 'system') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Canal inválido.');
  END IF;

  UPDATE public.commands
  SET lease_expires_at = now() + interval '5 minutes'
  WHERE id = p_command_id
    AND user_id = v_uid
    AND status = 'running'
    AND execution_lease = p_lease
    AND claimed_by_device_id = p_device_id
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at > now()
  RETURNING lease_expires_at INTO v_new_exp;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Lease inválido, expirado ou dispositivo divergente.');
  END IF;

  RETURN jsonb_build_object('ok', true, 'leaseExpiresAt', v_new_exp);
END;
$$;

-- ==================== 6. hub_finish_command (IDEMPOTENTE + LEASE EXPIRADO -> UNKNOWN TRATÁVEL) ====================
DROP FUNCTION IF EXISTS public.hub_finish_command(uuid, uuid, text, text, text, text);
CREATE OR REPLACE FUNCTION public.hub_finish_command(
  p_command_id uuid,
  p_lease uuid,
  p_status text,
  p_result_enc text DEFAULT NULL,
  p_error_message text DEFAULT NULL,
  p_channel text DEFAULT 'desktop',
  p_device_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_cmd public.commands%ROWTYPE;
  v_existing public.commands%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF p_channel IS NULL OR p_channel NOT IN ('desktop', 'system') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Somente o executor desktop/system pode finalizar comandos.');
  END IF;
  IF p_status NOT IN ('completed', 'failed', 'unknown') OR p_lease IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros de finalização inválidos.');
  END IF;

  -- Finalização normal com lease ativo e dispositivo validado
  UPDATE public.commands
  SET status = p_status,
      result_enc = p_result_enc,
      error_message = CASE WHEN p_error_message IS NULL THEN NULL ELSE left(p_error_message, 240) END,
      executed_at = CASE WHEN p_status = 'completed' THEN now() ELSE executed_at END,
      last_finished_lease = p_lease,
      execution_lease = NULL,
      lease_expires_at = NULL
  WHERE id = p_command_id AND user_id = v_uid AND status = 'running' AND execution_lease = p_lease
    AND lease_expires_at IS NOT NULL AND lease_expires_at > now()
    AND (
      (claimed_by_device_id IS NOT NULL AND p_device_id IS NOT NULL AND claimed_by_device_id = p_device_id)
      OR (claimed_by_device_id IS NULL AND p_device_id IS NULL AND target_device_id IS NULL AND tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs'))
    )
  RETURNING * INTO v_cmd;

  IF FOUND THEN
    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
    VALUES (v_uid, v_cmd.id, CASE WHEN p_status = 'completed' THEN 'command.completed' WHEN p_status = 'unknown' THEN 'command.unknown' ELSE 'command.failed' END,
      p_channel, jsonb_build_object('tool', v_cmd.tool, 'outcome', p_status, 'deviceId', p_device_id));
    RETURN jsonb_build_object('ok', true, 'idempotent', false, 'command', to_jsonb(v_cmd));
  END IF;

  -- Verifica se o comando tem mesmo lease expirado -> permite transição explícita para 'unknown' (inclusive par nulo em tools seguras/órfãs)
  IF p_status = 'unknown' THEN
    UPDATE public.commands
    SET status = 'unknown',
        error_message = COALESCE(left(p_error_message, 240), 'Lease expirado durante execução; desfecho desconhecido.'),
        last_finished_lease = p_lease,
        execution_lease = NULL,
        lease_expires_at = NULL
    WHERE id = p_command_id AND user_id = v_uid AND status = 'running' AND execution_lease = p_lease
      AND lease_expires_at IS NOT NULL AND lease_expires_at <= now()
      AND (
        (claimed_by_device_id IS NOT NULL AND p_device_id IS NOT NULL AND claimed_by_device_id = p_device_id)
        OR (claimed_by_device_id IS NULL AND p_device_id IS NULL AND target_device_id IS NULL AND tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs'))
      )
    RETURNING * INTO v_cmd;
    IF FOUND THEN
      INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
      VALUES (v_uid, v_cmd.id, 'command.unknown', p_channel, jsonb_build_object('tool', v_cmd.tool, 'outcome', 'unknown', 'leaseExpired', true, 'deviceId', p_device_id));
      RETURN jsonb_build_object('ok', true, 'idempotent', false, 'leaseExpired', true, 'command', to_jsonb(v_cmd));
    END IF;
  END IF;

  -- Finish idempotente em retry de rede: exige EXATAMENTE o mesmo lease finalizador + mesmo status + dispositivo consistente
  SELECT * INTO v_existing
  FROM public.commands
  WHERE id = p_command_id AND user_id = v_uid
    AND status = p_status
    AND status IN ('completed', 'failed', 'unknown')
    AND last_finished_lease = p_lease
    AND (
      (claimed_by_device_id IS NOT NULL AND p_device_id IS NOT NULL AND claimed_by_device_id = p_device_id)
      OR (claimed_by_device_id IS NULL AND p_device_id IS NULL AND target_device_id IS NULL AND tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs'))
    );
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'command', to_jsonb(v_existing));
  END IF;

  RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Lease inválido/expirado, dispositivo ausente/divergente ou comando já finalizado.');
END;
$$;

-- ==================== 7. RPC ATÔMICA PARA PEDIR CORREÇÃO ====================
DROP FUNCTION IF EXISTS public.hub_request_approval_revision(uuid, text, text, text, text, text);
CREATE OR REPLACE FUNCTION public.hub_request_approval_revision(
  p_approval_id uuid,
  p_params_enc text,
  p_params_hash text,
  p_summary_enc text,
  p_idempotency_key text,
  p_channel text DEFAULT 'pwa',
  p_target_device_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_e2ee_re constant text := '^e2ee:v2:[A-Za-z0-9+/]{16}:(?:[A-Za-z0-9+/]{4}){5,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$';
  v_app public.approvals%ROWTYPE; v_cmd public.commands%ROWTYPE; v_rev_cmd public.commands%ROWTYPE;
  v_target_device_id uuid; v_eligible_count integer := 0; v_cmd_rows integer;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF p_channel IS NULL OR p_channel <> 'pwa' THEN RETURN jsonb_build_object('ok', false, 'error', 'Revisão via PWA exige canal pwa.'); END IF;
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 4 THEN RETURN jsonb_build_object('ok', false, 'error', 'Chave de idempotência obrigatória.'); END IF;
  IF p_params_hash IS NULL OR length(trim(p_params_hash)) < 32 THEN RETURN jsonb_build_object('ok', false, 'error', 'Hash de parâmetros obrigatório.'); END IF;
  IF p_params_enc IS NULL OR p_params_enc !~ v_e2ee_re THEN RETURN jsonb_build_object('ok', false, 'error', 'params_enc da revisão deve ser um envelope e2ee:v2 canônico válido.'); END IF;
  IF p_summary_enc IS NULL OR p_summary_enc !~ v_e2ee_re THEN RETURN jsonb_build_object('ok', false, 'error', 'summary_enc da revisão deve ser um envelope e2ee:v2 canônico válido.'); END IF;

  SELECT * INTO v_app FROM public.approvals WHERE id = p_approval_id AND user_id = v_uid FOR UPDATE;
  IF NOT FOUND OR v_app.status <> 'pending' THEN RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Aprovação não encontrada ou já decidida.'); END IF;

  SELECT * INTO v_cmd FROM public.commands WHERE id = v_app.command_id AND user_id = v_uid FOR UPDATE;
  IF NOT FOUND OR v_cmd.status <> 'awaiting_approval' THEN RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando vinculado não está aguardando aprovação.'); END IF;
  IF v_app.expires_at <= now() OR (v_cmd.expires_at IS NOT NULL AND v_cmd.expires_at <= now()) THEN RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Esta solicitação expirou.'); END IF;

  IF v_cmd.target_device_id IS NOT NULL THEN
    IF p_target_device_id IS NOT NULL AND p_target_device_id <> v_cmd.target_device_id THEN
      RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Dispositivo alvo diverge do desktop original do comando; aprovação preservada.');
    END IF;
    SELECT d.id INTO v_target_device_id FROM public.devices d
    WHERE d.id = v_cmd.target_device_id AND d.user_id = v_uid AND d.device_type = 'desktop'
      AND d.status = 'online' AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes';
    IF v_target_device_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'deviceOffline', true, 'error', 'O desktop original deste comando está offline; aprovação preservada sem fallback silencioso.');
    END IF;
  ELSIF p_target_device_id IS NOT NULL THEN
    SELECT d.id INTO v_target_device_id FROM public.devices d
    WHERE d.id = p_target_device_id AND d.user_id = v_uid AND d.device_type = 'desktop'
      AND d.status = 'online' AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes';
    IF v_target_device_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'deviceOffline', true, 'error', 'Dispositivo desktop selecionado está offline; aprovação preservada.'); END IF;
  ELSE
    SELECT count(*) INTO v_eligible_count FROM public.devices d
    WHERE d.user_id = v_uid AND d.device_type = 'desktop' AND d.status = 'online'
      AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes';
    IF v_eligible_count = 0 THEN RETURN jsonb_build_object('ok', false, 'deviceOffline', true, 'error', 'Nenhum dispositivo desktop online para receber o pedido de correção; aprovação preservada.'); END IF;
    IF v_eligible_count > 1 THEN RETURN jsonb_build_object('ok', false, 'multipleDesktops', true, 'error', 'Múltiplos desktops online; informe p_target_device_id explicitamente; aprovação preservada.'); END IF;
    SELECT d.id INTO v_target_device_id FROM public.devices d
    WHERE d.user_id = v_uid AND d.device_type = 'desktop' AND d.status = 'online'
      AND d.last_seen_at IS NOT NULL AND d.last_seen_at >= now() - interval '15 minutes' LIMIT 1;
  END IF;

  INSERT INTO public.commands (user_id, tool, params_enc, params_hash, summary_enc, source_channel, target_device_id, status, idempotency_key, expires_at)
  VALUES (v_uid, 'pwa.request_revision', p_params_enc, trim(p_params_hash), p_summary_enc, p_channel, v_target_device_id, 'pending', trim(p_idempotency_key), now() + interval '24 hours')
  ON CONFLICT (user_id, idempotency_key) DO NOTHING RETURNING * INTO v_rev_cmd;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Pedido de revisão já registrado para esta chave.'); END IF;

  UPDATE public.commands SET status = 'rejected' WHERE id = v_cmd.id AND user_id = v_uid AND status = 'awaiting_approval';
  GET DIAGNOSTICS v_cmd_rows = ROW_COUNT;
  IF v_cmd_rows <> 1 THEN RAISE EXCEPTION 'Falha atômica ao atualizar comando original.'; END IF;

  UPDATE public.approvals SET status = 'rejected', decided_channel = p_channel, decided_at = now() WHERE id = v_app.id AND user_id = v_uid AND status = 'pending';

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, 'approval.revision_requested', p_channel, jsonb_build_object('approvalId', v_app.id, 'revisionCommandId', v_rev_cmd.id, 'tool', v_cmd.tool, 'targetDeviceId', v_target_device_id));

  RETURN jsonb_build_object('ok', true, 'approvalId', v_app.id, 'revisionCommandId', v_rev_cmd.id, 'targetDeviceId', v_target_device_id);
END;
$$;

-- ==================== 8. RPCs DE STATUS E PUSH ====================
CREATE OR REPLACE FUNCTION public.hub_publish_project_status(
  p_user_id uuid, p_project_key text DEFAULT 'muse-assistente', p_branch text DEFAULT 'main', p_head text DEFAULT '',
  p_ci_status text DEFAULT 'unknown', p_staging_status text DEFAULT '', p_prod_status text DEFAULT '',
  p_blockers jsonb DEFAULT '[]'::jsonb, p_next_step text DEFAULT ''
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_row public.project_status_snapshots%ROWTYPE;
BEGIN
  IF p_user_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Usuário obrigatório.'); END IF;
  INSERT INTO public.project_status_snapshots (user_id, project_key, branch, head, ci_status, staging_status, prod_status, blockers, next_step, updated_at)
  VALUES (p_user_id, left(COALESCE(p_project_key, 'muse-assistente'), 60), left(COALESCE(p_branch, 'main'), 80), left(COALESCE(p_head, ''), 40),
    left(COALESCE(p_ci_status, 'unknown'), 40), left(COALESCE(p_staging_status, ''), 80), left(COALESCE(p_prod_status, ''), 80),
    COALESCE(p_blockers, '[]'::jsonb), left(COALESCE(p_next_step, ''), 200), now())
  ON CONFLICT (user_id, project_key) DO UPDATE SET
    branch = EXCLUDED.branch, head = EXCLUDED.head, ci_status = EXCLUDED.ci_status, staging_status = EXCLUDED.staging_status,
    prod_status = EXCLUDED.prod_status, blockers = EXCLUDED.blockers, next_step = EXCLUDED.next_step, updated_at = now()
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('ok', true, 'id', v_row.id, 'updatedAt', v_row.updated_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.hub_register_push_subscription(
  p_device_label text, p_endpoint text, p_p256dh text DEFAULT '', p_auth_secret_enc text DEFAULT '',
  p_min_priority text DEFAULT 'important', p_quiet_hours_enabled boolean DEFAULT true,
  p_quiet_start text DEFAULT '22:00', p_quiet_end text DEFAULT '07:00'
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_uid uuid := auth.uid(); v_sub public.push_subscriptions%ROWTYPE;
  v_prio text := CASE WHEN p_min_priority IN ('urgent', 'important', 'info') THEN p_min_priority ELSE 'important' END;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF p_endpoint IS NULL OR p_endpoint NOT LIKE 'https://%' THEN RETURN jsonb_build_object('ok', false, 'error', 'Endpoint push inválido (exige HTTPS).'); END IF;
  INSERT INTO public.push_subscriptions (user_id, device_label, endpoint, p256dh, auth_secret_enc, min_priority, quiet_hours_enabled, quiet_start, quiet_end, revoked_at, updated_at)
  VALUES (v_uid, left(COALESCE(p_device_label, 'Celular PWA'), 60), left(p_endpoint, 500), left(COALESCE(p_p256dh, ''), 200), left(COALESCE(p_auth_secret_enc, ''), 300),
    v_prio, COALESCE(p_quiet_hours_enabled, true), left(COALESCE(p_quiet_start, '22:00'), 5), left(COALESCE(p_quiet_end, '07:00'), 5), NULL, now())
  ON CONFLICT (user_id, endpoint) DO UPDATE SET
    device_label = EXCLUDED.device_label, p256dh = EXCLUDED.p256dh, auth_secret_enc = EXCLUDED.auth_secret_enc,
    min_priority = EXCLUDED.min_priority, quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
    quiet_start = EXCLUDED.quiet_start, quiet_end = EXCLUDED.quiet_end, revoked_at = NULL, updated_at = now()
  RETURNING * INTO v_sub;
  INSERT INTO public.audit_log (user_id, event_type, channel, metadata) VALUES (v_uid, 'pwa.device_registered', 'pwa', jsonb_build_object('subscriptionId', v_sub.id, 'minPriority', v_prio));
  RETURN jsonb_build_object('ok', true, 'subscriptionId', v_sub.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.hub_revoke_push_subscription(p_subscription_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_uid uuid := auth.uid(); v_sub public.push_subscriptions%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR p_subscription_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado ou ID inválido.'); END IF;
  UPDATE public.push_subscriptions SET revoked_at = now(), updated_at = now() WHERE id = p_subscription_id AND user_id = v_uid AND revoked_at IS NULL RETURNING * INTO v_sub;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo não encontrado ou já revogado.'); END IF;
  INSERT INTO public.audit_log (user_id, event_type, channel, metadata) VALUES (v_uid, 'pwa.device_revoked', 'pwa', jsonb_build_object('subscriptionId', v_sub.id));
  RETURN jsonb_build_object('ok', true, 'subscriptionId', v_sub.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.hub_list_my_mobile_devices()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_uid uuid := auth.uid(); v_items jsonb;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'deviceLabel', device_label, 'minPriority', min_priority,
    'quietHoursEnabled', quiet_hours_enabled, 'quietStart', quiet_start,
    'quietEnd', quiet_end, 'revokedAt', revoked_at, 'updatedAt', updated_at
  ) ORDER BY updated_at DESC), '[]'::jsonb)
  INTO v_items FROM public.push_subscriptions WHERE user_id = v_uid;
  RETURN jsonb_build_object('ok', true, 'devices', v_items);
END;
$$;

-- ==================== 9. GRANTS EXPLÍCITOS EM TODAS AS RPCs ====================
REVOKE ALL ON FUNCTION public.hub_register_device(text, text, text, text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_register_device(text, text, text, text, jsonb, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_device_heartbeat(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_device_heartbeat(text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_mark_device_offline(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_mark_device_offline(text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_claim_command(uuid, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_claim_command(uuid, text, text, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_renew_command_lease(uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_renew_command_lease(uuid, uuid, uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_finish_command(uuid, uuid, text, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_finish_command(uuid, uuid, text, text, text, text, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_request_approval_revision(uuid, text, text, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_request_approval_revision(uuid, text, text, text, text, text, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text) TO service_role;

REVOKE ALL ON FUNCTION public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_revoke_push_subscription(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_revoke_push_subscription(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_list_my_mobile_devices() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_list_my_mobile_devices() TO authenticated;

COMMIT;
