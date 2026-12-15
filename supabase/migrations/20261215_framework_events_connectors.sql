-- Framework de Conectores e Barramento de Eventos Normalizados (15/12/2026)
-- Segurança:
--   1. Cliente authenticated tem APENAS SELECT do próprio dono em public.hub_events.
--   2. Nenhuma escrita direta (INSERT/UPDATE/DELETE) para authenticated/anon/PUBLIC.
--   3. Emissão e atualização de entrega ocorrem via RPCs SECURITY DEFINER exclusivas de service_role.
--   4. Não toca em nenhuma tabela da muse-sync.

BEGIN;

CREATE TABLE IF NOT EXISTS public.hub_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  dedup_key text NOT NULL,
  type text NOT NULL,
  source text NOT NULL,
  category text NOT NULL DEFAULT 'general',
  account_id text,
  priority text NOT NULL DEFAULT 'info'
    CHECK (priority IN ('urgent', 'important', 'info')),
  sensitivity text NOT NULL DEFAULT 'personal'
    CHECK (sensitivity IN ('public', 'personal', 'sensitive')),
  title_enc text NOT NULL DEFAULT '',
  safe_summary_enc text NOT NULL DEFAULT '',
  external_ref text,
  delivery jsonb NOT NULL DEFAULT '{"panel":"delivered","voice":"pending","hub":"delivered","briefing":"pending"}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  CONSTRAINT hub_events_user_dedup_unique UNIQUE (user_id, dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_hub_events_user_received
  ON public.hub_events (user_id, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_hub_events_expires
  ON public.hub_events (expires_at);

-- Remove TODAS as policies existentes em hub_events (qualquer nome/cmd/role)
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'hub_events'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.hub_events', pol.policyname);
  END LOOP;
END;
$$;

ALTER TABLE public.hub_events ENABLE ROW LEVEL SECURITY;

-- Defesa em profundidade: cliente autenticado só tem SELECT; escrita bloqueada
REVOKE ALL ON TABLE public.hub_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.hub_events TO authenticated;

CREATE POLICY hub_events_select_own ON public.hub_events
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Asserção pós-limpeza: aborta se houver qualquer policy diferente de hub_events_select_own
DO $$
DECLARE
  v_total integer;
  v_bad integer;
BEGIN
  SELECT count(*) INTO v_total FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hub_events';
  SELECT count(*) INTO v_bad FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'hub_events'
    AND NOT (policyname = 'hub_events_select_own' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[]);
  IF v_total <> 1 OR v_bad > 0 THEN
    RAISE EXCEPTION 'Migration abortada: policies divergentes em public.hub_events (total=%, bad=%).', v_total, v_bad;
  END IF;
END;
$$;

-- RPC exclusiva service_role para emitir evento idempotente
CREATE OR REPLACE FUNCTION public.hub_emit_event(
  p_user_id uuid,
  p_dedup_key text,
  p_type text,
  p_source text,
  p_category text DEFAULT 'general',
  p_priority text DEFAULT 'info',
  p_sensitivity text DEFAULT 'personal',
  p_title_enc text DEFAULT '',
  p_safe_summary_enc text DEFAULT '',
  p_external_ref text DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ev public.hub_events%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_dedup_key IS NULL OR length(trim(p_dedup_key)) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros de evento inválidos.');
  END IF;

  INSERT INTO public.hub_events (
    user_id, dedup_key, type, source, category, priority, sensitivity,
    title_enc, safe_summary_enc, external_ref, expires_at
  )
  VALUES (
    p_user_id, trim(p_dedup_key), left(p_type, 80), left(p_source, 60), left(COALESCE(p_category, 'general'), 40),
    CASE WHEN p_priority IN ('urgent', 'important', 'info') THEN p_priority ELSE 'info' END,
    CASE WHEN p_sensitivity IN ('public', 'personal', 'sensitive') THEN p_sensitivity ELSE 'personal' END,
    COALESCE(p_title_enc, ''), COALESCE(p_safe_summary_enc, ''), p_external_ref,
    COALESCE(p_expires_at, now() + interval '7 days')
  )
  ON CONFLICT (user_id, dedup_key) DO NOTHING
  RETURNING * INTO v_ev;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', true, 'deduplicated', true);
  END IF;

  INSERT INTO public.audit_log (user_id, event_type, channel, metadata)
  VALUES (p_user_id, 'event.emitted', 'system', jsonb_build_object('eventId', v_ev.id, 'source', v_ev.source, 'priority', v_ev.priority));

  RETURN jsonb_build_object('ok', true, 'deduplicated', false, 'eventId', v_ev.id);
END;
$$;

-- RPC exclusiva service_role para registrar entrega por canal (não forjável pelo cliente)
CREATE OR REPLACE FUNCTION public.hub_mark_event_delivery(
  p_user_id uuid,
  p_event_id uuid,
  p_channel text,
  p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ev public.hub_events%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_event_id IS NULL OR p_channel NOT IN ('panel', 'voice', 'hub', 'briefing')
     OR p_status NOT IN ('pending', 'delivered', 'spoken', 'deferred', 'discarded', 'muted', 'read', 'included') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Parâmetros inválidos.');
  END IF;

  UPDATE public.hub_events
  SET delivery = jsonb_set(delivery, ARRAY[p_channel], to_jsonb(p_status), true)
  WHERE id = p_event_id AND user_id = p_user_id
  RETURNING * INTO v_ev;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Evento não encontrado.');
  END IF;

  RETURN jsonb_build_object('ok', true, 'eventId', v_ev.id, 'delivery', v_ev.delivery);
END;
$$;

REVOKE ALL ON FUNCTION public.hub_emit_event(uuid, text, text, text, text, text, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_emit_event(uuid, text, text, text, text, text, text, text, text, text, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION public.hub_mark_event_delivery(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_mark_event_delivery(uuid, uuid, text, text) TO service_role;

COMMIT;
