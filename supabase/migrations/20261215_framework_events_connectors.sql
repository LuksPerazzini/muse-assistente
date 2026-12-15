-- Framework de Conectores e Barramento de Eventos Normalizados (15/12/2026)
-- 100% aditivo; não altera nenhuma tabela da muse-sync nem policies das tabelas existentes.
-- Somente aplicar em banco de teste/produção após revisão e aprovação explícita do Lucas.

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

ALTER TABLE public.hub_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hub_events_select_own ON public.hub_events;
CREATE POLICY hub_events_select_own ON public.hub_events
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS hub_events_insert_own ON public.hub_events;
CREATE POLICY hub_events_insert_own ON public.hub_events
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS hub_events_update_own ON public.hub_events;
CREATE POLICY hub_events_update_own ON public.hub_events
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS hub_events_delete_own ON public.hub_events;
CREATE POLICY hub_events_delete_own ON public.hub_events
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

COMMIT;
