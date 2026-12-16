-- Script executável de validação REAL de RLS e RPCs em banco Supabase/Postgres de STAGING/TESTE.
-- NUNCA execute em produção. Tudo roda em transação com ROLLBACK ao final.
-- Chaves únicas por execução (v_run_id) evitam colisão com dados já existentes no staging.
-- Pré-requisitos (ver docs/staging-rls-runbook.md):
--   1. Conectar com role administrativa (ex.: `postgres` no Supabase) capaz de executar:
--      SET LOCAL ROLE authenticated / anon / service_role.
--   2. Migrations aplicadas na ordem: fase1 (cria audit_log) -> fase2 (OAuth) -> fase4 -> 20261214 -> 20261215 -> 20261216_security_oauth_grants_hardening.sql.
--   3. Pelo menos 2 usuários reais em auth.users no projeto de staging (se houver < 2, o script
--      tenta criar 2 usuários sintéticos temporários dentro desta transação que sofre ROLLBACK).

BEGIN;

DO $$
DECLARE
  v_run_id text := gen_random_uuid()::text;
  v_user_a uuid;
  v_user_b uuid;
  v_res_a jsonb;
  v_res_b jsonb;
  v_deliv jsonb;
  v_ev_a uuid;
  v_ev_b uuid;
  v_cmd_a uuid;
  v_conn_a uuid;
  v_cnt integer;
  v_failed boolean;
BEGIN
  -- 0. Usa 2 usuários reais em auth.users (respeita FK para auth.users)
  SELECT id INTO v_user_a FROM auth.users ORDER BY created_at ASC LIMIT 1;
  SELECT id INTO v_user_b FROM auth.users WHERE id <> COALESCE(v_user_a, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY created_at ASC LIMIT 1;

  IF v_user_a IS NULL THEN
    v_user_a := gen_random_uuid();
    INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
    VALUES (v_user_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'staging-a-' || v_run_id || '@example.invalid', '', now(), now(), now());
  END IF;

  IF v_user_b IS NULL THEN
    v_user_b := gen_random_uuid();
    INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
    VALUES (v_user_b, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'staging-b-' || v_run_id || '@example.invalid', '', now(), now(), now());
  END IF;

  -- 1. Confere contagem exata de policies (1 SELECT do dono por tabela crítica + 1 em oauth_connections)
  SELECT count(*) INTO v_cnt
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('commands', 'approvals', 'audit_log', 'hub_events', 'oauth_connections', 'oauth_tokens', 'oauth_states');
  IF v_cnt <> 5 THEN
    RAISE EXCEPTION 'Esperadas exatamente 5 policies (1 SELECT do dono em commands/approvals/audit_log/hub_events/oauth_connections e 0 em oauth_tokens/oauth_states), encontradas: %', v_cnt;
  END IF;

  -- 2. Como service_role, emite eventos com assinatura REAL de public.hub_emit_event
  EXECUTE 'SET LOCAL ROLE service_role';

  v_res_a := public.hub_emit_event(
    p_user_id => v_user_a,
    p_dedup_key => 'staging-a-' || v_run_id,
    p_type => 'calendar.meeting_soon',
    p_source => 'google',
    p_category => 'calendar',
    p_priority => 'important',
    p_sensitivity => 'personal',
    p_title_enc => 'Evento Staging A',
    p_safe_summary_enc => 'Resumo Staging A',
    p_external_ref => 'google:event:staging-a-' || v_run_id
  );
  IF COALESCE((v_res_a->>'ok')::boolean, false) IS NOT TRUE OR (v_res_a->>'eventId') IS NULL THEN
    RAISE EXCEPTION 'hub_emit_event para user_a falhou: %', v_res_a;
  END IF;
  v_ev_a := (v_res_a->>'eventId')::uuid;

  v_res_b := public.hub_emit_event(
    p_user_id => v_user_b,
    p_dedup_key => 'staging-b-' || v_run_id,
    p_type => 'calendar.meeting_soon',
    p_source => 'google',
    p_category => 'calendar',
    p_priority => 'important',
    p_sensitivity => 'personal',
    p_title_enc => 'Evento Staging B',
    p_safe_summary_enc => 'Resumo Staging B',
    p_external_ref => 'google:event:staging-b-' || v_run_id
  );
  IF COALESCE((v_res_b->>'ok')::boolean, false) IS NOT TRUE OR (v_res_b->>'eventId') IS NULL THEN
    RAISE EXCEPTION 'hub_emit_event para user_b falhou: %', v_res_b;
  END IF;
  v_ev_b := (v_res_b->>'eventId')::uuid;

  -- Testa hub_mark_event_delivery como service_role
  v_deliv := public.hub_mark_event_delivery(
    p_user_id => v_user_a,
    p_event_id => v_ev_a,
    p_channel => 'voice',
    p_status => 'spoken'
  );
  IF COALESCE((v_deliv->>'ok')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'hub_mark_event_delivery via service_role falhou: %', v_deliv;
  END IF;

  -- Insere conexão OAuth E linha REAL em oauth_tokens para user_a via service_role
  INSERT INTO public.oauth_connections (user_id, provider, status, account_label, scopes)
  VALUES (v_user_a, 'google', 'active', 'u***@example.invalid', ARRAY['openid', 'email'])
  ON CONFLICT (user_id, provider) DO UPDATE SET status = 'active'
  RETURNING id INTO v_conn_a;

  INSERT INTO public.oauth_tokens (connection_id, user_id, provider, access_token_enc, refresh_token_enc, expires_at)
  VALUES (v_conn_a, v_user_a, 'google', 'enc-dummy-access-' || v_run_id, 'enc-dummy-refresh-' || v_run_id, now() + interval '1 hour')
  ON CONFLICT (connection_id) DO UPDATE SET access_token_enc = EXCLUDED.access_token_enc;

  -- 3. Perspectiva do usuário A (authenticated)
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- Leitura própria OK; leitura cruzada (user_b) = 0
  SELECT count(*) INTO v_cnt FROM public.hub_events WHERE id = v_ev_a;
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'user_a deveria enxergar seu próprio evento.'; END IF;

  SELECT count(*) INTO v_cnt FROM public.hub_events WHERE id = v_ev_b;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: user_a enxergou evento de user_b!'; END IF;

  -- INSERT, UPDATE e DELETE diretos negados em hub_events
  v_failed := false;
  BEGIN
    INSERT INTO public.hub_events (user_id, dedup_key, type, source, title_enc)
    VALUES (v_user_a, 'forged-ins-' || v_run_id, 'forged', 'client', 'Forjado');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated conseguiu INSERT direto em hub_events!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.hub_events SET priority = 'urgent' WHERE id = v_ev_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated conseguiu UPDATE direto em hub_events!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.hub_events WHERE id = v_ev_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated conseguiu DELETE direto em hub_events!'; END IF;

  -- RPCs exclusivas service_role negadas para authenticated
  v_failed := false;
  BEGIN
    PERFORM public.hub_emit_event(v_user_a, 'forged-rpc-' || v_run_id, 'forged', 'client');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PERMISSÃO: authenticated executou hub_emit_event!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM public.hub_mark_event_delivery(v_user_a, v_ev_a, 'voice', 'spoken');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PERMISSÃO: authenticated executou hub_mark_event_delivery!'; END IF;

  -- Submissão legítima via RPC hub_submit_command cria comando awaiting_approval + approval para user_a
  v_res_a := public.hub_submit_command(
    p_tool => 'gmail.send_mail',
    p_provider => 'google',
    p_params_enc => '{}',
    p_params_hash => 'hash-staging-' || v_run_id,
    p_summary_enc => 'Enviar e-mail teste staging',
    p_source_channel => 'desktop',
    p_idempotency_key => 'idem-staging-' || v_run_id,
    p_expires_at => now() + interval '10 minutes'
  );
  IF COALESCE((v_res_a->>'ok')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'hub_submit_command para user_a falhou: %', v_res_a;
  END IF;
  v_cmd_a := (v_res_a->'command'->>'id')::uuid;

  -- INSERT, UPDATE e DELETE diretos negados em commands, approvals e audit_log
  v_failed := false;
  BEGIN
    INSERT INTO public.commands (user_id, tool, status, source_channel)
    VALUES (v_user_a, 'gmail.send_mail', 'approved', 'desktop');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated inseriu comando approved direto!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.commands SET status = 'approved' WHERE id = v_cmd_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated fez UPDATE direto em commands!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.commands WHERE id = v_cmd_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated fez DELETE direto em commands!'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.approvals (user_id, command_id, status, summary_enc, expires_at)
    VALUES (v_user_a, v_cmd_a, 'approved', 'Forjada', now() + interval '10 minutes');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated inseriu approval direto!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.approvals SET status = 'approved' WHERE command_id = v_cmd_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated fez UPDATE direto em approvals!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.approvals WHERE command_id = v_cmd_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated fez DELETE direto em approvals!'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.audit_log (user_id, event_type, channel)
    VALUES (v_user_a, 'forged.audit', 'desktop');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated forjou audit_log!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.audit_log SET event_type = 'tampered' WHERE user_id = v_user_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated fez UPDATE direto em audit_log!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.audit_log WHERE user_id = v_user_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated fez DELETE direto em audit_log!'; END IF;

  -- authenticated NÃO lê nem altera oauth_tokens nem oauth_states, e NÃO deleta/altera oauth_connections direto
  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.oauth_tokens WHERE connection_id = v_conn_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA GRANTS: authenticated conseguiu SELECT em oauth_tokens!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.oauth_states;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA GRANTS: authenticated conseguiu SELECT em oauth_states!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.oauth_connections WHERE id = v_conn_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA GRANTS: authenticated conseguiu DELETE direto em oauth_connections!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.oauth_connections SET status = 'revoked' WHERE id = v_conn_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA GRANTS: authenticated conseguiu UPDATE direto em oauth_connections!'; END IF;

  -- 4. Perspectiva do usuário B (authenticated): isolamento cruzado total
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_b::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT count(*) INTO v_cnt FROM public.hub_events WHERE id = v_ev_b;
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'user_b deveria enxergar seu próprio evento.'; END IF;

  SELECT count(*) INTO v_cnt FROM public.hub_events WHERE id = v_ev_a;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: user_b enxergou evento de user_a!'; END IF;

  SELECT count(*) INTO v_cnt FROM public.commands WHERE id = v_cmd_a;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: user_b enxergou comando de user_a!'; END IF;

  SELECT count(*) INTO v_cnt FROM public.approvals WHERE command_id = v_cmd_a;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: user_b enxergou approval de user_a!'; END IF;

  SELECT count(*) INTO v_cnt FROM public.audit_log WHERE user_id = v_user_a;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: user_b enxergou audit_log de user_a!'; END IF;

  SELECT count(*) INTO v_cnt FROM public.oauth_connections WHERE user_id = v_user_a;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: user_b enxergou oauth_connections de user_a!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.oauth_tokens WHERE connection_id = v_conn_a;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA GRANTS: user_b conseguiu SELECT em oauth_tokens!'; END IF;

  -- 5. Perspectiva anon: insufficient_privilege em TODAS as 7 tabelas sensíveis (sem exceção)
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '{}', true);
  EXECUTE 'SET LOCAL ROLE anon';

  FOR v_res_a IN SELECT to_jsonb(t) FROM unnest(ARRAY['hub_events', 'commands', 'approvals', 'audit_log', 'oauth_connections', 'oauth_tokens', 'oauth_states']) AS t LOOP
    v_failed := false;
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I', v_res_a #>> '{}') INTO v_cnt;
    EXCEPTION WHEN insufficient_privilege THEN
      v_failed := true;
    END;
    IF NOT v_failed THEN
      RAISE EXCEPTION 'FALHA GRANTS/RLS: anon acessou tabela sensível %!', v_res_a #>> '{}';
    END IF;
  END LOOP;

  RAISE NOTICE 'VALIDAÇÃO RLS + RPCs CONCLUÍDA COM SUCESSO (run_id=%).', v_run_id;
END;
$$;

ROLLBACK;
