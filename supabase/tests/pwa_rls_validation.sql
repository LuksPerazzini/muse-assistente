-- Script versionado de validação RLS / RPC / Contrato *_enc / Separação Executor x PWA
-- Executar SOMENTE em Postgres/Supabase de staging descartável (ex.: muse-staging-test),
-- com role administrativa capaz de SET LOCAL ROLE authenticated/anon.
-- Pré-requisito: migrations 1..6 + 20261221_mobile_pwa_central.sql aplicadas.
-- Toda a execução é revertida ao final via RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED' (zero resíduo).

DO $$
DECLARE
  v_ua uuid := gen_random_uuid();
  v_ub uuid := gen_random_uuid();
  v_dev_a uuid := gen_random_uuid();
  v_dev_b uuid := gen_random_uuid();
  v_push_denied boolean := false;
  v_reg jsonb;
  v_list jsonb;
  v_rev jsonb;
  v_plain_rej jsonb;
  v_chan_rej jsonb;
  v_foreign_dev jsonb;
  v_pwa_claim jsonb;
  v_sub jsonb;
  v_rev_req jsonb;
  v_rev_dup jsonb;
  v_inst jsonb;
  v_claim jsonb;
  v_claim_dup jsonb;
  v_fin jsonb;
  v_b_count integer;
  v_b_rev jsonb;
BEGIN
  -- Cria 2 usuários e 2 dispositivos desktop efêmeros na transação
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, email_change, email_change_token_new, recovery_token)
  VALUES
    ('00000000-0000-0000-0000-000000000000', v_ua, 'authenticated', 'authenticated', 'pwa-val-a@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', ''),
    ('00000000-0000-0000-0000-000000000000', v_ub, 'authenticated', 'authenticated', 'pwa-val-b@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', '');

  INSERT INTO public.devices (id, user_id, device_key, name, platform, status, last_seen_at)
  VALUES
    (v_dev_a, v_ua, 'dev-key-a', 'PC Lucas Staging', 'win32', 'online', now()),
    (v_dev_b, v_ub, 'dev-key-b', 'PC Outro Staging', 'win32', 'online', now());

  -- Publica status via service_role para usuário A
  PERFORM public.hub_publish_project_status(v_ua, 'muse-assistente', 'feat/mobile-pwa-central', '2c88781', 'verde', 'OK', 'v6', '[]'::jsonb, 'Validar staging');

  -- Perspectiva authenticated usuário A
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  -- 1) SELECT direto em push_subscriptions DEVE falhar com insufficient_privilege
  BEGIN
    PERFORM count(*) FROM public.push_subscriptions;
  EXCEPTION WHEN insufficient_privilege THEN
    v_push_denied := true;
  END;
  IF NOT v_push_denied THEN RAISE EXCEPTION 'FALHA: authenticated leu push_subscriptions!'; END IF;

  -- 2) Registrar push, listar metadados sem endpoint/chaves e revogar
  v_reg := public.hub_register_push_subscription('Celular Staging', 'https://push.example.invalid/s1', 'p256_secret_1', 'auth_secret_1', 'important', true, '22:00', '07:00');
  IF NOT COALESCE((v_reg->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA register push: %', v_reg; END IF;
  v_list := public.hub_list_my_mobile_devices();
  IF (v_list::text LIKE '%push.example.invalid%') OR (v_list::text LIKE '%p256_secret_1%') OR (v_list::text LIKE '%auth_secret_1%') THEN
    RAISE EXCEPTION 'FALHA: hub_list_my_mobile_devices vazou segredo/endpoint!';
  END IF;
  v_rev := public.hub_revoke_push_subscription((v_reg->>'subscriptionId')::uuid);
  IF NOT COALESCE((v_rev->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA revoke push: %', v_rev; END IF;

  -- 3) Servidor rejeita texto puro em params_enc/summary_enc, canal inválido e target_device_id de outro usuário
  v_plain_rej := public.hub_submit_command('pwa.instruction', '{"instruction":"texto puro"}', repeat('1', 64), 'resumo puro', 'pwa', NULL, 'val-plain-1');
  IF COALESCE((v_plain_rej->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: servidor aceitou plaintext em *_enc!'; END IF;

  v_chan_rej := public.hub_submit_command('pwa.instruction', 'e2ee:v2:iv:ct', repeat('2', 64), 'e2ee:v2:iv:sum', 'canal_invalido', NULL, 'val-chan-1');
  IF COALESCE((v_chan_rej->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: servidor aceitou canal inválido!'; END IF;

  v_foreign_dev := public.hub_submit_command('pwa.instruction', 'e2ee:v2:iv:ct', repeat('3', 64), 'e2ee:v2:iv:sum', 'pwa', v_dev_b, 'val-fdev-1');
  IF COALESCE((v_foreign_dev->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: servidor aceitou target_device_id de outro usuário!'; END IF;

  -- 4) Fluxo E2E pwa.instruction -> target_device_id resolvido automaticamente para PC de A -> PWA bloqueado no claim -> desktop reivindica 1x e conclui
  v_inst := public.hub_submit_command('pwa.instruction', 'e2ee:v2:iv:inst', repeat('4', 64), 'e2ee:v2:iv:isum', 'pwa', NULL, 'val-inst-1');
  IF NOT COALESCE((v_inst->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA submit pwa.instruction: %', v_inst; END IF;
  IF ((v_inst->'command')->>'target_device_id')::uuid <> v_dev_a THEN
    RAISE EXCEPTION 'FALHA: target_device_id não foi resolvido para o desktop do usuário A!';
  END IF;

  v_pwa_claim := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'pwa', repeat('4', 64));
  IF COALESCE((v_pwa_claim->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: canal PWA conseguiu reivindicar execução!'; END IF;

  v_claim := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('4', 64));
  IF NOT COALESCE((v_claim->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA claim desktop: %', v_claim; END IF;

  -- 2º claim concorrente/duplicado deve falhar
  v_claim_dup := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('4', 64));
  IF COALESCE((v_claim_dup->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: 2º claim duplicado venceu!'; END IF;

  v_fin := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', 'e2ee:v2:iv:ok', NULL, 'desktop');
  IF NOT COALESCE((v_fin->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA finish desktop: %', v_fin; END IF;

  -- 5) Fluxo atômico pedir correção + 2ª tentativa duplicada recusada
  v_sub := public.hub_submit_command('gcal.create_event', 'e2ee:v2:iv:ev', repeat('5', 64), 'e2ee:v2:iv:esum', 'desktop', v_dev_a, 'val-gcal-1');
  v_rev_req := public.hub_request_approval_revision(((v_sub->'approval')->>'id')::uuid, 'e2ee:v2:iv:rv', repeat('6', 64), 'e2ee:v2:iv:rsum', 'val-rev-1', 'pwa');
  IF NOT COALESCE((v_rev_req->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA hub_request_approval_revision: %', v_rev_req; END IF;
  IF (v_rev_req->>'targetDeviceId')::uuid <> v_dev_a THEN RAISE EXCEPTION 'FALHA: revisão não herdou targetDeviceId!'; END IF;

  v_rev_dup := public.hub_request_approval_revision(((v_sub->'approval')->>'id')::uuid, 'e2ee:v2:iv:rv2', repeat('7', 64), 'e2ee:v2:iv:rsum2', 'val-rev-2', 'pwa');
  IF COALESCE((v_rev_dup->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: revisão duplicada foi aceita!'; END IF;

  -- 6) Isolamento usuário B
  PERFORM set_config('request.jwt.claim.sub', v_ub::text, true);
  SELECT count(*) INTO v_b_count FROM public.project_status_snapshots;
  IF v_b_count <> 0 THEN RAISE EXCEPTION 'FALHA: usuário B viu % linhas de A!', v_b_count; END IF;
  v_b_rev := public.hub_request_approval_revision(((v_sub->'approval')->>'id')::uuid, 'e2ee:v2:iv:x', repeat('8', 64), 'e2ee:v2:iv:y', 'val-b-1', 'pwa');
  IF COALESCE((v_b_rev->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: usuário B revisou aprovação de A!'; END IF;

  RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED';
END;
$$;
