-- ============================================================================
-- PROPOSTA (NAO aplicada) — Tarefa 7: Push restrito por usuario (T7-P)
-- ----------------------------------------------------------------------------
-- Esta migração é apenas uma PROPOSTA de PR review. NAO foi aplicada em nenhum
-- banco e NAO deve ser executada sem redesenho:
--   * precisa de limite REAL de subscriptions ativas por usuario com falha fechada,
--     NAO apenas guia de auditoria;
--   * precisa de allowlist REAL de endpoints de push permitidos (ex.: domínios VAPID
--     confiáveis) ou ficar rotulada como no-op, NAO aceitar qualquer `https://...`.
-- NAO aplicar sem esses itens redesenhados e aprovados pelo Lucas + validação em
-- staging descartável.
--
-- Motivo: `hub_register_push_subscription` (20261221) aceita qualquer endpoint
-- `https://...` para o usuário autenticado e não há limite de subscriptions por
-- usuário. Um atacante com JWT roubado poderia cadastrar endpoint próprio e
-- receber (sem conteúdo sensível — push fica sem corpo sensível no SW, mas ainda
-- assim é superfície de abuso e notificação indesejada).
--
-- Proposta (aditiva):
--   1) Coluna `push_subscriptions.revoked_at` já existe; adicionar
--      `created_by_ip` opcional e limite de N subscriptions ativas por usuário
--      (ex.: 5), com falha fechada quando excedido.
--   2) Validação de endpoint: permitir apenas domínios de push conhecidos
--      (https://*.push.services.mozilla.com, https://fcm.googleapis.com, etc.)
--      ou, no mínimo, limitar quantidade por usuário.
--   3) RPC `hub_revoke_push_subscription` já existe; garantir que revoga apenas
--      subscription do próprio usuário (auth.uid() = user_id).
--
-- Compatibilidade: aditiva, não quebra registro existente. O limite só afeta
-- cadastros novos acima do teto.
-- ============================================================================

BEGIN;

-- Exemplo de limite: tabela auxiliar de contagem não é necessária; o limite pode
-- ser aplicado dentro de `hub_register_push_subscription` contando linhas ativas
-- (revoked_at IS NULL) por user_id antes de inserir. Ajuste da função fica para
-- PR separado validado em staging, para não alterar fluxo de push neste commit.

-- Nota: `push_subscriptions` tem ZERO grants e ZERO policies para PUBLIC/anon/
-- authenticated (20261221). Somente `hub_register_push_subscription` e
-- `hub_revoke_push_subscription` (SECURITY DEFINER, authenticated) gravam.

COMMIT;
