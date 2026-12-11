-- Fase 2: Conectores OAuth oficiais no Hub (Microsoft Graph / Outlook 365, Google, GitHub, Meta)
-- Segurança:
--   1. public.oauth_connections expõe apenas metadados não-sensíveis ao usuário dono (RLS).
--   2. public.oauth_tokens guarda access_token_enc e refresh_token_enc cifrados no servidor
--      e NÃO possui política de SELECT/INSERT/UPDATE/DELETE para `authenticated`/`anon`
--      (acesso exclusivo da Edge Function `oauth-broker` via service_role).
--   3. public.oauth_states guarda estados efêmeros (PKCE + anti-CSRF) com expiração curta.

BEGIN;

-- 1. Metadados públicos (por dono) das conexões OAuth
CREATE TABLE IF NOT EXISTS public.oauth_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider text NOT NULL
    CHECK (provider IN ('microsoft', 'google', 'github', 'meta')),
  account_email text NOT NULL DEFAULT '',
  account_label text NOT NULL DEFAULT '',
  scopes text[] NOT NULL DEFAULT '{}'::text[],
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'expired', 'revoked', 'error')),
  expires_at timestamptz,
  last_health_check_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oauth_connections_user_provider_unique UNIQUE (user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_oauth_connections_user
  ON public.oauth_connections (user_id, provider);

DROP TRIGGER IF EXISTS trg_oauth_connections_updated_at ON public.oauth_connections;
CREATE TRIGGER trg_oauth_connections_updated_at
  BEFORE UPDATE ON public.oauth_connections
  FOR EACH ROW EXECUTE FUNCTION public.muse_set_updated_at();

ALTER TABLE public.oauth_connections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS oauth_connections_select_own ON public.oauth_connections;
CREATE POLICY oauth_connections_select_own ON public.oauth_connections
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Escritas em oauth_connections acontecem via Edge Function (service_role),
-- mas permitimos o usuário marcar sua própria conexão como revogada caso necessário.
DROP POLICY IF EXISTS oauth_connections_delete_own ON public.oauth_connections;
CREATE POLICY oauth_connections_delete_own ON public.oauth_connections
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 2. Cofre server-side de tokens OAuth cifrados (NUNCA acessível pelo cliente/renderer)
CREATE TABLE IF NOT EXISTS public.oauth_tokens (
  connection_id uuid PRIMARY KEY REFERENCES public.oauth_connections(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider text NOT NULL
    CHECK (provider IN ('microsoft', 'google', 'github', 'meta')),
  access_token_enc text NOT NULL,
  refresh_token_enc text,
  token_type text NOT NULL DEFAULT 'Bearer',
  expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user_provider
  ON public.oauth_tokens (user_id, provider);

ALTER TABLE public.oauth_tokens ENABLE ROW LEVEL SECURITY;
-- Intencionalmente SEM políticas para authenticated/anon: acesso exclusivo via service_role na Edge Function.

-- 3. Estados efêmeros OAuth2 (PKCE + proteção anti-CSRF, validade de 10 minutos)
CREATE TABLE IF NOT EXISTS public.oauth_states (
  state text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider text NOT NULL
    CHECK (provider IN ('microsoft', 'google', 'github', 'meta')),
  code_verifier_enc text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires
  ON public.oauth_states (expires_at);

ALTER TABLE public.oauth_states ENABLE ROW LEVEL SECURITY;
-- Intencionalmente SEM políticas para authenticated/anon: acesso exclusivo via service_role na Edge Function.

COMMIT;
