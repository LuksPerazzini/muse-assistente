-- Correção de Segurança (14/12/2026) — Crítico 1 e Crítico 2
-- 1. Impõe aprovações de uso único e transições atômicas no servidor via RPCs SECURITY DEFINER.
-- 2. Revoga INSERT/UPDATE/DELETE direto do cliente em commands, approvals e audit_log.
-- 3. 100% aditivo/idempotente; preserva dados existentes e não altera tabelas da muse-sync.
--    Registros antigos em estados pendentes NÃO são aprovados automaticamente.

BEGIN;

-- ==================== 1. COLUNAS ADITIVAS ====================
ALTER TABLE public.commands
  ADD COLUMN IF NOT EXISTS params_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS execution_lease uuid,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_consumed_at timestamptz;

ALTER TABLE public.approvals
  ADD COLUMN IF NOT EXISTS tool text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS provider text,
  ADD COLUMN IF NOT EXISTS params_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS consumed_at timestamptz,
  ADD COLUMN IF NOT EXISTS consumed_by text;

CREATE INDEX IF NOT EXISTS idx_approvals_broker_consume
  ON public.approvals (id, user_id, provider, tool)
  WHERE status = 'approved' AND consumed_at IS NULL;

-- ==================== 2. RLS RESTRITIVA (SOMENTE LEITURA PARA CLIENTE) ====================
-- Remove QUALQUER policy permissiva de INSERT/UPDATE/DELETE/ALL existente em produção
-- (independente do nome) em commands, approvals e audit_log.
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('commands', 'approvals', 'audit_log')
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END;
$$;

-- Garante RLS ativa e políticas mínimas de SELECT apenas para o dono autenticado
ALTER TABLE public.commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS commands_select_own ON public.commands;
CREATE POLICY commands_select_own ON public.commands
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS approvals_select_own ON public.approvals;
CREATE POLICY approvals_select_own ON public.approvals
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS audit_log_select_own ON public.audit_log;
CREATE POLICY audit_log_select_own ON public.audit_log
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Verificação explícita pós-limpeza: falha a migration se sobrar qualquer policy de escrita
-- ou qualquer policy para anon/PUBLIC em commands, approvals ou audit_log.
DO $$
DECLARE
  v_bad_count integer;
BEGIN
  SELECT count(*) INTO v_bad_count
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('commands', 'approvals', 'audit_log')
    AND (
      cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      OR 'anon' = ANY(roles)
      OR 'public' = ANY(roles)
    );
  IF v_bad_count > 0 THEN
    RAISE EXCEPTION 'Migration abortada: encontradas % policies permissivas residuais em commands/approvals/audit_log.', v_bad_count;
  END IF;
END;
$$;

-- ==================== 3. RPCs SECURITY DEFINER ATÔMICAS ====================

-- 3.1 Criar comando (nunca permite cliente criar já aprovado; valida tool e calcula estado no servidor)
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
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Chave de idempotência obrigatória.');
  END IF;

  -- Allowlist fechada de ferramentas + política de aprovação decidida NO SERVIDOR
  IF p_tool IN ('tasks.bulk_apply', 'email.send_draft', 'credentials.rotate', 'gmail.send_mail', 'gcal.create_event', 'outlook.create_event') THEN
    v_requires_approval := true;
    v_risk_level := 'high';
  ELSIF p_tool IN ('tasks.delegate', 'device.open_outlook_draft') THEN
    v_requires_approval := true;
    v_risk_level := 'medium';
  ELSIF p_tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs', 'device.request_file') THEN
    v_requires_approval := COALESCE(p_force_approval, false);
    v_risk_level := CASE WHEN p_tool = 'device.request_file' THEN 'medium' ELSE 'low' END;
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'Ferramenta não permitida.');
  END IF;

  -- Limita TTL máximo a 24h (padrão 30 min para ações com aprovação)
  v_expires_at := COALESCE(p_expires_at, now() + interval '30 minutes');
  IF v_expires_at > now() + interval '24 hours' THEN
    v_expires_at := now() + interval '24 hours';
  END IF;

  v_initial_status := CASE WHEN v_requires_approval THEN 'awaiting_approval' ELSE 'pending' END;

  INSERT INTO public.commands (
    user_id, tool, params_enc, params_hash, summary_enc,
    source_channel, target_device_id, status, idempotency_key, expires_at
  )
  VALUES (
    v_uid, p_tool, COALESCE(p_params_enc, ''), COALESCE(p_params_hash, ''), COALESCE(p_summary_enc, ''),
    v_channel, p_target_device_id, v_initial_status, trim(p_idempotency_key), v_expires_at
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
      p_tool, p_provider, COALESCE(p_params_hash, ''), v_expires_at
    )
    RETURNING * INTO v_app;
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    v_uid, v_cmd.id, 'command.created', v_channel,
    jsonb_build_object('tool', p_tool, 'status', v_initial_status, 'requiresApproval', v_requires_approval, 'riskLevel', v_risk_level)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'deduplicated', false,
    'command', to_jsonb(v_cmd),
    'approval', CASE WHEN v_requires_approval THEN to_jsonb(v_app) ELSE NULL END
  );
END;
$$;

-- 3.2 Aprovar ou rejeitar (compare-and-swap atômico com checagem de dono, status e expiração)
CREATE OR REPLACE FUNCTION public.hub_decide_approval(
  p_approval_id uuid,
  p_decision text,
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
  v_app public.approvals%ROWTYPE;
  v_exp_cmd_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  IF p_decision NOT IN ('approved', 'rejected') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Decisão inválida.');
  END IF;

  -- Se já expirou, marca atomicamente como expired
  UPDATE public.approvals
  SET status = 'expired', decided_channel = v_channel, decided_at = now()
  WHERE id = p_approval_id
    AND user_id = v_uid
    AND status = 'pending'
    AND expires_at <= now()
  RETURNING command_id INTO v_exp_cmd_id;

  IF FOUND THEN
    UPDATE public.commands
    SET status = 'expired'
    WHERE id = v_exp_cmd_id AND user_id = v_uid AND status = 'awaiting_approval';

    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
    VALUES (v_uid, v_exp_cmd_id, 'approval.expired', v_channel, jsonb_build_object('approvalId', p_approval_id));

    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Esta solicitação expirou e não pode mais ser aprovada.');
  END IF;

  -- Compare-and-swap atômico: apenas 1 chamada concorrente vence
  UPDATE public.approvals
  SET status = p_decision, decided_channel = v_channel, decided_at = now()
  WHERE id = p_approval_id
    AND user_id = v_uid
    AND status = 'pending'
    AND expires_at > now()
  RETURNING * INTO v_app;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Aprovação não encontrada, expirada ou já decidida.');
  END IF;

  UPDATE public.commands
  SET status = p_decision
  WHERE id = v_app.command_id
    AND user_id = v_uid
    AND status = 'awaiting_approval';

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    v_uid, v_app.command_id,
    CASE WHEN p_decision = 'approved' THEN 'approval.approved' ELSE 'approval.rejected' END,
    v_channel,
    jsonb_build_object('approvalId', v_app.id)
  );

  RETURN jsonb_build_object('ok', true, 'decision', p_decision, 'approval', to_jsonb(v_app));
END;
$$;

-- 3.3 Claim atômico de execução com geração de execution_lease (impede execução duplicada em corrida)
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
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  -- Se expirou antes do claim, marca como expired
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
    VALUES (v_uid, v_exp_id, 'command.expired', v_channel, '{}'::jsonb);
    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Comando expirado.');
  END IF;

  -- Compare-and-swap atômico: apenas 1 executor ganha o lease.
  -- Regras estritas de status:
  --   * awaiting_approval: NUNCA pode ser reivindicado.
  --   * tools sensíveis: EXIGEM status='approved' E aprovação válida (approved, não consumida, não expirada).
  --   * tools não-sensíveis: aceitam status='pending' somente se não houver aprovação pendente/recusada/expirada.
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
        AND EXISTS (
          SELECT 1 FROM public.approvals a
          WHERE a.command_id = public.commands.id
            AND a.user_id = v_uid
            AND a.status = 'approved'
            AND a.consumed_at IS NULL
            AND a.expires_at > now()
        )
      )
      OR (
        status = 'pending'
        AND tool NOT IN (
          'tasks.bulk_apply', 'email.send_draft', 'credentials.rotate',
          'gmail.send_mail', 'gcal.create_event', 'outlook.create_event',
          'tasks.delegate', 'device.open_outlook_draft'
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.approvals a
          WHERE a.command_id = public.commands.id
        )
      )
    )
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando indisponível para execução, já em andamento ou parâmetros incompatíveis.');
  END IF;

  -- Marca aprovação associada como consumida (uso único)
  UPDATE public.approvals
  SET consumed_at = now(), consumed_by = v_channel
  WHERE command_id = v_cmd.id
    AND user_id = v_uid
    AND status = 'approved'
    AND consumed_at IS NULL;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, v_cmd.id, 'command.claimed', v_channel, jsonb_build_object('tool', v_cmd.tool));

  RETURN jsonb_build_object('ok', true, 'lease', v_lease, 'command', to_jsonb(v_cmd));
END;
$$;

-- 3.4 Finalizar comando (exige lease exato e status='running'; impede duplicidade ou forja)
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
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  IF p_status NOT IN ('completed', 'failed') OR p_lease IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros de finalização inválidos.');
  END IF;

  UPDATE public.commands
  SET status = p_status,
      result_enc = p_result_enc,
      error_message = CASE WHEN p_error_message IS NULL THEN NULL ELSE left(p_error_message, 240) END,
      executed_at = CASE WHEN p_status = 'completed' THEN now() ELSE executed_at END,
      execution_lease = NULL,
      lease_expires_at = NULL
  WHERE id = p_command_id
    AND user_id = v_uid
    AND status = 'running'
    AND execution_lease = p_lease
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Lease inválido ou comando já finalizado.');
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    v_uid, v_cmd.id,
    CASE WHEN p_status = 'completed' THEN 'command.completed' ELSE 'command.failed' END,
    v_channel,
    jsonb_build_object('tool', v_cmd.tool, 'ok', p_status = 'completed')
  );

  RETURN jsonb_build_object('ok', true, 'command', to_jsonb(v_cmd));
END;
$$;

-- 3.5 Consumo atômico de aprovação pelo oauth-broker (EXCLUSIVO service_role!)
CREATE OR REPLACE FUNCTION public.hub_consume_broker_approval(
  p_user_id uuid,
  p_approval_id uuid,
  p_provider text,
  p_tool text,
  p_params_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_app public.approvals%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_approval_id IS NULL OR p_params_hash IS NULL OR length(p_params_hash) < 32 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Aprovação inválida.');
  END IF;

  -- Compare-and-swap atômico com row lock: garante uso único mesmo sob concorrência
  UPDATE public.approvals
  SET consumed_at = now(),
      consumed_by = 'oauth-broker'
  WHERE id = p_approval_id
    AND user_id = p_user_id
    AND provider = p_provider
    AND tool = p_tool
    AND params_hash = p_params_hash
    AND status = 'approved'
    AND consumed_at IS NULL
    AND expires_at > now()
  RETURNING * INTO v_app;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Aprovação inválida, expirada, já utilizada ou incompatível.');
  END IF;

  UPDATE public.commands
  SET approval_consumed_at = now(),
      status = 'completed',
      executed_at = now()
  WHERE id = v_app.command_id
    AND user_id = p_user_id
    AND status IN ('approved', 'running');

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    p_user_id, v_app.command_id, 'broker.approval_consumed', 'system',
    jsonb_build_object('provider', p_provider, 'tool', p_tool, 'approvalId', v_app.id)
  );

  RETURN jsonb_build_object('ok', true, 'approvalId', v_app.id, 'commandId', v_app.command_id);
END;
$$;

-- ==================== 4. PERMISSÕES DE EXECUÇÃO ====================
REVOKE ALL ON FUNCTION public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_submit_command(text, text, text, text, text, uuid, text, timestamptz, text, boolean) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_decide_approval(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_decide_approval(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_claim_command(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_claim_command(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_finish_command(uuid, uuid, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_finish_command(uuid, uuid, text, text, text, text) TO authenticated;

-- hub_consume_broker_approval: EXCLUSIVO para service_role (Edge Function oauth-broker)
REVOKE ALL ON FUNCTION public.hub_consume_broker_approval(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_consume_broker_approval(uuid, uuid, text, text, text) TO service_role;

COMMIT;
