-- Correção de Segurança (14/12/2026) — Crítico 1 e Crítico 2 (Revisão Completa)
-- 1. Allowlist fechada em hub_claim_command (sem denylist); device.request_file exige aprovação.
-- 2. Remove TODAS as policies (inclusive SELECT permissivo legado) em commands/approvals/audit_log,
--    recria apenas SELECT do próprio dono e revoga privilégios de escrita/truncate de anon/authenticated.
-- 3. Decide e consume validam estado do comando vinculado + tool + params_hash não vazios (legados bloqueados).
-- 4. Broker marca comando como running no consume e finaliza com desfecho real (completed/failed/unknown).
-- 5. 100% compatível com muse-sync (nenhuma tabela do WhatsApp é alterada).

BEGIN;

-- ==================== 1. COLUNAS ADITIVAS E STATUS 'unknown' ====================
ALTER TABLE public.commands
  ADD COLUMN IF NOT EXISTS params_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS execution_lease uuid,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_consumed_at timestamptz;

-- Atualiza CHECK de status em commands de forma idempotente para incluir 'unknown' (timeout/desfecho incerto)
DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'commands'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%awaiting_approval%'
  LOOP
    EXECUTE format('ALTER TABLE public.commands DROP CONSTRAINT %I', v_conname);
  END LOOP;
END;
$$;

ALTER TABLE public.commands
  ADD CONSTRAINT commands_status_check
  CHECK (status IN ('pending', 'awaiting_approval', 'approved', 'running', 'completed', 'failed', 'rejected', 'expired', 'unknown'));

ALTER TABLE public.approvals
  ADD COLUMN IF NOT EXISTS tool text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS provider text,
  ADD COLUMN IF NOT EXISTS params_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS consumed_at timestamptz,
  ADD COLUMN IF NOT EXISTS consumed_by text;

CREATE INDEX IF NOT EXISTS idx_approvals_broker_consume
  ON public.approvals (id, user_id, provider, tool)
  WHERE status = 'approved' AND consumed_at IS NULL;

-- ==================== 2. RLS RESTRITIVA TOTAL + PRIVILÉGIOS ====================
-- Remove TODAS as policies existentes (qualquer nome, comando ou role, inclusive SELECT amplo legado)
-- em commands, approvals e audit_log.
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('commands', 'approvals', 'audit_log')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END;
$$;

ALTER TABLE public.commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

-- Defesa em profundidade: revoga privilégios de escrita/truncate de PUBLIC, anon e authenticated.
-- SELECT do dono e RPCs SECURITY DEFINER continuam funcionando normalmente.
REVOKE ALL ON TABLE public.commands, public.approvals, public.audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.commands, public.approvals, public.audit_log TO authenticated;

CREATE POLICY commands_select_own ON public.commands
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY approvals_select_own ON public.approvals
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY audit_log_select_own ON public.audit_log
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Asserção explícita pós-limpeza: aborta a migration se não houver EXATAMENTE as 3 policies esperadas.
DO $$
DECLARE
  v_total integer;
  v_unexpected integer;
BEGIN
  SELECT count(*) INTO v_total
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('commands', 'approvals', 'audit_log');

  SELECT count(*) INTO v_unexpected
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('commands', 'approvals', 'audit_log')
    AND NOT (
      (tablename = 'commands' AND policyname = 'commands_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[])
      OR (tablename = 'approvals' AND policyname = 'approvals_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[])
      OR (tablename = 'audit_log' AND policyname = 'audit_log_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[])
    );

  IF v_total <> 3 OR v_unexpected > 0 THEN
    RAISE EXCEPTION 'Migration abortada: estado de policies divergente em commands/approvals/audit_log (total=%, inesperadas=%).', v_total, v_unexpected;
  END IF;
END;
$$;

-- ==================== 3. RPCs SECURITY DEFINER ATÔMICAS ====================

-- 3.1 Criar comando (allowlist fechada; device.request_file, drafts e oauth.revoke EXIGEM aprovação)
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

  IF p_params_hash IS NULL OR length(trim(p_params_hash)) < 32 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Hash de parâmetros obrigatório.');
  END IF;

  -- Allowlist fechada de ferramentas + política de aprovação decidida NO SERVIDOR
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
  ELSIF p_tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs') THEN
    v_requires_approval := COALESCE(p_force_approval, false);
    v_risk_level := 'low';
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'Ferramenta não permitida.');
  END IF;

  -- Limita TTL máximo a 24h (padrão 15 min para ações com aprovação)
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
      p_tool, p_provider, trim(p_params_hash), v_expires_at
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

-- 3.2 Aprovar ou rejeitar: confere e trava AMBOS (approval e command); rollback se comando não estiver awaiting_approval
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
  v_cmd public.commands%ROWTYPE;
  v_cmd_rows integer;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;

  IF p_decision NOT IN ('approved', 'rejected') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Decisão inválida.');
  END IF;

  -- Trava a linha da aprovação para evitar corrida
  SELECT * INTO v_app
  FROM public.approvals
  WHERE id = p_approval_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_app.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Aprovação não encontrada ou já decidida.');
  END IF;

  -- Trava o comando vinculado e confere dono/estado/hash (legados sem tool/hash são recusados)
  SELECT * INTO v_cmd
  FROM public.commands
  WHERE id = v_app.command_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_cmd.status <> 'awaiting_approval' THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Comando vinculado não está aguardando aprovação.');
  END IF;

  IF v_app.tool = '' OR length(v_app.params_hash) < 32 OR v_cmd.tool <> v_app.tool OR v_cmd.params_hash <> v_app.params_hash THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Registro legado ou inconsistente não pode ser aprovado.');
  END IF;

  -- Expiração da aprovação ou do comando
  IF v_app.expires_at <= now() OR (v_cmd.expires_at IS NOT NULL AND v_cmd.expires_at <= now()) THEN
    UPDATE public.approvals
    SET status = 'expired', decided_channel = v_channel, decided_at = now()
    WHERE id = v_app.id AND status = 'pending';

    UPDATE public.commands
    SET status = 'expired'
    WHERE id = v_cmd.id AND status = 'awaiting_approval';

    INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
    VALUES (v_uid, v_cmd.id, 'approval.expired', v_channel, jsonb_build_object('approvalId', v_app.id));

    RETURN jsonb_build_object('ok', false, 'expired', true, 'error', 'Esta solicitação expirou e não pode mais ser aprovada.');
  END IF;

  UPDATE public.commands
  SET status = p_decision
  WHERE id = v_cmd.id
    AND user_id = v_uid
    AND status = 'awaiting_approval'
    AND (expires_at IS NULL OR expires_at > now());
  GET DIAGNOSTICS v_cmd_rows = ROW_COUNT;

  IF v_cmd_rows <> 1 THEN
    RAISE EXCEPTION 'Falha atômica ao atualizar comando vinculado (% linhas).', v_cmd_rows;
  END IF;

  UPDATE public.approvals
  SET status = p_decision, decided_channel = v_channel, decided_at = now()
  WHERE id = v_app.id
    AND user_id = v_uid
    AND status = 'pending'
    AND expires_at > now()
  RETURNING * INTO v_app;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    v_uid, v_cmd.id,
    CASE WHEN p_decision = 'approved' THEN 'approval.approved' ELSE 'approval.rejected' END,
    v_channel,
    jsonb_build_object('approvalId', v_app.id, 'tool', v_cmd.tool)
  );

  RETURN jsonb_build_object('ok', true, 'decision', p_decision, 'approval', to_jsonb(v_app));
END;
$$;

-- 3.3 Claim atômico com ALLOWLIST FECHADA para pending e validação completa no ramo approved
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

  -- Compare-and-swap atômico:
  -- * awaiting_approval: NUNCA aceito.
  -- * pending: ALLOWLIST FECHADA apenas para tools seguras sem aprovação e sem registro em approvals.
  -- * approved: exige aprovação do mesmo comando, mesma tool, mesmo params_hash não vazio, não consumida e dentro do prazo.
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
        AND tool IN ('email.confirm_sent', 'device.get_status', 'device.search_docs')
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

-- 3.4 Finalizar comando local (exige lease exato e status='running')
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

  IF p_status NOT IN ('completed', 'failed', 'unknown') OR p_lease IS NULL THEN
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
    CASE
      WHEN p_status = 'completed' THEN 'command.completed'
      WHEN p_status = 'unknown' THEN 'command.unknown'
      ELSE 'command.failed'
    END,
    v_channel,
    jsonb_build_object('tool', v_cmd.tool, 'outcome', p_status)
  );

  RETURN jsonb_build_object('ok', true, 'command', to_jsonb(v_cmd));
END;
$$;

-- 3.5 Consumo atômico pelo oauth-broker (EXCLUSIVO service_role):
-- Valida comando em status='approved' + tool + params_hash; consome aprovação (uso único) e marca comando 'running' com lease!
-- NÃO marca 'completed' antes do provedor responder.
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
  v_cmd public.commands%ROWTYPE;
  v_lease uuid := gen_random_uuid();
BEGIN
  IF p_user_id IS NULL OR p_approval_id IS NULL OR p_provider IS NULL OR p_tool IS NULL OR p_params_hash IS NULL OR length(p_params_hash) < 32 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Aprovação inválida.');
  END IF;

  -- Trava a aprovação
  SELECT * INTO v_app
  FROM public.approvals
  WHERE id = p_approval_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_app.status <> 'approved'
     OR v_app.consumed_at IS NOT NULL
     OR v_app.expires_at <= now()
     OR v_app.provider IS DISTINCT FROM p_provider
     OR v_app.tool <> p_tool
     OR v_app.tool = ''
     OR v_app.params_hash <> p_params_hash
     OR length(v_app.params_hash) < 32
  THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Aprovação inválida, expirada, já utilizada ou incompatível.');
  END IF;

  -- Trava e valida o comando vinculado (deve estar exatamente em 'approved', mesmo tool/hash e dentro do prazo)
  SELECT * INTO v_cmd
  FROM public.commands
  WHERE id = v_app.command_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_cmd.status <> 'approved'
     OR v_cmd.tool <> p_tool
     OR v_cmd.params_hash <> p_params_hash
     OR length(v_cmd.params_hash) < 32
     OR (v_cmd.expires_at IS NOT NULL AND v_cmd.expires_at <= now())
  THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Comando vinculado não está em estado aprovado válido.');
  END IF;

  -- Consome aprovação permanentemente (uso único) e coloca comando em 'running' com lease
  UPDATE public.approvals
  SET consumed_at = now(),
      consumed_by = 'oauth-broker'
  WHERE id = v_app.id AND consumed_at IS NULL;

  UPDATE public.commands
  SET status = 'running',
      approval_consumed_at = now(),
      execution_lease = v_lease,
      lease_expires_at = now() + interval '5 minutes'
  WHERE id = v_cmd.id AND status = 'approved';

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    p_user_id, v_cmd.id, 'broker.execution_started', 'system',
    jsonb_build_object('provider', p_provider, 'tool', p_tool, 'approvalId', v_app.id)
  );

  RETURN jsonb_build_object('ok', true, 'approvalId', v_app.id, 'commandId', v_cmd.id, 'lease', v_lease);
END;
$$;

-- 3.6 Finalização real do broker (EXCLUSIVO service_role): registra desfecho real (completed / failed / unknown)
CREATE OR REPLACE FUNCTION public.hub_finalize_broker_command(
  p_user_id uuid,
  p_command_id uuid,
  p_lease uuid,
  p_outcome text,
  p_error_message text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cmd public.commands%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_command_id IS NULL OR p_lease IS NULL OR p_outcome NOT IN ('completed', 'failed', 'unknown') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros inválidos.');
  END IF;

  UPDATE public.commands
  SET status = p_outcome,
      error_message = CASE WHEN p_error_message IS NULL THEN NULL ELSE left(p_error_message, 240) END,
      executed_at = CASE WHEN p_outcome = 'completed' THEN now() ELSE executed_at END,
      execution_lease = NULL,
      lease_expires_at = NULL
  WHERE id = p_command_id
    AND user_id = p_user_id
    AND status = 'running'
    AND execution_lease = p_lease
  RETURNING * INTO v_cmd;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'conflict', true, 'error', 'Lease inválido ou comando já finalizado.');
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (
    p_user_id, v_cmd.id,
    CASE
      WHEN p_outcome = 'completed' THEN 'broker.execution_succeeded'
      WHEN p_outcome = 'unknown' THEN 'broker.execution_unknown'
      ELSE 'broker.execution_failed'
    END,
    'system',
    jsonb_build_object('tool', v_cmd.tool, 'outcome', p_outcome)
  );

  RETURN jsonb_build_object('ok', true, 'status', v_cmd.status);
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

REVOKE ALL ON FUNCTION public.hub_consume_broker_approval(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_consume_broker_approval(uuid, uuid, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.hub_finalize_broker_command(uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_finalize_broker_command(uuid, uuid, uuid, text, text) TO service_role;

COMMIT;
