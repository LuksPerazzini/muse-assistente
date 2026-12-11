-- Fase 4: Memória do Sistema (memory_items) e Regras de Automação (automation_rules)
-- 100% aditivo, com RLS restrita ao dono e conteúdo pessoal cifrado em E2EE (content_enc).

BEGIN;

-- 1. Itens de memória editáveis pelo usuário (independente de canal ou IA)
CREATE TABLE IF NOT EXISTS public.memory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  category text NOT NULL DEFAULT 'preference'
    CHECK (category IN ('profile', 'preference', 'project', 'person', 'decision', 'rule')),
  title_enc text NOT NULL DEFAULT '',
  content_enc text NOT NULL DEFAULT '',
  source_channel text NOT NULL DEFAULT 'desktop'
    CHECK (source_channel IN ('desktop', 'whatsapp', 'telegram', 'pwa', 'system')),
  priority smallint NOT NULL DEFAULT 2
    CHECK (priority BETWEEN 1 AND 3),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_memory_items_user_active_cat
  ON public.memory_items (user_id, active, category, updated_at DESC);

DROP TRIGGER IF EXISTS trg_memory_items_updated_at ON public.memory_items;
CREATE TRIGGER trg_memory_items_updated_at
  BEFORE UPDATE ON public.memory_items
  FOR EACH ROW EXECUTE FUNCTION public.muse_set_updated_at();

ALTER TABLE public.memory_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memory_items_select_own ON public.memory_items;
CREATE POLICY memory_items_select_own ON public.memory_items
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS memory_items_insert_own ON public.memory_items;
CREATE POLICY memory_items_insert_own ON public.memory_items
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS memory_items_update_own ON public.memory_items;
CREATE POLICY memory_items_update_own ON public.memory_items
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS memory_items_delete_own ON public.memory_items;
CREATE POLICY memory_items_delete_own ON public.memory_items
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 2. Regras de automação e quiet hours (evita spam e deixa explícito auto vs approval_required)
CREATE TABLE IF NOT EXISTS public.automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  rule_key text NOT NULL,
  name text NOT NULL,
  execution_mode text NOT NULL DEFAULT 'approval_required'
    CHECK (execution_mode IN ('auto', 'approval_required', 'disabled')),
  schedule_hhmm text NOT NULL DEFAULT '08:30',
  quiet_start_hour smallint NOT NULL DEFAULT 21 CHECK (quiet_start_hour BETWEEN 0 AND 23),
  quiet_end_hour smallint NOT NULL DEFAULT 7 CHECK (quiet_end_hour BETWEEN 0 AND 23),
  last_run_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT automation_rules_user_key_unique UNIQUE (user_id, rule_key)
);

CREATE INDEX IF NOT EXISTS idx_automation_rules_user
  ON public.automation_rules (user_id, execution_mode);

DROP TRIGGER IF EXISTS trg_automation_rules_updated_at ON public.automation_rules;
CREATE TRIGGER trg_automation_rules_updated_at
  BEFORE UPDATE ON public.automation_rules
  FOR EACH ROW EXECUTE FUNCTION public.muse_set_updated_at();

ALTER TABLE public.automation_rules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS automation_rules_select_own ON public.automation_rules;
CREATE POLICY automation_rules_select_own ON public.automation_rules
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS automation_rules_insert_own ON public.automation_rules;
CREATE POLICY automation_rules_insert_own ON public.automation_rules
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS automation_rules_update_own ON public.automation_rules;
CREATE POLICY automation_rules_update_own ON public.automation_rules
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS automation_rules_delete_own ON public.automation_rules;
CREATE POLICY automation_rules_delete_own ON public.automation_rules
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

COMMIT;
