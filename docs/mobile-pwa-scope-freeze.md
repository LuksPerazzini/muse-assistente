# Tarefa 0 — Congelamento de Escopo e Modelo de Confiança (Muse Central Mobile/PWA)

> **Status:** Congelado na branch `feat/mobile-pwa-central` (sem merge na `main`, sem deploy, sem migration em produção, sem alteração de secrets e sem tocar Microsoft/Azure).

---

## 1. Escopo do MVP (Congelado)
O MVP do Muse Central Mobile/PWA entrega **exclusivamente**:
1. **Ver aprovações pendentes** com leitura decifrada no aparelho (E2EE em memória) e verificação de parâmetros.
2. **Decidir aprovações:** aprovar, recusar ou pedir correção (fluxo atômico no servidor via `hub_decide_approval` / `hub_request_approval_revision`).
3. **Enviar instrução remota ao desktop** (`pwa.instruction` cifrada em `e2ee:v2`, com seleção explícita quando houver mais de um desktop online).

---

## 2. Explicitamente Fora do MVP
Não entram nesta entrega e não devem ser prometidos como ativos na UI ou documentação:
- **Web Push remoto real** (VAPID / RFC 8291 / entrega em segundo plano) — `pwa-push-sender` permanece desativado (`HTTP 501`, `notImplemented: true`, zero falso sucesso).
- **Publicação automática de status do projeto** e **linha do tempo automática** (abas de status/eventos permanecem rotuladas como leitura manual / fora do MVP).
- **Wake word** / escuta contínua por voz.
- **Novas integrações ou conectores** além do que já existe em produção.
- **Microsoft / Azure corporativo**.

---

## 3. Modelo de Confiança Decidido para Esta Fase (Ratificado por Lucas em 21/12/2026)
- **Fronteira ratificada no MVP:** o **JWT do usuário autenticado** (Supabase Auth + RLS por `auth.uid()`) é a fronteira de confiança **ratificada por Lucas** para o MVP. Pareamento criptográfico / assinatura por chave de dispositivo protegida no PC fica explicitamente **pós-MVP**.
- **Sem alegação de prova forte por seed/desktop contra JWT roubado:**
  - `public.devices.e2ee_check_enc` (write-once) é **estritamente um auxílio de UX** para validar se a frase E2EE digitada no celular corresponde à chave usada pelo desktop — **nunca** deve ser apresentado como prova forte de autenticidade de desktop ou E2EE contra JWT roubado.
  - Revogar escrita direta em `public.devices` e manter `platform`/`e2ee_check_enc` imutáveis protege contra adulteração trivial de registros existentes, mas **não** substitui atestação criptográfica de hardware/dispositivo.
- **Risco residual aceito e documentado:**
  - Um **JWT roubado** do usuário autenticado consegue submeter comandos, aprovar solicitações no hub e registrar um novo `device_key` sob o mesmo usuário.
  - **Revogação de dispositivo vs. sessão na fronteira JWT:**
    - `hub_mark_device_offline` apenas altera o `status` do dispositivo para `offline` em `public.devices` (impedindo novos envios/claims direcionados àquele `device_id`), **sem revogar nenhum JWT** já emitido.
    - `Sair deste aparelho` (`auth/v1/logout?scope=local`) encerra a sessão/refresh token local, limpa `sessionStorage` e remove a chave E2EE da memória, mas **não invalida imediatamente um JWT stateless já emitido e eventualmente roubado** antes do término do seu `exp` (risco residual explícito e aceito no MVP).
  - **Mitigações no MVP:** ausência total de `service_role`, tokens OAuth ou tokens GitHub no PWA; chave E2EE mantida apenas em memória (nunca em disco); expiração curta de comandos/aprovações; `platform` e `device_type` imutáveis + `e2ee_check_enc` write-once somente para desktop.

---

## 4. Hosts HTTPS (`pwa/env-config.js`) — Pendentes de Posse
Pin estrito por igualdade exata de hostname (**sem** substring `includes(...)`, **sem** placeholders e **sem** fallback para produção):

| Ambiente | Hostnames Permitidos Agora | Projeto Supabase Permitido (Pin Único) |
|---|---|---|
| **Dev local (somente staging descartável)** | `127.0.0.1`, `localhost` | `gzihhrnebuzvsbicqnyf` (`muse-staging-test`) |
| **Staging HTTPS (Cloudflare Pages + Access privado)** | `muse-assistente.pages.dev` (posse comprovada por Lucas; previews `*.muse-assistente.pages.dev` seguem fail-closed) | `gzihhrnebuzvsbicqnyf` (`muse-staging-test`) |
| **Produção HTTPS** | **Pendente** (aguardando Lucas criar e comprovar posse do domínio/projeto) | `uvhcjjyphvcnprxxvwih` (somente após cadastro do host exato) |
| **Qualquer outro host ou `env-config.js` ausente** | Bloqueado (`allowedProjectRefs: []`) | **Nenhum (fail-closed, login desabilitado)** |

---

## 5. Critérios de Aceite das Próximas Tarefas

1. **Estados do comando:** ciclo completo (`pending`, `awaiting_approval`, `approved`, `running`, `completed`, `failed`, `rejected`, `expired`, `unknown`); reconciliação de `running` com lease expirado (reclaim seguro só para tools idempotentes; `unknown` para sensíveis e `email.confirm_sent`); falha de `renewCommandLease` levando a `unknown`; retry idempotente de `hub_finish_command` exigindo o mesmo `last_finished_lease`.
2. **Aprovação informada:** em modo cloud, `summary_enc` plaintext bloqueado; `paramsHashOk` fail-closed (erro de busca, `params_enc` ausente ou divergência SHA-256 bloqueiam Aprovar); exibição integral dos parâmetros decifrados verificados sem scrub/truncamento silencioso; confirmação reforçada para alto risco e anti-duplo-clique.
3. **Device / E2EE:** escrita direta bloqueada em `public.devices`; `platform` imutável e `e2ee_check_enc` write-once; bloqueio sem amostras E2EE; seletor explícito quando houver múltiplos desktops online (com aviso se o selecionado ficar offline).
4. **Compatibilidade migration × desktop:** matriz bidirecional coberta em código/testes (desktop novo × banco pré-`20261221`, desktop novo × `20261221`, rollback real com `COMMIT` + smoke desktop legado + reaplicação limpa).
5. **PWA mobile real:** teste ponta a ponta em navegador mobile sobre HTTPS no host oficial de staging (após Lucas criar/provar posse e pinar o host exato em `pwa/env-config.js`) cobrindo login, E2EE, seletor multi-desktop, aprovação, revisão atômica, tratamento offline e atualização segura do Service Worker (`SKIP_WAITING`).
6. **Limpeza de promessas:** zero falso sucesso em Push (`HTTP 501`) e zero promessa de push remoto, status automático ou linha do tempo automática no manifest, na UI e na documentação.
7. **Gates de PR e produção:** `npm run lint`, `npm run check:html`, `deno check` e suíte completa verdes no CI do HEAD final; evidência versionada de staging com hashes SHA-256 conferidos (`docs/staging-validation-evidence.md`); PR revisado sem merge automático; rollout em produção apenas em gates separados com aprovação explícita do Lucas.
