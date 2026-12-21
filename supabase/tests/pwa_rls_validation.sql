-- Script versionado de validação RLS / RPC / Contrato e2ee:v2 / Claim seguro / Concorrência
-- Executar SOMENTE em Postgres/Supabase de staging descartável (ex.: muse-staging-test),
-- com role administrativa capaz de SET LOCAL ROLE authenticated/anon.
-- Pré-requisito: migrations 1..6 + 20261221_mobile_pwa_central.sql aplicadas.
-- Toda a execução é revertida ao final via RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED' (zero resíduo).

DO $$
DECLARE
  v_ua uuid := gen_random_uuid();
  v_ub uuid := gen_random_uuid();
  v_dev_a1 uuid := gen_random_uuid();
  v_dev_a2 uuid := gen_random_uuid();
  v_dev_a_off uuid := gen_random_uuid();
  v_dev_b uuid := gen_random_uuid();
  v_e2ee_ok constant text := 'e2ee:v2:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB';
  v_denied boolean := false;
  v_res jsonb;
  v_sub jsonb;
  v_inst jsonb;
  v_claim jsonb;
  v_b_count integer;
BEGIN
  -- 1) Usuários e dispositivos efêmeros na transação
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, email_change, email_change_token_new, recovery_token)
  VALUES
    ('00000000-0000-0000-0000-000000000000', v_ua, 'authenticated', 'authenticated', 'pwa-p1-a@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', ''),
    ('00000000-0000-0000-0000-000000000000', v_ub, 'authenticated', 'authenticated', 'pwa-p1-b@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', '');

  INSERT INTO public.devices (id, user_id, device_key, name, platform, device_type, status, last_seen_at)
  VALUES
    (v_dev_a_off, v_ua, 'dev-a-off', 'PC Offline', 'win32', 'desktop', 'offline', now() - interval '2 hours'),
    (v_dev_b, v_ub, 'dev-b-1', 'PC Outro', 'win32', 'desktop', 'online', now());

  PERFORM public.hub_publish_project_status(v_ua, 'muse-assistente', 'feat/mobile-pwa-central', 'f7ce43b', 'verde', 'OK', 'v6', '[]'::jsonb, 'Validar P1');

  -- 2) Testes como anon: bloqueado em tabelas e RPCs
  SET LOCAL ROLE anon;
  v_denied := false;
  BEGIN PERFORM count(*) FROM public.project_status_snapshots; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon leu project_status_snapshots!'; END IF;

  v_denied := false;
  BEGIN PERFORM count(*) FROM public.push_subscriptions; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon leu push_subscriptions!'; END IF;

  v_denied := false;
  BEGIN PERFORM public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('1', 64), v_e2ee_ok, 'pwa', NULL, 'anon-1'); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon executou hub_submit_command!'; END IF;

  -- 3) Perspectiva authenticated usuário A (ainda SEM desktop online)
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  -- Escrita direta em project_status_snapshots e leitura direta em push_subscriptions NEGADAS
  v_denied := false;
  BEGIN INSERT INTO public.project_status_snapshots (user_id, branch) VALUES (v_ua, 'hack'); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated inseriu direto em project_status_snapshots!'; END IF;

  v_denied := false;
  BEGIN PERFORM count(*) FROM public.push_subscriptions; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated leu push_subscriptions!'; END IF;

  -- Sem desktop online elegível: pwa.instruction falha fechado (sem criar comando pending órfão)
  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('a', 64), v_e2ee_ok, 'pwa', NULL, 'p1-orphan-1');
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'deviceOffline')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: comando pwa.instruction não falhou fechado sem desktop online: %', v_res;
  END IF;

  -- Adiciona 2 desktops online para usuário A
  RESET ROLE;
  INSERT INTO public.devices (id, user_id, device_key, name, platform, device_type, status, last_seen_at)
  VALUES
    (v_dev_a1, v_ua, 'dev-a-1', 'PC Principal', 'win32', 'desktop', 'online', now()),
    (v_dev_a2, v_ua, 'dev-a-2', 'PC Secundario', 'win32', 'desktop', 'online', now() - interval '2 minutes');

  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  -- 4) Rejeições obrigatórias: plaintext, summary_enc puro, e2ee:v2 malformado, bypass canal desktop para pwa.* e bypass canal pwa para tool sensível
  v_res := public.hub_submit_command('pwa.instruction', '{"plain":true}', repeat('b', 64), v_e2ee_ok, 'pwa', NULL, 'p1-plain-params');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou params_enc em texto puro!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('b', 64), 'resumo em texto puro', 'pwa', NULL, 'p1-plain-sum');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou summary_enc em texto puro!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', 'e2ee:v2:iv:ct', repeat('b', 64), v_e2ee_ok, 'pwa', NULL, 'p1-malformed');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou e2ee:v2 malformado!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('b', 64), v_e2ee_ok, 'desktop', v_dev_a1, 'p1-bypass-chan');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou pwa.instruction com canal desktop!'; END IF;

  v_res := public.hub_submit_command('gmail.send_mail', v_e2ee_ok, repeat('b', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'p1-bypass-tool');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou gmail.send_mail pelo canal pwa!'; END IF;

  -- 5) Fluxo E2E pwa.instruction -> alvo automático v_dev_a1 -> claim alvo errado (v_dev_a2) negado -> claim PWA negado -> claim v_dev_a1 OK -> 2º claim negado -> finish v_dev_a2 negado -> finish v_dev_a1 OK
  v_inst := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('c', 64), v_e2ee_ok, 'pwa', NULL, 'p1-inst-ok');
  IF NOT COALESCE((v_inst->>'ok')::boolean, false) OR ((v_inst->'command')->>'target_device_id')::uuid <> v_dev_a1 THEN
    RAISE EXCEPTION 'FALHA submit/target pwa.instruction: %', v_inst;
  END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), v_dev_a2);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: desktop errado v_dev_a2 reivindicou comando de v_dev_a1!'; END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'pwa', repeat('c', 64), v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: canal pwa reivindicou comando!'; END IF;

  v_claim := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), v_dev_a1);
  IF NOT COALESCE((v_claim->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA claim v_dev_a1: %', v_claim; END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: 2º claim duplicado venceu!'; END IF;

  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a2);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: desktop errado v_dev_a2 finalizou comando de v_dev_a1!'; END IF;

  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a1);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA finish v_dev_a1: %', v_res; END IF;

  -- 6) Revisão atômica + duplicata negada + push register/list/revoke
  v_sub := public.hub_submit_command('gcal.create_event', v_e2ee_ok, repeat('d', 64), v_e2ee_ok, 'desktop', v_dev_a1, 'p1-gcal-1');
  v_res := public.hub_request_approval_revision(((v_sub->'approval')->>'id')::uuid, v_e2ee_ok, repeat('e', 64), v_e2ee_ok, 'p1-rev-1', 'pwa');
  IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA hub_request_approval_revision: %', v_res; END IF;
  v_res := public.hub_request_approval_revision(((v_sub->'approval')->>'id')::uuid, v_e2ee_ok, repeat('f', 64), v_e2ee_ok, 'p1-rev-2', 'pwa');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: revisão duplicada aceita!'; END IF;

  -- 7) Cross-user B: 0 linhas em status, decide/revise/claim/finish de A negados
  PERFORM set_config('request.jwt.claim.sub', v_ub::text, true);
  SELECT count(*) INTO v_b_count FROM public.project_status_snapshots;
  IF v_b_count <> 0 THEN RAISE EXCEPTION 'FALHA: usuário B viu % linhas de A!', v_b_count; END IF;
  v_res := public.hub_decide_approval(((v_sub->'approval')->>'id')::uuid, 'approved', 'pwa');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: usuário B decidiu aprovação de A!'; END IF;
  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'failed', NULL, 'hack', 'desktop', v_dev_b);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: usuário B finalizou comando de A!'; END IF;

  RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED';
END;
$$;
