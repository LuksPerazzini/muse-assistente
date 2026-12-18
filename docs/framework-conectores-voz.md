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
- **Sanitização antes de persistir e enviar ao renderer:** `payload` e `suggestedCommand.params` sensíveis são mascarados/removidos antes de gravar em `hub-events.json` / `hub-events-audit.json`; o renderer recebe exclusivamente `listClientSafe()` (sem `payload` cru e sem `params`).
- **Deduplicação segura:** eventos sem `dedupKey`/`externalRef` usam identidade por `source|type|title` em janela curta (60s), evitando suprimir acontecimentos distintos.
- **Regra absoluta:** eventos **nunca** executam ações sozinhos; qualquer sugestão de escrita passa pelo `CommandEngine` + aprovação vinculada aos parâmetros reais.

## 3. Regras de Voz, Persona J.A.R.V.I.S. e Privacidade (`lib/voice-orchestrator.js`)
- **Persona configurável:** formal por padrão (estilo J.A.R.V.I.S., chamando Lucas de **"senhor"**), variando formulação contextual sem repetir frases programadas e comentando o entorno apenas quando houver fonte real e autorizada (`verifiedEnvironment.authorized`).
- `urgent`: fala imediatamente, mas **não** fura silêncio absoluto sem regra explícita (`allowUrgentDuringAbsoluteSilence`).
- `important`: adia automaticamente em reunião, foco/Pomodoro, tela bloqueada ou horário silencioso (21h–07h) e drena automaticamente via `drainDeferred()` ao sair do estado ocupado.
- `info`: nunca interrompe; segue para painel/briefing.
- **Privacidade:** áudio bruto **nunca** é persistido; dados sensíveis (senhas, OTP, tokens, valores financeiros detalhados) são mascarados por padrão e nunca falados com tela bloqueada ou em reunião.
- **Confirmação por voz:** ações sensíveis leem o resumo canônico derivado dos parâmetros reais e exigem confirmação explícita (`"confirmar envio"`, `"confirmar ação"`, `"aprovar comando"`) com confiança mínima (`>= 0.8`) e expiração curta (`90s`, uso único). `"Sim"` ambíguo, baixa confiança, silêncio, expiração ou ruído são recusados.

## 4. O que está ligado ao fluxo real vs o que segue em scaffold
- **Ligado ao fluxo real (`main.js`, `drawer-preload.js`, `drawer.html`):**
  - Lembretes (`startReminderLoop`) e pausa de hidratação (`startActivityBrain`) emitem eventos no `HubEventBus` e passam por `voiceOrchestrator.processEvent(..., getVoiceContext())` + drenagem automática via `drainDeferred()`.
  - Adapters reais de leitura de agenda (`google` via `gcal.list_events`, `microsoft` via `outlook.list_events`) registrados no `ConnectorRuntime` com polling periódico (5 min) respeitando `drawer:connectors-pause` e `drawer:connectors-revoke`.
  - IPC `drawer:voice-command` ligado a `voiceOrchestrator.handleVoiceUtterance` e `drawer:connectors-framework-state` enviando apenas `listClientSafe()` e `accountMasked`.
- **Ainda em scaffold / pendente de próximas etapas:**
  - Botão de ditado no `drawer.html` continua enviando áudio ao chat Gemini em vez de transcrição estruturada diretamente para `drawer:voice-command`.
  - Conectores planejados (`github`, `meta`, etc.) têm manifest e allowlist no servidor, mas ainda sem adapters reais nem contas conectadas.
  - Migration `supabase/migrations/20261215_framework_events_connectors.sql` (que revoga escrita direta em `hub_events` e exige RPCs `service_role`) ainda **não** foi aplicada em produção.

## 5. Checklist de Segurança e Limites Declarados
- Tokens OAuth ficam cifrados exclusivamente no servidor (`oauth_tokens`); o cliente recebe apenas conta mascarada (`accountMasked`), estado, escopos e saúde sanitizada.
- Provedor OAuth sem allowlist em `PROVIDER_ALLOWED_SCOPES` é recusado; ferramenta de escrita sem `approvalLevel: 'required'`, `riskLevel` e `externalEffect` é recusada no manifest e no `ConnectorRuntime.executeWriteTool`.
- Nenhuma tabela da integração WhatsApp `muse-sync` foi alterada.
- **Limites abertos antes de produção:**
  1. **RLS real não validada em banco de teste:** não há projeto Supabase/Postgres de teste ativo; os testes unitários e de contrato SQL não substituem validação real em Postgres.
  2. **Limite de JWT roubado:** conforme documentado em `docs/security-criticos-2026-12-14.md`, um JWT roubado do usuário ainda consegue encadear submissão + autoaprovação até que assinatura por chave do dispositivo (Ed25519/DPAPI) ou confirmação out-of-band seja adicionada.
  3. **Persistência de `hub_events` (local vs nuvem):** no cliente Electron, o `HubEventBus` persiste eventos normalizados e sanitizados **localmente** em `hub-events.json` (sem corpo de e-mail nem segredos). A tabela `public.hub_events` no Supabase é reservada exclusivamente para emissão server-side via `service_role` (`hub_emit_event` / `hub_mark_event_delivery`) — o cliente autenticado tem apenas `SELECT` próprio, sem escrita direta, por design de segurança.
