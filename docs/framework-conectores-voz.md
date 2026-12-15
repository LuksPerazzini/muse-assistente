# Framework de Conectores, Eventos Normalizados e Voz

## 1. Como adicionar um novo conector (sem mexer no núcleo)
1. Crie um arquivo em `lib/connectors/<nome>.js` exportando:
   - `MANIFEST` seguindo o contrato de `lib/connector-registry.js` (`id`, `name`, `provider`, `version`, `dataCompatVersion`, `authType`, `minScopes`, `readTools`, `writeTools`, `sync`, `emittedEvents`, `revocation`).
   - `createAdapter()` com `sync({ cursor, token })` e `onRevoke(token)`.
2. Para conectores OAuth, adicione apenas os escopos mínimos na allowlist do servidor (`PROVIDER_ALLOWED_SCOPES` em `lib/broker-approval.js` e `supabase/functions/oauth-broker/index.ts`).
3. Para ferramentas de escrita externa/destrutiva, declare `approvalLevel: 'required'`, `externalEffect` legível e registre a ferramenta em `TOOL_REGISTRY` (`lib/command-engine.js`) e `hub_submit_command` (SQL).
4. Registre via `registerConnector(MANIFEST)` + `connectorRuntime.register(MANIFEST, adapter)` e adicione testes com mocks usando dados falsos.

## 2. Contrato de Eventos Normalizados (`lib/event-bus.js`)
- Campos: `id`, `dedupKey`, `type`, `source`, `category`, `accountId`, `occurredAt`, `receivedAt`, `priority` (`urgent` | `important` | `info`), `sensitivity` (`public` | `personal` | `sensitive`), `title`, `safeSummary`, `payload`, `externalRef`, `delivery` (`panel`, `voice`, `hub`, `briefing`), `expiresAt`, `retentionDays`, `suggestedCommand`.
- **Regra absoluta:** eventos **nunca** executam ações sozinhos; qualquer sugestão de escrita passa pelo `CommandEngine` + aprovação vinculada aos parâmetros reais.

## 3. Regras de Voz e Privacidade (`lib/voice-orchestrator.js`)
- `urgent`: fala imediatamente (salvo mudo/silêncio absoluto).
- `important`: adia automaticamente em reunião, foco/Pomodoro, tela bloqueada ou horário silencioso (21h–07h).
- `info`: nunca interrompe; segue para painel/briefing.
- **Privacidade:** áudio bruto **nunca** é persistido; dados sensíveis (senhas, OTP, tokens, valores financeiros detalhados) são mascarados por padrão e nunca falados com tela bloqueada ou em reunião.
- **Confirmação por voz:** ações sensíveis leem o resumo canônico derivado dos parâmetros reais e exigem confirmação explícita (`"confirmar envio"`, `"confirmar ação"`, `"aprovar comando"`). `"Sim"` ambíguo, silêncio ou ruído são recusados.

## 4. Checklist de Segurança e Limites Declarados
- Tokens OAuth ficam cifrados exclusivamente no servidor (`oauth_tokens`); o cliente recebe apenas conta mascarada, estado, escopos e saúde sanitizada.
- Nenhuma tabela da integração WhatsApp `muse-sync` foi alterada.
- **Limites abertos antes de produção:**
  1. **RLS real não validada em banco de teste:** não há projeto Supabase/Postgres de teste ativo; os testes unitários provam contratos em memória, não RLS real no Postgres.
  2. **Limite de JWT roubado:** conforme documentado em `docs/security-criticos-2026-12-14.md`, um JWT roubado do usuário ainda consegue encadear submissão + autoaprovação até que assinatura por chave do dispositivo (Ed25519/DPAPI) ou confirmação out-of-band seja adicionada.
