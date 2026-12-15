-- Script de validação real de RLS e RPCs em banco Postgres/Supabase de TESTE (staging).
-- NUNCA execute em produção. Tudo roda em transação com ROLLBACK ao final.
-- Pré-requisito: aplicar migrations na ordem descrita em docs/staging-rls-runbook.md.

BEGIN;

DO $$
DECLARE
  v_user_a CONSTANT uuid := '11111111-1111-4111-8111-111111111111';
  v_user_b CONSTANT uuid := '22222222-2222-4222-8222-222222222222';
  v_cnt integer;
  v_ev_a uuid;
  v_ev_b uuid;
  v_failed boolean;
BEGIN
  -- 0. Verifica dependência de audit_log e policies exatas
  FOR v_cnt IN
    SELECT count(*) FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('commands', 'approvals', 'audit_log', 'hub_events')
  LOOP
    IF v_cnt <> 4 THEN
      RAISE EXCEPTION 'Esperadas exatamente 4 policies (1 SELECT do dono por tabela), encontradas: %', v_cnt;
    END IF;
  END LOOP;

  -- 1. Como service_role, emite 1 evento para user_a e 1 para user_b
  EXECUTE 'SET LOCAL ROLE service_role';
  SELECT (public.hub_emit_event(v_user_a, 'test.event', 'mock', 'Evento A', 'Resumo A', 'important', 'personal', 'dedup-a', NULL, '{}'::jsonb)->>'eventId')::uuid INTO v_ev_a;
  SELECT (public.hub_emit_event(v_user_b, 'test.event', 'mock', 'Evento B', 'Resumo B', 'important', 'personal', 'dedup-b', NULL, '{}'::jsonb)->>'eventId')::uuid INTO v_ev_b;
  IF v_ev_a IS NULL OR v_ev_b IS NULL THEN
    RAISE EXCEPTION 'hub_emit_event via service_role falhou.';
  END IF;

  -- 2. Como authenticated (user_a): lê APENAS o próprio evento
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT count(*) INTO v_cnt FROM public.hub_events WHERE id = v_ev_a;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'user_a deveria enxergar seu próprio evento em hub_events.';
  END IF;

  SELECT count(*) INTO v_cnt FROM public.hub_events WHERE id = v_ev_b;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA RLS: user_a enxergou evento de user_b!';
  END IF;

  -- 3. authenticated NÃO pode escrever direto em hub_events
  v_failed := false;
  BEGIN
    INSERT INTO public.hub_events (user_id, dedup_key, type, source, title)
    VALUES (v_user_a, 'forged-1', 'forged', 'client', 'Forjado');
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FALHA RLS: authenticated conseguiu INSERT direto em hub_events!';
  END IF;

  -- 4. authenticated NÃO pode chamar RPC service_role hub_emit_event
  v_failed := false;
  BEGIN
    PERFORM public.hub_emit_event(v_user_a, 'forged', 'client', 'Forjado', 'Resumo', 'info', 'public', 'forged-rpc', NULL, '{}'::jsonb);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FALHA PERMISSÃO: authenticated conseguiu executar hub_emit_event!';
  END IF;

  -- 5. authenticated NÃO pode inserir comando já aprovado nem forjar audit_log
  v_failed := false;
  BEGIN
    INSERT INTO public.commands (user_id, tool, status, source_channel)
    VALUES (v_user_a, 'gmail.send_mail', 'approved', 'desktop');
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FALHA RLS: authenticated conseguiu INSERT direto em commands!';
  END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.audit_log (user_id, event_type, channel)
    VALUES (v_user_a, 'forged.audit', 'desktop');
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FALHA RLS: authenticated conseguiu INSERT direto em audit_log!';
  END IF;

  -- 6. anon NÃO tem acesso a hub_events
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '{}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.hub_events;
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN
    RAISE EXCEPTION 'FALHA RLS: anon conseguiu SELECT em hub_events!';
  END IF;

  RAISE NOTICE 'VALIDAÇÃO RLS + RPCs CONCLUÍDA COM SUCESSO (todas as barreiras aprovadas).';
END;
$$;

ROLLBACK;
