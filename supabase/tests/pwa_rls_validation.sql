-- Script versionado de validação RLS / RPC / Devices / Contrato e2ee:v2 canônico / Claim & Finish / Alvos / Concorrência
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
  v_dev_a_stale uuid := gen_random_uuid();
  v_dev_a_mobile uuid := gen_random_uuid();
  v_dev_b uuid := gen_random_uuid();
  v_e2ee_ok constant text := 'e2ee:v2:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB';
  v_denied boolean := false;
  v_res jsonb;
  v_sub jsonb;
  v_sub_off jsonb;
  v_inst jsonb;
  v_claim jsonb;
  v_claim_sens jsonb;
  v_b_count integer;
BEGIN
  -- 1) Usuários e dispositivos iniciais (ainda SEM desktop online/fresco para A)
  INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, email_change, email_change_token_new, recovery_token)
  VALUES
    ('00000000-0000-0000-0000-000000000000', v_ua, 'authenticated', 'authenticated', 'pwa-fn-a@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', ''),
    ('00000000-0000-0000-0000-000000000000', v_ub, 'authenticated', 'authenticated', 'pwa-fn-b@example.invalid', '', now(), '{}'::jsonb, '{}'::jsonb, now(), now(), '', '', '', '');

  INSERT INTO public.devices (id, user_id, device_key, name, platform, device_type, status, last_seen_at)
  VALUES
    (v_dev_a_stale, v_ua, 'dev-a-stale', 'PC Stale', 'win32', 'desktop', 'online', now() - interval '25 minutes'),
    (v_dev_a_mobile, v_ua, 'dev-a-mob', 'Celular A', 'ios', 'mobile', 'online', now()),
    (v_dev_b, v_ub, 'dev-b-1', 'PC Outro', 'win32', 'desktop', 'online', now());

  PERFORM public.hub_publish_project_status(v_ua, 'muse-assistente', 'feat/mobile-pwa-central', 'bf3a52c', 'verde', 'OK', 'v6', '[]'::jsonb, 'Validar bloqueios funcionais');

  -- 2) Testes como anon: bloqueado em tabelas e RPCs
  SET LOCAL ROLE anon;
  v_denied := false;
  BEGIN PERFORM count(*) FROM public.project_status_snapshots; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon leu project_status_snapshots!'; END IF;

  v_denied := false;
  BEGIN PERFORM count(*) FROM public.push_subscriptions; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon leu push_subscriptions!'; END IF;

  v_denied := false;
  BEGIN PERFORM count(*) FROM public.devices; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon leu devices!'; END IF;

  v_denied := false;
  BEGIN PERFORM public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('1', 64), v_e2ee_ok, 'pwa', NULL, 'anon-1'); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon executou hub_submit_command!'; END IF;

  v_denied := false;
  BEGIN PERFORM public.hub_publish_project_status(v_ua, 'muse-assistente', 'main', 'x', 'x', 'x', 'x', '[]'::jsonb, 'x'); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: anon executou hub_publish_project_status!'; END IF;

  -- 3) Perspectiva authenticated usuário A (sem desktop online/fresco)
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  -- Grants: escrita direta em devices, project_status_snapshots, leitura em push_subscriptions e chamada a hub_publish_project_status NEGADAS
  v_denied := false;
  BEGIN INSERT INTO public.devices (user_id, device_key, name, platform, device_type, status, last_seen_at) VALUES (v_ua, 'forged-dev', 'Fake PC', 'win32', 'desktop', 'online', now()); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated fabricou linha direta em public.devices!'; END IF;

  v_denied := false;
  BEGIN UPDATE public.devices SET device_type = 'desktop', status = 'online', last_seen_at = now() WHERE id = v_dev_a_mobile; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated alterou public.devices diretamente!'; END IF;

  v_denied := false;
  BEGIN DELETE FROM public.devices WHERE id = v_dev_a_mobile; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated apagou public.devices diretamente!'; END IF;

  v_denied := false;
  BEGIN INSERT INTO public.project_status_snapshots (user_id, branch) VALUES (v_ua, 'hack'); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated inseriu direto em project_status_snapshots!'; END IF;

  v_denied := false;
  BEGIN PERFORM count(*) FROM public.push_subscriptions; EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated leu push_subscriptions!'; END IF;

  v_denied := false;
  BEGIN PERFORM public.hub_publish_project_status(v_ua, 'muse-assistente', 'hack', 'x', 'x', 'x', 'x', '[]'::jsonb, 'x'); EXCEPTION WHEN insufficient_privilege THEN v_denied := true; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'FALHA: authenticated executou hub_publish_project_status!'; END IF;

  -- RPC hub_register_device impede upgrade mobile->desktop, impede desktop com plataforma mobile, impede seed em mobile/pwa, impede troca de platform/device_type e protege e2ee_check_enc write-once
  v_res := public.hub_register_device('dev-a-mob', 'Fake Upgrade', 'win32', 'desktop', '[]'::jsonb);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device permitiu promover mobile para desktop!'; END IF;

  v_res := public.hub_register_device('fake-ios-desk', 'Fake iOS', 'ios', 'desktop', '[]'::jsonb, NULL);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device aceitou desktop com platform=ios!'; END IF;

  v_res := public.hub_register_device('fake-pwa-seed', 'PWA Seed Poison', 'web', 'pwa', '[]'::jsonb, v_e2ee_ok);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device permitiu mobile/pwa gravar e2ee_check_enc!'; END IF;

  v_res := public.hub_register_device('fake-bad-seed', 'PC Bad Seed', 'win32', 'desktop', '[]'::jsonb, 'plaintext-seed');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device aceitou e2ee_check_enc em texto puro!'; END IF;

  -- Troca de platform e device_type em desktop existente deve ser recusada; seed existente deve ser preservado (write-once)
  v_res := public.hub_register_device('dev-a-seed-lock', 'PC Seed Lock', 'win32', 'desktop', '[]'::jsonb, v_e2ee_ok);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR (v_res->'device'->>'e2ee_check_enc') <> v_e2ee_ok THEN
    RAISE EXCEPTION 'FALHA: registro inicial de desktop com seed legítimo falhou: %', v_res;
  END IF;

  v_res := public.hub_register_device('dev-a-seed-lock', 'PC Seed Lock', 'linux', 'desktop', '[]'::jsonb, v_e2ee_ok);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device permitiu trocar platform win32->linux!'; END IF;

  v_res := public.hub_register_device('dev-a-seed-lock', 'PC Seed Lock', 'win32', 'mobile', '[]'::jsonb, NULL);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device permitiu trocar device_type desktop->mobile!'; END IF;

  -- Seed divergente DEVE retornar erro explícito (ok=false, seedConflict=true), nunca ok=true silencioso;
  -- re-registro com p_e2ee_check_enc NULL (ou idêntico) preserva o seed original e sucede!
  v_res := public.hub_register_device('dev-a-seed-lock', 'PC Seed Lock', 'win32', 'desktop', '[]'::jsonb, 'e2ee:v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDDDD');
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'seedConflict')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: seed divergente deveria retornar ok=false e seedConflict=true: %', v_res;
  END IF;

  v_res := public.hub_register_device('dev-a-seed-lock', 'PC Seed Lock', 'win32', 'desktop', '[]'::jsonb, NULL);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR (v_res->'device'->>'e2ee_check_enc') <> v_e2ee_ok THEN
    RAISE EXCEPTION 'FALHA: re-registro com seed NULL deveria preservar seed original: %', v_res;
  END IF;

  -- Heartbeat falso (device inexistente ou de outro usuário) e mark_offline inexistente devem falhar; mark_offline real bloqueia novos envios
  v_res := public.hub_device_heartbeat('dev-nao-existe');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_device_heartbeat aceitou dispositivo inexistente!'; END IF;

  v_res := public.hub_device_heartbeat('dev-b-1');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_device_heartbeat aceitou dispositivo de outro usuário!'; END IF;

  v_res := public.hub_mark_device_offline('dev-nao-existe');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_mark_device_offline aceitou dispositivo inexistente!'; END IF;

  v_res := public.hub_device_heartbeat('dev-a-seed-lock');
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR (v_res->'device'->>'e2ee_check_enc') <> v_e2ee_ok OR (v_res->'device'->>'platform') <> 'win32' THEN
    RAISE EXCEPTION 'FALHA: heartbeat legítimo falhou ou alterou imutáveis: %', v_res;
  END IF;

  v_res := public.hub_mark_device_offline('dev-a-seed-lock');
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR (v_res->'device'->>'status') <> 'offline' THEN
    RAISE EXCEPTION 'FALHA: hub_mark_device_offline falhou para dispositivo próprio: %', v_res;
  END IF;

  -- Bypass pwa.request_revision direto via hub_submit_command DEVE ser recusado
  v_res := public.hub_submit_command('pwa.request_revision', v_e2ee_ok, repeat('a', 64), v_e2ee_ok, 'pwa', NULL, 'fn-bypass-rev-direct');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_submit_command aceitou pwa.request_revision diretamente!'; END IF;

  -- Sem desktop online/fresco: alvo automático, alvo stale, alvo mobile e alvo cross-user DEVEM falhar fechado
  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('a', 64), v_e2ee_ok, 'pwa', NULL, 'fn-orphan-auto');
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'deviceOffline')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: pwa.instruction não falhou fechado sem desktop online: %', v_res;
  END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('a', 64), v_e2ee_ok, 'pwa', v_dev_a_stale, 'fn-target-stale');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou desktop stale!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('a', 64), v_e2ee_ok, 'pwa', v_dev_a_mobile, 'fn-target-mobile');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou alvo mobile!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('a', 64), v_e2ee_ok, 'pwa', v_dev_b, 'fn-target-cross');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou alvo cross-user!'; END IF;

  -- 4) Adiciona 2 desktops online para usuário A -> alvo automático com >1 desktop DEVE exigir escolha explícita
  RESET ROLE;
  INSERT INTO public.devices (id, user_id, device_key, name, platform, device_type, status, last_seen_at)
  VALUES
    (v_dev_a1, v_ua, 'dev-a-1', 'PC Principal', 'win32', 'desktop', 'online', now()),
    (v_dev_a2, v_ua, 'dev-a-2', 'PC Secundario', 'win32', 'desktop', 'online', now() - interval '2 minutes');

  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('m', 64), v_e2ee_ok, 'pwa', NULL, 'fn-multi-desktop');
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'multipleDesktops')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: com 2 desktops online, alvo NULL deveria retornar multipleDesktops: %', v_res;
  END IF;

  -- 5) Regex canônica base64 RFC 4648 + plaintext + bypass de canal
  v_res := public.hub_submit_command('pwa.instruction', '{"plain":true}', repeat('b', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-plain-params');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou params_enc em texto puro!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('b', 64), 'resumo em texto puro', 'pwa', v_dev_a1, 'fn-plain-sum');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou summary_enc em texto puro!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', 'e2ee:v2:AAAAAAAAAAAAAAAA==:BBBBBBBBBBBBBBBBBBBBBBBB', repeat('b', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-noncanon-iv');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou IV com padding não-canônico!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', 'e2ee:v2:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBB', repeat('b', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-noncanon-len');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou ciphertext com comprimento base64 inválido!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', 'e2ee:v2:AAAAAAAAAAAAAAAA:BB==BBBBBBBBBBBBBBBBBBBB', repeat('b', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-noncanon-midpad');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou padding no meio do base64!'; END IF;

  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('b', 64), v_e2ee_ok, 'desktop', v_dev_a1, 'fn-bypass-chan');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou pwa.instruction com canal desktop!'; END IF;

  v_res := public.hub_submit_command('gmail.send_mail', v_e2ee_ok, repeat('b', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-bypass-tool');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou gmail.send_mail pelo canal pwa!'; END IF;

  -- 6) Claim & Finish fechados sem p_device_id + lease expirado + alvo/reclamante divergentes
  v_inst := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('c', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-inst-ok');
  IF NOT COALESCE((v_inst->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA submit pwa.instruction explícito: %', v_inst; END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), NULL);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_claim_command aceitou p_device_id NULL em pwa.instruction!'; END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), v_dev_a2);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: desktop errado v_dev_a2 reivindicou comando de v_dev_a1!'; END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'pwa', repeat('c', 64), v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: canal pwa reivindicou comando!'; END IF;

  v_claim := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), v_dev_a1);
  IF NOT COALESCE((v_claim->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA claim v_dev_a1: %', v_claim; END IF;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('c', 64), v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: 2º claim duplicado venceu!'; END IF;

  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', NULL);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_finish_command aceitou p_device_id NULL!'; END IF;

  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a2);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: desktop errado v_dev_a2 finalizou comando de v_dev_a1!'; END IF;

  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a1);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA finish v_dev_a1: %', v_res; END IF;

  -- Finish idempotente (retry de rede com mesmo lease/status/dispositivo) DEVE retornar ok:true + idempotent:true;
  -- retry com lease DIFERENTE DEVE ser recusado!
  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, gen_random_uuid(), 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: finish idempotente aceitou lease diferente!'; END IF;

  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a1);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'idempotent')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: finish idempotente não retornou ok/idempotent: %', v_res;
  END IF;

  -- Idempotência divergente (mesma chave com params_hash diferente) DEVE retornar conflito;
  -- plaintext em canal desktop também DEVE ser recusado no servidor
  v_res := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('7', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-inst-ok');
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'conflict')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: idempotência divergente não retornou conflict: %', v_res;
  END IF;
  v_res := public.hub_submit_command('device.get_status', '{"plain":1}', repeat('8', 64), '', 'desktop', v_dev_a1, 'fn-desk-plain');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: aceitou params_enc plaintext no canal desktop!'; END IF;

  -- platform é imutável após registro inicial (recusa explícita ok=false)
  v_res := public.hub_register_device('dev-a-1', 'PC Principal', 'linux', 'desktop', '[]'::jsonb, 'e2ee:v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDDDD');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_register_device aceitou troca de platform em dev-a-1!'; END IF;

  -- email.confirm_sent (não-reclaimável) com lease expirado -> target errado (v_dev_a2) NÃO pode forçar unknown;
  -- target correto (v_dev_a1) transita para unknown!
  v_sub := public.hub_submit_command('email.confirm_sent', v_e2ee_ok, repeat('6', 64), v_e2ee_ok, 'desktop', v_dev_a1, 'fn-confirm-sent-exp');
  v_claim := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('6', 64), v_dev_a1);
  RESET ROLE;
  UPDATE public.commands SET lease_expires_at = now() - interval '1 minute' WHERE id = ((v_sub->'command')->>'id')::uuid;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  v_res := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('6', 64), v_dev_a2);
  IF COALESCE((v_res->>'ok')::boolean, false) OR COALESCE((v_res->>'unknown')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: desktop errado v_dev_a2 forçou unknown em comando de v_dev_a1: %', v_res;
  END IF;
  v_res := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('6', 64), v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'unknown')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: email.confirm_sent expirado deveria virar unknown para v_dev_a1: %', v_res;
  END IF;

  -- Idempotente em running com lease expirado E expires_at vencido (TTL == lease) -> sai de running para 'expired'
  v_sub := public.hub_submit_command('device.get_status', v_e2ee_ok, repeat('5', 64), v_e2ee_ok, 'desktop', v_dev_a1, 'fn-ttl-eq-lease');
  v_claim := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('5', 64), v_dev_a1);
  RESET ROLE;
  UPDATE public.commands SET lease_expires_at = now() - interval '1 minute', expires_at = now() - interval '1 minute' WHERE id = ((v_sub->'command')->>'id')::uuid;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  v_res := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('5', 64), v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'expired')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: running idempotente com lease+TTL vencidos deveria virar expired: %', v_res;
  END IF;

  -- Par nulo consistente (email.confirm_sent órfão sem target/device): finish('unknown') expirado + retry idempotente aceitos
  v_sub := public.hub_submit_command('email.confirm_sent', v_e2ee_ok, repeat('4', 64), v_e2ee_ok, 'desktop', NULL, 'fn-null-dev-finish');
  v_claim := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('4', 64), NULL);
  RESET ROLE;
  UPDATE public.commands SET lease_expires_at = now() - interval '1 minute' WHERE id = ((v_sub->'command')->>'id')::uuid;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  v_res := public.hub_finish_command(((v_sub->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'unknown', NULL, 'expirado órfão', 'desktop', NULL);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'leaseExpired')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: finish(unknown) com par device nulo deveria ser aceito: %', v_res;
  END IF;
  v_res := public.hub_finish_command(((v_sub->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'unknown', NULL, 'expirado órfão', 'desktop', NULL);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'idempotent')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: finish idempotente com par device nulo falhou: %', v_res;
  END IF;

  -- Renovação de lease (hub_renew_command_lease) e transição unknown em lease expirado de comando sensível
  v_sub := public.hub_submit_command('gcal.create_event', v_e2ee_ok, repeat('d', 64), v_e2ee_ok, 'desktop', NULL, 'fn-sens-1');
  PERFORM public.hub_decide_approval(((v_sub->'approval')->>'id')::uuid, 'approved', 'pwa');

  v_res := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('d', 64), NULL);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: comando sensível approved aceitou claim com p_device_id NULL!'; END IF;

  v_claim_sens := public.hub_claim_command(((v_sub->'command')->>'id')::uuid, 'desktop', repeat('d', 64), v_dev_a1);
  IF NOT COALESCE((v_claim_sens->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA claim comando sensível com v_dev_a1: %', v_claim_sens; END IF;

  v_res := public.hub_renew_command_lease(((v_sub->'command')->>'id')::uuid, (v_claim_sens->>'lease')::uuid, v_dev_a2, 'desktop');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: dispositivo errado v_dev_a2 renovou lease de v_dev_a1!'; END IF;

  v_res := public.hub_renew_command_lease(((v_sub->'command')->>'id')::uuid, (v_claim_sens->>'lease')::uuid, v_dev_a1, 'desktop');
  IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA renew lease v_dev_a1: %', v_res; END IF;

  -- Simula lease expirado em comando sensível: finish('completed') falha, finish('unknown') é tratável!
  RESET ROLE;
  UPDATE public.commands SET lease_expires_at = now() - interval '1 minute' WHERE id = ((v_sub->'command')->>'id')::uuid;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  v_res := public.hub_finish_command(((v_sub->'command')->>'id')::uuid, (v_claim_sens->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a1);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: hub_finish_command aceitou completed com lease expirado!'; END IF;

  v_res := public.hub_finish_command(((v_sub->'command')->>'id')::uuid, (v_claim_sens->>'lease')::uuid, 'unknown', NULL, 'timeout longo', 'desktop', v_dev_a1);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'leaseExpired')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: hub_finish_command(unknown) deveria tratar lease expirado: %', v_res;
  END IF;

  -- Reclaim seguro de pwa.instruction idempotente quando lease expira
  v_inst := public.hub_submit_command('pwa.instruction', v_e2ee_ok, repeat('9', 64), v_e2ee_ok, 'pwa', v_dev_a1, 'fn-reclaim-1');
  v_claim := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('9', 64), v_dev_a1);
  RESET ROLE;
  UPDATE public.commands SET lease_expires_at = now() - interval '1 minute' WHERE id = ((v_inst->'command')->>'id')::uuid;
  PERFORM set_config('request.jwt.claim.sub', v_ua::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;

  v_res := public.hub_claim_command(((v_inst->'command')->>'id')::uuid, 'desktop', repeat('9', 64), v_dev_a1);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'reclaimed')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: reclaim seguro de pwa.instruction com lease expirado falhou: %', v_res;
  END IF;
  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_res->>'lease')::uuid, 'completed', v_e2ee_ok, NULL, 'desktop', v_dev_a1);
  IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA finish após reclaim: %', v_res; END IF;

  -- 7) Revisão atômica: NÃO faz fallback silencioso quando desktop original fica offline (mesmo com v_dev_a2 online!)
  v_sub_off := public.hub_submit_command('gcal.create_event', v_e2ee_ok, repeat('e', 64), v_e2ee_ok, 'desktop', v_dev_a1, 'fn-rev-nofb');
  PERFORM public.hub_mark_device_offline('dev-a-1');
  v_res := public.hub_request_approval_revision(((v_sub_off->'approval')->>'id')::uuid, v_e2ee_ok, repeat('f', 64), v_e2ee_ok, 'fn-rev-1', 'pwa');
  IF COALESCE((v_res->>'ok')::boolean, false) OR NOT COALESCE((v_res->>'deviceOffline')::boolean, false) THEN
    RAISE EXCEPTION 'FALHA: revisão fez fallback silencioso para outro desktop: %', v_res;
  END IF;
  -- Volta v_dev_a1 online via RPC heartbeat -> agora revisão atômica sucede e duplicata falha
  PERFORM public.hub_device_heartbeat('dev-a-1');
  v_res := public.hub_request_approval_revision(((v_sub_off->'approval')->>'id')::uuid, v_e2ee_ok, repeat('f', 64), v_e2ee_ok, 'fn-rev-2', 'pwa');
  IF NOT COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA revisão com desktop original online: %', v_res; END IF;
  v_res := public.hub_request_approval_revision(((v_sub_off->'approval')->>'id')::uuid, v_e2ee_ok, repeat('f', 64), v_e2ee_ok, 'fn-rev-3', 'pwa');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: revisão duplicada aceita!'; END IF;

  -- 8) Cross-user B: isolamento completo
  PERFORM set_config('request.jwt.claim.sub', v_ub::text, true);
  SELECT count(*) INTO v_b_count FROM public.project_status_snapshots;
  IF v_b_count <> 0 THEN RAISE EXCEPTION 'FALHA: usuário B viu % linhas de A!', v_b_count; END IF;
  v_res := public.hub_decide_approval(((v_sub_off->'approval')->>'id')::uuid, 'approved', 'pwa');
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: usuário B decidiu aprovação de A!'; END IF;
  v_res := public.hub_finish_command(((v_inst->'command')->>'id')::uuid, (v_claim->>'lease')::uuid, 'failed', NULL, 'hack', 'desktop', v_dev_b);
  IF COALESCE((v_res->>'ok')::boolean, false) THEN RAISE EXCEPTION 'FALHA: usuário B finalizou comando de A!'; END IF;

  RAISE EXCEPTION 'PWA_STAGING_RLS_ALL_PASSED';
END;
$$;
