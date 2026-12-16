-- Hardening de Grants e Policies OAuth (16/12/2026)
-- Defesa em profundidade além da RLS em oauth_connections, oauth_tokens e oauth_states:
--   1. Revoga TODOS os privilégios padrão (INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, SELECT)
--      de PUBLIC, anon e authenticated nas 3 tabelas OAuth.
--   2. Concede APENAS SELECT em public.oauth_connections para authenticated (mínimo necessário para listConnections).
--   3. Remove oauth_connections_delete_own: revogação/exclusão deve passar exclusivamente pelo oauth-broker
--      com aprovação no servidor (service_role), impedindo cliente comum de apagar metadados sem revogar token.
--   4. oauth_tokens e oauth_states ficam 100% inacessíveis para anon e authenticated (somente service_role).
--   5. Não toca em nenhuma tabela da muse-sync.

BEGIN;

-- Remove todas as policies existentes nas 3 tabelas OAuth (inclusive oauth_connections_delete_own)
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('oauth_connections', 'oauth_tokens', 'oauth_states')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END;
$$;

ALTER TABLE public.oauth_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_states ENABLE ROW LEVEL SECURITY;

-- Defesa em profundidade: revoga TODOS os grants amplos padrão de PUBLIC, anon e authenticated
REVOKE ALL ON TABLE public.oauth_connections, public.oauth_tokens, public.oauth_states FROM PUBLIC, anon, authenticated;

-- Acesso mínimo comprovadamente necessário: cliente lê apenas metadados da própria conexão
GRANT SELECT ON TABLE public.oauth_connections TO authenticated;

CREATE POLICY oauth_connections_select_own ON public.oauth_connections
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Asserção pós-limpeza: aborta se houver qualquer policy divergente nas 3 tabelas OAuth
DO $$
DECLARE
  v_total integer;
  v_bad integer;
BEGIN
  SELECT count(*) INTO v_total
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('oauth_connections', 'oauth_tokens', 'oauth_states');

  SELECT count(*) INTO v_bad
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('oauth_connections', 'oauth_tokens', 'oauth_states')
    AND NOT (
      tablename = 'oauth_connections'
      AND policyname = 'oauth_connections_select_own'
      AND cmd = 'SELECT'
      AND roles = ARRAY['authenticated']::name[]
    );

  IF v_total <> 1 OR v_bad > 0 THEN
    RAISE EXCEPTION 'Migration abortada: policies divergentes nas tabelas OAuth (total=%, bad=%).', v_total, v_bad;
  END IF;
END;
$$;

COMMIT;
