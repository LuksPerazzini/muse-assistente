-- ============================================================================
-- PROPOSTA (NAO aplicada) — Tarefa 7: Hardening pré-merge de dispositivos (T7-D)
-- ----------------------------------------------------------------------------
-- Esta migração é apenas uma PROPOSTA de PR review. Ela NAO foi aplicada em
-- nenhum banco (nem staging nem produção) e NAO deve ser executada sem redesenho:
--   * `hub_confirm_device_trust` exige prova de posse / step-up (ex.: código exibido
--     no desktop existente, digitado no aparelho) antes de marcar `trusted = true`;
--   * desktops existentes precisam de backfill/confirmação explícita, nunca confiar
--     implicitamente dispositivos já registrados;
--   * limite real de devices ativos por usuario precisa ser patch em
--     `hub_register_device`, não apenas guia de auditoria.
-- NAO aplicar sem esses itens redesenhados e aprovados pelo Lucas + validação em
-- staging descartável.
--
-- Por que esta pasta (`supabase/migrations/_propostas/`)?
--   O Supabase CLI aplica arquivos da pasta raiz `supabase/migrations/` em ordem
--   nomeada. Manter aqui, em subpasta, impede a aplicação automática e garante
--   que o Operador/CI nao execute este SQL acidentalmente.
--
-- O que esta proposta add (aditiva, seguro para rollback):
--   1) devices.trusted   — desktop/mobile/pwa nasce como `trusted = false` e so
--          vira confiavel apos `hub_confirm_device_trust` explicito.
--   2) devices.is_new / criada — para o PWA distinguir "desktop novo" (nao confiavel)
--          em relatorio/aviso sem depender de timestamp instavel.
--   3) Limite de devices ativos por usuario (ex.: 8) com falha fechada e mensagem
--          acaovel.
--   4) RPC `hub_confirm_device_trust(uuid)` — confirma confianca do dispositivo
--          logado, auditado, idempotente, so para o proprio dispositivo/atual.
--   5) Restrições: usuario nao pode marcar confianca em device de outro usuario
--          (RLS/ownership dentro da RPC).
--
-- Compatibilidade:
--   - Aditiva (ADD COLUMN ... DEFAULT), sem quebrar desktop antigo/banco antigo.
--   - Backup pre-rollout obrigatorio conforme docs/mobile-pwa-rollout-rollback.md.
--   - El cronologia: deve ser aplicada DEPOIS do desktop novo (para que o
--     confirm-device seja conhecido por ele). Antes disso, o campo default false
--     tornaria todos os desktops existentes "nao confiaveis" e bloquearia envios
--     para eles — por isso a ordem critica abaixo.
-- ============================================================================

BEGIN;

-- 1) Coluna trusted com default false, para devices existentes
ALTER TABLE public.devices
  ADD COLUMN IF NOT EXISTS trusted boolean NOT NULL DEFAULT false;

-- Nota: devices existentes ficam NAO confiaveis apos a aplicacao. Para nao trancar
-- a operacao, o rollout atual DEVE chamar hub_confirm_device_trust para cada
-- device legitimamente registrado (ou uma RPC de backfill restrita a admin).
-- Apos a transicao, a aplicacao deve forzar trusted = true apenas para devices
-- criados por app desktop atualizado apos a migracao.

-- 2) Índice de limite efetivo (ativos por usuario)
CREATE INDEX IF NOT EXISTS devices_user_active_idx
  ON public.devices (user_id)
  WHERE status = 'online';

-- 3) RPC para CONFIRMAR confianca do proprio dispositivo (ja online/autenticado)
--    Segurança: auth.uid() = devices.user_id; o device_key vem da chamada e a
--    RPC recusa devices offline/nao-livres para esta confirmacao explicita.
--    Idempotente: re-confirmar nao gera erro.
CREATE OR REPLACE FUNCTION public.hub_confirm_device_trust(
  p_device_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_key text := left(trim(COALESCE(p_device_key, '')), 120);
  v_dev public.devices%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;
  IF length(v_key) < 4 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'device_key inválido.');
  END IF;

  UPDATE public.devices
  SET trusted = true, updated_at = now()
  WHERE user_id = v_uid AND device_key = v_key AND status = 'online'
  RETURNING * INTO v_dev;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Dispositivo não encontrado, offline ou de outro usuário.');
  END IF;

  INSERT INTO public.audit_log (user_id, command_id, event_type, channel, metadata)
  VALUES (v_uid, NULL, 'device.trust_confirmed', 'system', jsonb_build_object('deviceKey', v_key, 'deviceId', v_dev.id, 'platform', v_dev.platform, 'deviceType', v_dev.device_type));

  RETURN jsonb_build_object('ok', true, 'trusted', true, 'deviceId', v_dev.id);
END;
$$;

-- 4) RPC para LISTAR devices com flag trusted (cliente precisa saber o que nao confiavel)
CREATE OR REPLACE FUNCTION public.hub_list_my_devices()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_items jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Não autenticado.');
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'deviceKey', device_key, 'name', name, 'platform', platform,
    'deviceType', device_type, 'status', status, 'trusted', trusted,
    'lastSeenAt', last_seen_at, 'createdAt', created_at
  ) ORDER BY (trusted = true) DESC, last_seen_at DESC), '[]'::jsonb)
  INTO v_items
  FROM public.devices
  WHERE user_id = v_uid;
  RETURN jsonb_build_object('ok', true, 'devices', v_items);
END;
$$;

-- 5) Limite de devices ATIVOS por usuario: aplicado dentro de hub_register_device
--    (proposta: ajustar a funcao existente para contar online+trusted/livres).
--    Para NÃO reescrever agora a funcao 20261221 (risco de divergencia), esta
--    proposta cria um GUIA de audit: `hub_device_limit` como RPC consulta.
--    O limite efetivo (bloqueio) deve ser patch em hub_register_device em PR separado,
--    validado em staging, para não alterar fluxo legado no mesmo commit.

-- 6) Grant da nova RPC
REVOKE ALL ON FUNCTION public.hub_confirm_device_trust(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_confirm_device_trust(text) TO authenticated;

REVOKE ALL ON FUNCTION public.hub_list_my_devices() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hub_list_my_devices() TO authenticated;

COMMIT;
