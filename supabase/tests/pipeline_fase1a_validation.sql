-- Suíte executável de prova REAL da Fatia 1A (Painel-esteira dos canais) em STAGING.
-- NUNCA execute em produção. Roda em transação única com ROLLBACK ao final (usuários e
-- dados descartáveis de staging são removidos automaticamente pelo ROLLBACK).
-- Cobre as provas 2 a 7 (a prova 1 é a aplicação e reaplicação idempotente da migration).

BEGIN;

DO $$
DECLARE
  v_run_id text := gen_random_uuid()::text;
  v_user_a uuid := gen_random_uuid();
  v_user_b uuid := gen_random_uuid();
  v_res jsonb;
  v_cnt integer;
  v_tema text;
  v_posts integer;
  v_failed boolean;
BEGIN
  -- Cria 2 usuários descartáveis exclusivos desta execução (removidos pelo ROLLBACK)
  INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  VALUES
    (v_user_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pipeline-a-' || v_run_id || '@staging.invalid', '', now(), now(), now()),
    (v_user_b, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pipeline-b-' || v_run_id || '@staging.invalid', '', now(), now(), now());

  -- PROVA 7 (grants e policies): EXECUTE das 3 RPCs só para service_role; 3 policies SELECT-own
  IF has_function_privilege('authenticated', 'public.pipeline_upsert_item(uuid,text,text,text,text,text,text,text,text,jsonb,timestamptz,timestamptz,boolean)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.pipeline_upsert_item(uuid,text,text,text,text,text,text,text,text,jsonb,timestamptz,timestamptz,boolean)', 'EXECUTE')
     OR has_function_privilege('public', 'public.pipeline_upsert_item(uuid,text,text,text,text,text,text,text,text,jsonb,timestamptz,timestamptz,boolean)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.pipeline_upsert_item(uuid,text,text,text,text,text,text,text,text,jsonb,timestamptz,timestamptz,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FALHA PROVA 7: grants de pipeline_upsert_item incorretos.';
  END IF;

  IF has_function_privilege('authenticated', 'public.pipeline_transition(uuid,text,text,text,text,text,text,boolean,timestamptz,timestamptz,jsonb,timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.pipeline_transition(uuid,text,text,text,text,text,text,boolean,timestamptz,timestamptz,jsonb,timestamptz)', 'EXECUTE')
     OR has_function_privilege('public', 'public.pipeline_transition(uuid,text,text,text,text,text,text,boolean,timestamptz,timestamptz,jsonb,timestamptz)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.pipeline_transition(uuid,text,text,text,text,text,text,boolean,timestamptz,timestamptz,jsonb,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FALHA PROVA 7: grants de pipeline_transition incorretos.';
  END IF;

  IF has_function_privilege('authenticated', 'public.pipeline_upsert_reserve(uuid,text,integer,date,text,text,timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.pipeline_upsert_reserve(uuid,text,integer,date,text,text,timestamptz)', 'EXECUTE')
     OR has_function_privilege('public', 'public.pipeline_upsert_reserve(uuid,text,integer,date,text,text,timestamptz)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.pipeline_upsert_reserve(uuid,text,integer,date,text,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FALHA PROVA 7: grants de pipeline_upsert_reserve incorretos.';
  END IF;

  -- Como service_role: popula item com MESMO id ('tt-25') para A e B + reservas
  EXECUTE 'SET LOCAL ROLE service_role';

  v_res := public.pipeline_upsert_item(
    p_user_id => v_user_a,
    p_id => 'tt-25',
    p_canal => 'tiktok_dentroem3d',
    p_tema => 'Item do Usuario A',
    p_formato => 'Vídeo 9:16',
    p_etapa => 'montagem',
    p_agente_responsavel => 'Rotina TikTok',
    p_fonte => 'staging:test'
  );
  IF COALESCE((v_res->>'ok')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Upsert user_a falhou: %', v_res;
  END IF;

  v_res := public.pipeline_upsert_item(
    p_user_id => v_user_b,
    p_id => 'tt-25',
    p_canal => 'tiktok_dentroem3d',
    p_tema => 'Item do Usuario B',
    p_formato => 'Vídeo 9:16',
    p_etapa => 'revisao',
    p_agente_responsavel => 'Rotina TikTok',
    p_fonte => 'staging:test'
  );
  IF COALESCE((v_res->>'ok')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Upsert user_b falhou: %', v_res;
  END IF;

  -- PROVA 4: RPC com etapa inválida e com canal inválido recusada sem gravar nada
  v_failed := false;
  BEGIN
    PERFORM public.pipeline_upsert_item(
      v_user_a, 'tt-invalido-etapa', 'tiktok_dentroem3d', 'Tema X', 'Vídeo 9:16',
      'etapa_que_nao_existe', 'Rotina', 'staging:test'
    );
  EXCEPTION WHEN invalid_parameter_value OR check_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 4: etapa inválida aceita em pipeline_upsert_item!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM public.pipeline_upsert_item(
      v_user_a, 'tt-invalido-canal', 'canal_desconhecido', 'Tema X', 'Vídeo 9:16',
      'ideia', 'Rotina', 'staging:test'
    );
  EXCEPTION WHEN invalid_parameter_value OR check_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 4: canal inválido aceito em pipeline_upsert_item!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM public.pipeline_transition(
      v_user_a, 'tt-25', 'dedup-bad-stage-' || v_run_id, 'etapa_fake', 'Rotina', 'staging:test'
    );
  EXCEPTION WHEN invalid_parameter_value OR check_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 4: etapa inválida aceita em pipeline_transition!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM public.pipeline_upsert_reserve(
      v_user_a, 'canal_fake', 6, DATE '2027-01-02', 'staging:test'
    );
  EXCEPTION WHEN invalid_parameter_value OR check_violation THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 4: canal inválido aceito em pipeline_upsert_reserve!'; END IF;

  SELECT count(*) INTO v_cnt
  FROM public.pipeline_items
  WHERE user_id = v_user_a AND id IN ('tt-invalido-etapa', 'tt-invalido-canal');
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA PROVA 4: registro inválido foi gravado!'; END IF;

  -- PROVA 5: pipeline_transition válida muda etapa + cria 1 evento; repetir mesma chave mantém 1 evento
  v_res := public.pipeline_transition(
    p_user_id => v_user_a,
    p_item_id => 'tt-25',
    p_dedup_key => 'tr-mont-rev-' || v_run_id,
    p_para_etapa => 'revisao',
    p_ator => 'Rotina TikTok',
    p_fonte => 'staging:test'
  );
  IF COALESCE((v_res->>'ok')::boolean, false) IS NOT TRUE OR COALESCE((v_res->>'deduplicated')::boolean, true) IS NOT FALSE THEN
    RAISE EXCEPTION 'FALHA PROVA 5 (1ª chamada): %', v_res;
  END IF;

  v_res := public.pipeline_transition(
    p_user_id => v_user_a,
    p_item_id => 'tt-25',
    p_dedup_key => 'tr-mont-rev-' || v_run_id,
    p_para_etapa => 'revisao',
    p_ator => 'Rotina TikTok',
    p_fonte => 'staging:test'
  );
  IF COALESCE((v_res->>'ok')::boolean, false) IS NOT TRUE OR COALESCE((v_res->>'deduplicated')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'FALHA PROVA 5 (2ª chamada idempotente): %', v_res;
  END IF;

  SELECT count(*) INTO v_cnt FROM public.pipeline_events WHERE user_id = v_user_a AND item_id = 'tt-25';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'FALHA PROVA 5: esperado 1 evento, encontrados %', v_cnt; END IF;

  -- Cria evento para B também (para testar isolamento de leitura em pipeline_events)
  PERFORM public.pipeline_transition(
    v_user_b, 'tt-25', 'tr-b-' || v_run_id, 'aprovacao_lucas', 'Rotina TikTok', 'staging:test'
  );

  -- PROVA 6: pipeline_upsert_reserve grava e atualiza sem duplicar linha do canal
  PERFORM public.pipeline_upsert_reserve(v_user_a, 'tiktok_dentroem3d', 5, DATE '2027-01-01', 'staging:test');
  PERFORM public.pipeline_upsert_reserve(v_user_a, 'tiktok_dentroem3d', 6, DATE '2027-01-02', 'staging:test');
  PERFORM public.pipeline_upsert_reserve(v_user_b, 'tiktok_dentroem3d', 9, DATE '2027-01-05', 'staging:test');

  SELECT count(*), max(posts_agendados) INTO v_cnt, v_posts
  FROM public.channel_reserve
  WHERE user_id = v_user_a AND canal = 'tiktok_dentroem3d';
  IF v_cnt <> 1 OR v_posts <> 6 THEN
    RAISE EXCEPTION 'FALHA PROVA 6: esperado 1 linha com posts_agendados=6, obtido cnt=%, posts=%', v_cnt, v_posts;
  END IF;

  -- PROVA 2 & 3 (perspectiva User A authenticated)
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_a::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- A lê só o seu 'tt-25'
  SELECT count(*), max(tema) INTO v_cnt, v_tema FROM public.pipeline_items WHERE id = 'tt-25';
  IF v_cnt <> 1 OR v_tema <> 'Item do Usuario A' THEN
    RAISE EXCEPTION 'FALHA PROVA 2 (A items): cnt=%, tema=%', v_cnt, v_tema;
  END IF;

  SELECT count(*) INTO v_cnt FROM public.pipeline_events;
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'FALHA PROVA 2 (A events): esperado 1, obtido %', v_cnt; END IF;

  SELECT count(*), max(posts_agendados) INTO v_cnt, v_posts FROM public.channel_reserve;
  IF v_cnt <> 1 OR v_posts <> 6 THEN RAISE EXCEPTION 'FALHA PROVA 2 (A reserve): cnt=%, posts=%', v_cnt, v_posts; END IF;

  -- A tentando INSERT/UPDATE/DELETE direto nas 3 tabelas: recusado
  v_failed := false;
  BEGIN
    INSERT INTO public.pipeline_items (user_id, id, canal, tema, formato, etapa, agente_responsavel, fonte)
    VALUES (v_user_a, 'forged', 'tiktok_dentroem3d', 'X', 'V', 'ideia', 'A', 'client');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated INSERT em pipeline_items!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.pipeline_items SET tema = 'Hacked' WHERE id = 'tt-25';
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated UPDATE em pipeline_items!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.pipeline_items WHERE id = 'tt-25';
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated DELETE em pipeline_items!'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.pipeline_events (user_id, item_id, dedup_key, canal, para_etapa, ator, fonte)
    VALUES (v_user_a, 'tt-25', 'forged-ev', 'tiktok_dentroem3d', 'agendado', 'client', 'client');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated INSERT em pipeline_events!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.pipeline_events SET ator = 'client' WHERE item_id = 'tt-25';
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated UPDATE em pipeline_events!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.pipeline_events WHERE item_id = 'tt-25';
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated DELETE em pipeline_events!'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.channel_reserve (user_id, canal, posts_agendados, fonte)
    VALUES (v_user_a, 'instagram_futureaihub1', 99, 'client');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated INSERT em channel_reserve!'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.channel_reserve SET posts_agendados = 99 WHERE canal = 'tiktok_dentroem3d';
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated UPDATE em channel_reserve!'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.channel_reserve WHERE canal = 'tiktok_dentroem3d';
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: authenticated DELETE em channel_reserve!'; END IF;

  -- A tentando chamar RPCs service_role diretamente: recusado
  v_failed := false;
  BEGIN
    PERFORM public.pipeline_upsert_reserve(v_user_a, 'tiktok_dentroem3d', 99, DATE '2027-01-10', 'client');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 7: authenticated executou pipeline_upsert_reserve!'; END IF;

  -- PROVA 2 (perspectiva User B authenticated)
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_b::text, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT count(*), max(tema) INTO v_cnt, v_tema FROM public.pipeline_items WHERE id = 'tt-25';
  IF v_cnt <> 1 OR v_tema <> 'Item do Usuario B' THEN
    RAISE EXCEPTION 'FALHA PROVA 2 (B items): cnt=%, tema=%', v_cnt, v_tema;
  END IF;

  SELECT count(*), max(posts_agendados) INTO v_cnt, v_posts FROM public.channel_reserve;
  IF v_cnt <> 1 OR v_posts <> 9 THEN RAISE EXCEPTION 'FALHA PROVA 2 (B reserve): cnt=%, posts=%', v_cnt, v_posts; END IF;

  -- PROVA 3 (perspectiva anon: recusado por insufficient_privilege nas 3 tabelas)
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '{}', true);
  EXECUTE 'SET LOCAL ROLE anon';

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.pipeline_items;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: anon conseguiu ler pipeline_items!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.pipeline_events;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: anon conseguiu ler pipeline_events!'; END IF;

  v_failed := false;
  BEGIN
    PERFORM count(*) FROM public.channel_reserve;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA PROVA 3: anon conseguiu ler channel_reserve!'; END IF;

  RAISE NOTICE 'PIPELINE_FASE1A_ALL_PROOFS_OK (provas 2, 3, 4, 5, 6 e 7 validadas; rollback automatico a seguir)';
END;
$$;

ROLLBACK;
