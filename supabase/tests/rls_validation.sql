-- Script executável de validação REAL de RLS e RPCs em banco Supabase/Postgres de STAGING/TESTE.
-- NUNCA execute em produção. Tudo roda em transação com ROLLBACK ao final.
-- Pré-requisitos (ver docs/staging-rls-runbook.md):
--   1. Conectar com role administrativa (ex.: `postgres` no Supabase) capaz de executar:
--      SET LOCAL ROLE authenticated / anon / service_role.
--   2. Migrations aplicadas na ordem: fase1 (cria audit_log) -> fase2 (OAuth) -> fase4 -> 20261214 -> 20261215.
--   3. Pelo menos 2 usuários reais em auth.users no projeto de staging (se houver < 2, o script
--      tenta criar 2 usuários sintéticos temporários dentro desta transação que sofre ROLLBACK).

BEGIN;

DO $$
DECLARE
  v_user_a uuid;
  v_user_b uuid;
  v_res_a jsonb;
  v_res_b jsonb;
  v_deliv jsonb;
  v_ev_a uuid;
  v_ev_b uuid;
  v_cmd_a uuid;
  v_cnt integer;
  v_failed boolean;
BEGIN
  -- 0. Verifica existência de 2 usuários reais em auth.users (respeita FK para auth.users)
  SELECT id INTO v_user_a FROM auth.users ORDER BY created_at ASC LIMIT 1;
  SELECT id INTO v_user_b FROM auth.users WHERE id <> COALESCE(v_user_a, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY created_at ASC LIMIT 1;

  IF v_user_a IS NULL THEN
    v_user_a := gen_random_uuid();
    INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
    VALUES (v_user_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'staging-user-a@example.invalid', '', now(), now(), now());
  END IF;

  IF v_user_b IS NULL THEN
    v_user_b := gen_random_uuid();
    INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
    VALUES (v_user_b, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'staging-user-b@example.invalid', '', now(), now(), now());
  END IF;

  -- 1. Confere contagem exata de policies (1 SELECT do dono por tabela crítica)
  SELECT count(*) INTO v_cnt
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('commands', 'approvals', 'audit_log', 'hub_events');
  IF v_cnt <> 4 THEN
    RAISE EXCEPTION 'Esperadas exatamente 4 policies (1 SELECT do dono por tabela), encontradas: %', v_cnt;
  END IF;

  -- 2. Como service_role, emite eventos usando a assinatura REAL de public.hub_emit_event
  EXECUTE 'SET LOCAL ROLE service_role';

  v_res_a := public.hub_emit_event(
    p_user_id => v_user_a,
    p_dedup_key => 'staging-dedup-a-' || v_user_a::text,
    p_type => 'calendar.meeting_soon',
    p_source => 'google',
    p_category => 'calendar',
    p_priority => 'important',
    p_sensitivity => 'personal',
    p_title_enc => 'Evento Staging A',
    p_safe_summary_enc => 'Resumo Staging A',
    p_external_ref => 'google:event:staging-a'
  );
  IF COALESCE((v_res_a->>'ok')::boolean, false) IS NOT TRUE OR (v_res_a->>'eventId') IS NULL THEN
    RAISE EXCEPTION 'hub_emit_event para user_a falhou: %', v_res_a;
  END IF;
  v_ev_a := (v_res_a->>'eventId')::uuid;

  v_res_b := public.hub_emit_event(
    p_user_id => v_user_b,
    p_dedup_key => 'staging-dedup-b-' || v_user_b::text,
    p_type => 'calendar.meeting_soon',
    p_source => 'google',
    p_category => 'calendar',
    p_priority => 'important',
    p_sensitivity => 'personal',
    p_title_enc => 'Evento Staging B',
    p_safe_summary_enc => 'Resumo Staging B',
    p_external_ref => 'google:event:staging-b'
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

  -- Cria conexão e token OAuth fictício para user_a via service_role (para testar isolamento de oauth_connections/oauth_tokens)
  INSERT INTO public.oauth_connections (user_id, provider, status, account_label, scopes)
  VALUES (v_user_a, 'google', 'active', 'u***@example.invalid', ARRAY['openid', 'email'])
  ON CONFLICT (user_id, provider) DO UPDATE SET status = 'active';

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
    VALUES (v_user_a, 'forged-ins-1', 'forged', 'client', 'Forjado');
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
    PERFORM public.hub_emit_event(v_user_a, 'forged-rpc-1', 'forged', 'client');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PERMISSÃO: authenticated executou hub_emit_event!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM public.hub_mark_event_delivery(v_user_a, v_ev_a, 'voice', 'spoken');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PERMISSÃO: authenticated executou hub_mark_event_delivery!'; END IF;

  -- Escrita direta negada em commands, approvals e audit_log
  v_failed := false;
  BEGIN
    INSERT INTO public.commands (user_id, tool, status, source_channel)
    VALUES (v_user_a, 'gmail.send_mail', 'approved', 'desktop');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated inseriu comando approved direto!'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.approvals (user_id, command_id, status, summary)
    VALUES (v_user_a, gen_random_uuid(), 'approved', 'Forjada');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated inseriu approval direto!'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.audit_log (user_id, event_type, channel)
    VALUES (v_user_a, 'forged.audit', 'desktop');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: authenticated forjou audit_log!'; END IF;

  -- authenticated NÃO lê nem escreve oauth_tokens
  SELECT count(*) INTO v_cnt FROM public.oauth_tokens;
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA RLS: authenticated enxergou linhas em oauth_tokens!'; END IF;

  -- Submissão legítima via RPC hub_submit_command cria comando awaiting_approval para user_a
  v_res_a := public.hub_submit_command(
    p_tool => 'gmail.send_mail',
    p_provider => 'google',
    p_params_enc => '{}',
    p_params_hash => 'hash-staging-a',
    p_summary => 'Enviar e-mail teste staging',
    p_source_channel => 'desktop',
    p_idempotency_key => 'idem-staging-a-' || v_user_a::text,
    p_expires_at => now() + interval '10 minutes'
  );
  IF COALESCE((v_res_a->>'ok')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'hub_submit_command para user_a falhou: %', v_res_a;
  END IF;
  v_cmd_a := (v_res_a->'command'->>'id')::uuid;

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

  -- 5. Perspectiva anon: sem acesso a nenhuma tabela sensível
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '{}', true);
  EXECUTE 'SET LOCAL ROLE anon';

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.hub_events;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: anon conseguiu SELECT em hub_events!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.commands;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA RLS: anon conseguiu SELECT em commands!'; END IF;

  RAISE NOTICE 'VALIDAÇÃO RLS + RPCs CONCLUÍDA COM SUCESSO (usuário A, usuário B, anon e service_role validados).';
END;
$$;

ROLLBACK;
