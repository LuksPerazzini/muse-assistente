-- Rollback autossuficiente da migration 20261221_mobile_pwa_central.sql
-- Localizado fora de supabase/migrations/ para nunca ser auto-executado pelo Supabase CLI.
-- SEM BEGIN/COMMIT internos: o operador controla a transação externamente!
--   * Ensaio seguro (dry-run):  BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; ROLLBACK;
--   * Aplicação real:           BEGIN; \i supabase/rollbacks/20261221_mobile_pwa_central.rollback.sql; COMMIT;
-- Reverte tabelas, colunas, policies de devices e RESTAURA integralmente as funções
-- hub_submit_command(10), hub_claim_command(3) e hub_finish_command(6) da migration 20261214,
-- sem reabrir escrita direta em commands/approvals/audit_log.

-- 1. Remove RPCs exclusivamente adicionadas pela 20261221 e assinaturas estendidas
DROP FUNCTION IF EXISTS public.hub_request_approval_revision(uuid, text, text, text, text, text, uuid);
DROP FUNCTION IF EXISTS public.hub_request_approval_revision(uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.hub_publish_project_status(uuid, text, text, text, text, text, text, jsonb, text);
DROP FUNCTION IF EXISTS public.hub_register_push_subscription(text, text, text, text, text, boolean, text, text);
DROP FUNCTION IF EXISTS public.hub_revoke_push_subscription(uuid);
DROP FUNCTION IF EXISTS public.hub_list_my_mobile_devices();
DROP FUNCTION IF EXISTS public.hub_register_device(text, text, text, text, jsonb, text);
DROP FUNCTION IF EXISTS public.hub_register_device(text, text, text, text, jsonb);
DROP FUNCTION IF EXISTS public.hub_device_heartbeat(text);
DROP FUNCTION IF EXISTS public.hub_mark_device_offline(text);
DROP FUNCTION IF EXISTS public.hub_renew_command_lease(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.hub_claim_command(uuid, text, text, uuid);
DROP FUNCTION IF EXISTS public.hub_finish_command(uuid, uuid, text, text, text, text, uuid);

-- 2. Remove tabelas e colunas aditivas da 20261221
DROP TABLE IF EXISTS public.push_subscriptions CASCADE;
DROP TABLE IF EXISTS public.project_status_snapshots CASCADE;

ALTER TABLE public.commands DROP COLUMN IF EXISTS last_finished_lease;
ALTER TABLE public.commands DROP COLUMN IF EXISTS claimed_by_device_id;
ALTER TABLE public.devices DROP COLUMN IF EXISTS e2ee_check_enc;
ALTER TABLE public.devices DROP COLUMN IF EXISTS device_type;

-- 3. Restaura grants/policy pré-20261221 de public.devices
DROP POLICY IF EXISTS devices_select_own ON public.devices;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.devices TO authenticated;
DROP POLICY IF EXISTS devices_own_all ON public.devices;
CREATE POLICY devices_own_all ON public.devices
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- 4. Restaura hub_submit_command (versão 20261214)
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
  v_channel text := CASE WHEN p_source_channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system') THEN p_source_channel ELSE 'desktop' END;
  v_requires_approval boolean;
  v_risk_level text;
  v_initial_status text;
  v_expires_at timestamptz;
  v_cmd public.commands%ROWTYPE;
  v_app public.approvals%ROWTYPE;
  v_existing public.commands%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 4 THEN RETURN jsonb_build_object('ok', false, 'error', 'Chave de idempotência obrigatória.'); END IF;
  IF p_params_hash IS NULL OR length(trim(p_params_hash)) < 32 THEN RETURN jsonb_build_object('ok', false, 'error', 'Hash de parâmetros obrigatório.'); END IF;

  IF p_tool IN ('tasks.bulk_apply', 'email.send_draft', 'credentials.rotate', 'gmail.send_mail', 'gcal.create_event', 'outlook.create_event', 'oauth.revoke') THEN
    v_requires_approval := true; v_risk_level := 'high';
  ELSIF p_tool IN ('tasks.delegate', 'device.request_file', 'device.open_outlook_draft', 'gmail.create_draft', 'outlook.create_draft') THEN
    v_requires_approval := true; v_risk_level := 'medium';
  ELSIF p_tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs') THEN
    v_requires_approval := COALESCE(p_force_approval, false); v_risk_level := 'low';
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'Ferramenta não permitida.');
  END IF;

  v_expires_at := COALESCE(p_expires_at, now() + interval '15 minutes');
  IF v_expires_at > now() + interval '24 hours' THEN v_expires_at := now() + interval '24 hours'; END IF;
  v_initial_status := CASE WHEN v_requires_approval THEN 'awaiting_approval' ELSE 'pending' END;

  INSERT INTO public.commands (user_id, tool, params_enc, params_hash, summary_enc, source_channel, target_device_id, status, idempotency_key, expires_at)
  VALUES (v_uid, p_tool, COALESCE(p_params_enc, ''), trim(p_params_hash), COALESCE(p_summary_enc, ''), v_channel, p_target_device_id, v_initial_status, trim(p_idempotency_key), v_expires_at)
  ON CONFLICT (user_id, idempotency_key) DO NOTHING
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    SELECT * INTO v_existing FROM public.commands WHERE user_id = v_uid AND idempotency_key = trim(p_idempotency_key);
    RETURN jsonb_build_object('ok', true, 'deduplicated', true, 'command', to_jsonb(v_existing));
  END IF;

  IF v_requires_approval THEN
    INSERT INTO public.approvals (user_id, command_id, summary_enc, risk_level, status, tool, provider, params_hash, expires_at)
    VALUES (v_uid, v_cmd.id, COALESCE(p_summary_enc, ''), v_risk_level, 'pending', p_tool, p_provider, trim(p_params_hash), v_expires_at)
    RETURNING * INTO v_app;
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, 'command.created', v_channel, jsonb_build_object('tool', p_tool, 'status', v_initial_status, 'requiresApproval', v_requires_approval, 'riskLevel', v_risk_level));

  RETURN jsonb_build_object('ok', true, 'deduplicated', false, 'command', to_jsonb(v_cmd), 'approval', CASE WHEN v_requires_approval THEN to_jsonb(v_app) ELSE NULL END);
END;
$$;

-- 5. Restaura hub_claim_command (assinatura 3 args da 20261214)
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
  v_channel text := CASE WHEN p_channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system') THEN p_channel ELSE 'desktop' END;
  v_lease uuid := gen_random_uuid();
  v_cmd public.commands%ROWTYPE;
  v_exp_id uuid;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;

  UPDATE public.commands SET status = 'expired'
  WHERE id = p_command_id AND user_id = v_uid AND status IN ('pending', 'approved') AND expires_at IS NOT NULL AND expires_at <= now()
  RETURNING id INTO v_exp_id;

  IF FOUND THEN
    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata) VALUES (v_uid, v_exp_id, 'command.expired', v_channel, '{}'::jsonb);
    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Comando expirado.');
  END IF;

  UPDATE public.commands
  SET status = 'running', execution_lease = v_lease, lease_expires_at = now() + interval '5 minutes',
      approval_consumed_at = CASE WHEN status = 'approved' THEN now() ELSE approval_consumed_at END
  WHERE id = p_command_id AND user_id = v_uid AND (expires_at IS NULL OR expires_at > now())
    AND (p_expected_params_hash IS NULL OR params_hash = p_expected_params_hash)
    AND (
      (status = 'approved' AND length(params_hash) >= 32 AND EXISTS (
        SELECT 1 FROM public.approvals a
        WHERE a.command_id = public.commands.id AND a.user_id = v_uid AND a.tool = public.commands.tool AND a.tool <> ''
          AND a.params_hash = public.commands.params_hash AND a.status = 'approved' AND a.consumed_at IS NULL AND a.expires_at > now()
      ))
      OR (status = 'pending' AND tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs') AND NOT EXISTS (
        SELECT 1 FROM public.approvals a WHERE a.command_id = public.commands.id
      ))
    )
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando indisponível para execução, sem aprovação válida ou ferramenta não autorizada.'); END IF;

  UPDATE public.approvals SET consumed_at = now(), consumed_by = v_channel
  WHERE command_id = v_cmd.id AND user_id = v_uid AND status = 'approved' AND consumed_at IS NULL;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, 'command.claimed', v_channel, jsonb_build_object('tool', v_cmd.tool));

  RETURN jsonb_build_object('ok', true, 'lease', v_lease, 'command', to_jsonb(v_cmd));
END;
$$;

-- 6. Restaura hub_finish_command (assinatura 6 args da 20261214)
CREATE OR REPLACE FUNCTION public.hub_finish_command(
  p_command_id uuid,
  p_lease uuid,
  p_status text,
  p_result_enc text DEFAULT NULL,
  p_error_message text DEFAULT NULL,
  p_channel text DEFAULT 'desktop'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_channel text := CASE WHEN p_channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system') THEN p_channel ELSE 'desktop' END;
  v_cmd public.commands%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.'); END IF;
  IF p_status NOT IN ('completed', 'failed', 'unknown') OR p_lease IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros de finalização inválidos.'); END IF;

  UPDATE public.commands
  SET status = p_status, result_enc = p_result_enc,
      error_message = CASE WHEN p_error_message IS NULL THEN NULL ELSE left(p_error_message, 240) END,
      executed_at = CASE WHEN p_status = 'completed' THEN now() ELSE executed_at END,
      execution_lease = NULL, lease_expires_at = NULL
  WHERE id = p_command_id AND user_id = v_uid AND status = 'running' AND execution_lease = p_lease
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Lease inválido ou comando já finalizado.'); END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, CASE WHEN p_status = 'completed' THEN 'command.completed' WHEN p_status = 'unknown' THEN 'command.unknown' ELSE 'command.failed' END,
    v_channel, jsonb_build_object('tool', v_cmd.tool, 'outcome', p_status));

  RETURN jsonb_build_object('ok', true, 'command', to_jsonb(v_cmd));
END;
$$;

-- 7. Restaura grants explícitos da 20261214
REVOKE ALL ON FUNCTION public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_claim_command(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_claim_command(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_finish_command(uuid, uuid, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_finish_command(uuid, uuid, text, text, text, text) TO authenticated;
