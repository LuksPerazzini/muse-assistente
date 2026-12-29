-- Painel "Esteira dos canais" — Fatia 1A (29/12/2026)
-- Escopo:
--   1. Cria public.pipeline_items (PK composta user_id, id), public.pipeline_events
--      (FK composta user_id, item_id -> pipeline_items) e public.channel_reserve (PK user_id, canal).
--   2. CHECKs fechados para os 3 canais ativos e 8 etapas fixas do contrato.
--   3. RLS habilitada nas 3 tabelas: SELECT exclusivo para authenticated dono; zero escrita direta.
--   4. RPCs SECURITY DEFINER (SET search_path = '') com EXECUTE exclusivo para service_role:
--      pipeline_upsert_item, pipeline_transition (transacional + idempotente) e pipeline_upsert_reserve.
--   5. Índice de polling para a Fatia 1C: pipeline_events (user_id, ocorreu_em DESC).
--   6. Idempotente: reaplicar esta migration não falha nem relaxa policies/grants.

BEGIN;

CREATE TABLE IF NOT EXISTS public.pipeline_items (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id text NOT NULL,
  canal text NOT NULL
    CHECK (canal IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo')),
  tema text NOT NULL,
  formato text NOT NULL,
  etapa text NOT NULL
    CHECK (etapa IN ('ideia', 'roteiro', 'audio', 'montagem', 'revisao', 'aprovacao_lucas', 'agendado', 'publicado')),
  agente_responsavel text NOT NULL,
  prioridade text NOT NULL DEFAULT 'media'
    CHECK (prioridade IN ('alta', 'media', 'baixa')),
  arquivos jsonb NOT NULL DEFAULT '[]'::jsonb,
  agendado_para timestamptz NULL,
  publicado_em timestamptz NULL,
  em_curso boolean NOT NULL DEFAULT false,
  fonte text NOT NULL,
  etapa_atualizada_em timestamptz NOT NULL DEFAULT now(),
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  criado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS public.pipeline_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  dedup_key text NOT NULL,
  canal text NOT NULL
    CHECK (canal IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo')),
  de_etapa text NULL
    CHECK (de_etapa IS NULL OR de_etapa IN ('ideia', 'roteiro', 'audio', 'montagem', 'revisao', 'aprovacao_lucas', 'agendado', 'publicado')),
  para_etapa text NOT NULL
    CHECK (para_etapa IN ('ideia', 'roteiro', 'audio', 'montagem', 'revisao', 'aprovacao_lucas', 'agendado', 'publicado')),
  ator text NOT NULL,
  fonte text NOT NULL,
  detalhes jsonb NOT NULL DEFAULT '{}'::jsonb,
  ocorreu_em timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pipeline_events_item_fk
    FOREIGN KEY (user_id, item_id)
    REFERENCES public.pipeline_items(user_id, id)
    ON DELETE CASCADE,
  CONSTRAINT pipeline_events_user_dedup_unique
    UNIQUE (user_id, dedup_key)
);

CREATE TABLE IF NOT EXISTS public.channel_reserve (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  canal text NOT NULL
    CHECK (canal IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo')),
  posts_agendados integer NULL
    CHECK (posts_agendados IS NULL OR posts_agendados >= 0),
  garantido_ate date NULL,
  observacao_agenda text NULL,
  fonte text NOT NULL,
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, canal)
);

-- Índices operacionais e de polling da Fatia 1C
CREATE INDEX IF NOT EXISTS idx_pipeline_items_user_etapa
  ON public.pipeline_items (user_id, etapa, atualizado_em DESC);

CREATE INDEX IF NOT EXISTS idx_pipeline_items_user_agendado
  ON public.pipeline_items (user_id, agendado_para)
  WHERE agendado_para IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pipeline_items_user_canal
  ON public.pipeline_items (user_id, canal, etapa);

CREATE INDEX IF NOT EXISTS idx_pipeline_events_user_ocorreu
  ON public.pipeline_events (user_id, ocorreu_em DESC);

-- Limpeza idempotente de todas as policies anteriores nas 3 tabelas
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('pipeline_items', 'pipeline_events', 'channel_reserve')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END;
$$;

ALTER TABLE public.pipeline_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pipeline_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_reserve ENABLE ROW LEVEL SECURITY;

-- Defesa em profundidade: authenticated só tem SELECT; anon e PUBLIC sem acesso
REVOKE ALL ON TABLE public.pipeline_items FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.pipeline_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.channel_reserve FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.pipeline_items TO authenticated;
GRANT SELECT ON TABLE public.pipeline_events TO authenticated;
GRANT SELECT ON TABLE public.channel_reserve TO authenticated;

CREATE POLICY pipeline_items_select_own ON public.pipeline_items
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY pipeline_events_select_own ON public.pipeline_events
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY channel_reserve_select_own ON public.channel_reserve
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Asserção pós-limpeza: aborta se houver qualquer policy fora do padrão SELECT-own
DO $$
DECLARE
  v_total integer;
  v_bad integer;
BEGIN
  SELECT count(*) INTO v_total
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('pipeline_items', 'pipeline_events', 'channel_reserve');

  SELECT count(*) INTO v_bad
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('pipeline_items', 'pipeline_events', 'channel_reserve')
    AND NOT (
      cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
      AND policyname = tablename || '_select_own'
    );

  IF v_total <> 3 OR v_bad > 0 THEN
    RAISE EXCEPTION 'Migration abortada: policies divergentes nas tabelas de pipeline (total=%, bad=%).', v_total, v_bad;
  END IF;
END;
$$;

-- RPC 1: Upsert de item da esteira (exclusiva service_role)
CREATE OR REPLACE FUNCTION public.pipeline_upsert_item(
  p_user_id uuid,
  p_id text,
  p_canal text,
  p_tema text,
  p_formato text,
  p_etapa text,
  p_agente_responsavel text,
  p_fonte text,
  p_prioridade text DEFAULT 'media',
  p_arquivos jsonb DEFAULT '[]'::jsonb,
  p_agendado_para timestamptz DEFAULT NULL,
  p_publicado_em timestamptz DEFAULT NULL,
  p_em_curso boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_item public.pipeline_items%ROWTYPE;
  v_id text;
BEGIN
  v_id := trim(COALESCE(p_id, ''));
  IF p_user_id IS NULL OR v_id = '' THEN
    RAISE EXCEPTION 'Parâmetros user_id e id são obrigatórios.' USING ERRCODE = '22023';
  END IF;

  IF p_canal NOT IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo') THEN
    RAISE EXCEPTION 'Canal inválido: %', COALESCE(p_canal, '<null>') USING ERRCODE = '22023';
  END IF;

  IF p_etapa NOT IN ('ideia', 'roteiro', 'audio', 'montagem', 'revisao', 'aprovacao_lucas', 'agendado', 'publicado') THEN
    RAISE EXCEPTION 'Etapa inválida: %', COALESCE(p_etapa, '<null>') USING ERRCODE = '22023';
  END IF;

  IF p_prioridade NOT IN ('alta', 'media', 'baixa') THEN
    RAISE EXCEPTION 'Prioridade inválida: %', COALESCE(p_prioridade, '<null>') USING ERRCODE = '22023';
  END IF;

  IF trim(COALESCE(p_tema, '')) = '' OR trim(COALESCE(p_formato, '')) = ''
     OR trim(COALESCE(p_agente_responsavel, '')) = '' OR trim(COALESCE(p_fonte, '')) = '' THEN
    RAISE EXCEPTION 'Campos tema, formato, agente_responsavel e fonte são obrigatórios.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.pipeline_items (
    user_id, id, canal, tema, formato, etapa, agente_responsavel,
    prioridade, arquivos, agendado_para, publicado_em, em_curso, fonte,
    etapa_atualizada_em, atualizado_em
  )
  VALUES (
    p_user_id, v_id, p_canal, trim(p_tema), trim(p_formato), p_etapa, trim(p_agente_responsavel),
    p_prioridade, COALESCE(p_arquivos, '[]'::jsonb), p_agendado_para, p_publicado_em,
    COALESCE(p_em_curso, false), trim(p_fonte), now(), now()
  )
  ON CONFLICT (user_id, id) DO UPDATE SET
    canal = EXCLUDED.canal,
    tema = EXCLUDED.tema,
    formato = EXCLUDED.formato,
    etapa = EXCLUDED.etapa,
    agente_responsavel = EXCLUDED.agente_responsavel,
    prioridade = EXCLUDED.prioridade,
    arquivos = EXCLUDED.arquivos,
    agendado_para = EXCLUDED.agendado_para,
    publicado_em = EXCLUDED.publicado_em,
    em_curso = EXCLUDED.em_curso,
    fonte = EXCLUDED.fonte,
    etapa_atualizada_em = CASE
      WHEN public.pipeline_items.etapa IS DISTINCT FROM EXCLUDED.etapa THEN now()
      ELSE public.pipeline_items.etapa_atualizada_em
    END,
    atualizado_em = now()
  RETURNING * INTO v_item;

  RETURN jsonb_build_object('ok', true, 'item', to_jsonb(v_item));
END;
$$;

-- RPC 2: Transição atômica item + evento, idempotente por (user_id, dedup_key) (exclusiva service_role)
CREATE OR REPLACE FUNCTION public.pipeline_transition(
  p_user_id uuid,
  p_item_id text,
  p_dedup_key text,
  p_para_etapa text,
  p_ator text,
  p_fonte text,
  p_agente_responsavel text DEFAULT NULL,
  p_em_curso boolean DEFAULT NULL,
  p_agendado_para timestamptz DEFAULT NULL,
  p_publicado_em timestamptz DEFAULT NULL,
  p_detalhes jsonb DEFAULT '{}'::jsonb,
  p_ocorreu_em timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_item public.pipeline_items%ROWTYPE;
  v_ev public.pipeline_events%ROWTYPE;
  v_item_id text;
  v_dedup text;
  v_ts timestamptz;
BEGIN
  v_item_id := trim(COALESCE(p_item_id, ''));
  v_dedup := trim(COALESCE(p_dedup_key, ''));
  v_ts := COALESCE(p_ocorreu_em, now());

  IF p_user_id IS NULL OR v_item_id = '' OR length(v_dedup) < 4 THEN
    RAISE EXCEPTION 'Parâmetros user_id, item_id e dedup_key (>= 4 chars) são obrigatórios.' USING ERRCODE = '22023';
  END IF;

  IF p_para_etapa NOT IN ('ideia', 'roteiro', 'audio', 'montagem', 'revisao', 'aprovacao_lucas', 'agendado', 'publicado') THEN
    RAISE EXCEPTION 'Etapa de destino inválida: %', COALESCE(p_para_etapa, '<null>') USING ERRCODE = '22023';
  END IF;

  IF trim(COALESCE(p_ator, '')) = '' OR trim(COALESCE(p_fonte, '')) = '' THEN
    RAISE EXCEPTION 'Parâmetros ator e fonte são obrigatórios.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_item
  FROM public.pipeline_items
  WHERE user_id = p_user_id AND id = v_item_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Item não encontrado para transição: %', v_item_id USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.pipeline_events (
    user_id, item_id, dedup_key, canal, de_etapa, para_etapa,
    ator, fonte, detalhes, ocorreu_em
  )
  VALUES (
    p_user_id, v_item.id, v_dedup, v_item.canal, v_item.etapa, p_para_etapa,
    trim(p_ator), trim(p_fonte), COALESCE(p_detalhes, '{}'::jsonb), v_ts
  )
  ON CONFLICT (user_id, dedup_key) DO NOTHING
  RETURNING * INTO v_ev;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'deduplicated', true,
      'item', to_jsonb(v_item)
    );
  END IF;

  UPDATE public.pipeline_items
  SET
    etapa = p_para_etapa,
    agente_responsavel = COALESCE(NULLIF(trim(COALESCE(p_agente_responsavel, '')), ''), agente_responsavel),
    em_curso = COALESCE(p_em_curso, em_curso),
    agendado_para = COALESCE(p_agendado_para, agendado_para),
    publicado_em = COALESCE(p_publicado_em, publicado_em),
    etapa_atualizada_em = v_ts,
    atualizado_em = now()
  WHERE user_id = p_user_id AND id = v_item.id
  RETURNING * INTO v_item;

  RETURN jsonb_build_object(
    'ok', true,
    'deduplicated', false,
    'eventId', v_ev.id,
    'item', to_jsonb(v_item)
  );
END;
$$;

-- RPC 3: Upsert de reserva por canal (exclusiva service_role)
CREATE OR REPLACE FUNCTION public.pipeline_upsert_reserve(
  p_user_id uuid,
  p_canal text,
  p_posts_agendados integer,
  p_garantido_ate date,
  p_fonte text,
  p_observacao_agenda text DEFAULT NULL,
  p_atualizado_em timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_res public.channel_reserve%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR trim(COALESCE(p_fonte, '')) = '' THEN
    RAISE EXCEPTION 'Parâmetros user_id e fonte são obrigatórios.' USING ERRCODE = '22023';
  END IF;

  IF p_canal NOT IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo') THEN
    RAISE EXCEPTION 'Canal inválido: %', COALESCE(p_canal, '<null>') USING ERRCODE = '22023';
  END IF;

  IF p_posts_agendados IS NOT NULL AND p_posts_agendados < 0 THEN
    RAISE EXCEPTION 'posts_agendados não pode ser negativo.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.channel_reserve (
    user_id, canal, posts_agendados, garantido_ate, observacao_agenda, fonte, atualizado_em
  )
  VALUES (
    p_user_id, p_canal, p_posts_agendados, p_garantido_ate, p_observacao_agenda,
    trim(p_fonte), COALESCE(p_atualizado_em, now())
  )
  ON CONFLICT (user_id, canal) DO UPDATE SET
    posts_agendados = EXCLUDED.posts_agendados,
    garantido_ate = EXCLUDED.garantido_ate,
    observacao_agenda = EXCLUDED.observacao_agenda,
    fonte = EXCLUDED.fonte,
    atualizado_em = EXCLUDED.atualizado_em
  RETURNING * INTO v_res;

  RETURN jsonb_build_object('ok', true, 'reserve', to_jsonb(v_res));
END;
$$;

-- Grants das RPCs: exclusivamente service_role
REVOKE ALL ON FUNCTION public.pipeline_upsert_item(uuid, text, text, text, text, text, text, text, text, jsonb, timestamptz, timestamptz, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pipeline_upsert_item(uuid, text, text, text, text, text, text, text, text, jsonb, timestamptz, timestamptz, boolean)
  TO service_role;

REVOKE ALL ON FUNCTION public.pipeline_transition(uuid, text, text, text, text, text, text, boolean, timestamptz, timestamptz, jsonb, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pipeline_transition(uuid, text, text, text, text, text, text, boolean, timestamptz, timestamptz, jsonb, timestamptz)
  TO service_role;

REVOKE ALL ON FUNCTION public.pipeline_upsert_reserve(uuid, text, integer, date, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pipeline_upsert_reserve(uuid, text, integer, date, text, text, timestamptz)
  TO service_role;

COMMIT;
