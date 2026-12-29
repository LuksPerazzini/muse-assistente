-- Painel "Esteira dos canais" — Fatia 1E (29/12/2026)
-- Amplia os canais aceitos nas tabelas e RPCs da esteira para incluir os dois
-- canais individuais de YouTube (youtube_horizonte_secreto e youtube_codigo_mental),
-- preservando youtube_horizonte_codigo (compatibilidade) e mantendo Chronik fora.
-- Idempotente: reaplicar não quebra dados nem altera RLS/grants.

BEGIN;

-- 1. Atualiza CHECKs de canal nas 3 tabelas (remove constraint anterior de canal de forma idempotente)
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT conrelid::regclass AS tbl, conname
    FROM pg_constraint
    WHERE conrelid IN (
      'public.pipeline_items'::regclass,
      'public.pipeline_events'::regclass,
      'public.channel_reserve'::regclass
    )
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%canal%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', rec.tbl, rec.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.pipeline_items
  ADD CONSTRAINT pipeline_items_canal_check
  CHECK (canal IN (
    'tiktok_dentroem3d',
    'instagram_futureaihub1',
    'youtube_horizonte_codigo',
    'youtube_horizonte_secreto',
    'youtube_codigo_mental'
  ));

ALTER TABLE public.pipeline_events
  ADD CONSTRAINT pipeline_events_canal_check
  CHECK (canal IN (
    'tiktok_dentroem3d',
    'instagram_futureaihub1',
    'youtube_horizonte_codigo',
    'youtube_horizonte_secreto',
    'youtube_codigo_mental'
  ));

ALTER TABLE public.channel_reserve
  ADD CONSTRAINT channel_reserve_canal_check
  CHECK (canal IN (
    'tiktok_dentroem3d',
    'instagram_futureaihub1',
    'youtube_horizonte_codigo',
    'youtube_horizonte_secreto',
    'youtube_codigo_mental'
  ));

-- 2. Atualiza allowlist de canal nas RPCs SECURITY DEFINER (mantendo SET search_path = '' e grants service_role)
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

  IF p_canal NOT IN (
    'tiktok_dentroem3d',
    'instagram_futureaihub1',
    'youtube_horizonte_codigo',
    'youtube_horizonte_secreto',
    'youtube_codigo_mental'
  ) THEN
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

  IF p_canal NOT IN (
    'tiktok_dentroem3d',
    'instagram_futureaihub1',
    'youtube_horizonte_codigo',
    'youtube_horizonte_secreto',
    'youtube_codigo_mental'
  ) THEN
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

REVOKE ALL ON FUNCTION public.pipeline_upsert_item(uuid, text, text, text, text, text, text, text, text, jsonb, timestamptz, timestamptz, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pipeline_upsert_item(uuid, text, text, text, text, text, text, text, text, jsonb, timestamptz, timestamptz, boolean)
  TO service_role;

REVOKE ALL ON FUNCTION public.pipeline_upsert_reserve(uuid, text, integer, date, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pipeline_upsert_reserve(uuid, text, integer, date, text, text, timestamptz)
  TO service_role;

COMMIT;
