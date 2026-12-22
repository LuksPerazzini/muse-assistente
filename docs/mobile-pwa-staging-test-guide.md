# Tarefa 5.1 — Roteiro de Teste Real (Desktop Staging Isolado + PWA Mobile HTTPS)

> **Sem segredos:** nenhum token, senha, frase E2EE ou dado pessoal consta neste documento.
> **Produção (`uvhcjjyphvcnprxxvwih` / `muse-sync`) 100% intocada.**
> **REGRA OBRIGATÓRIA DE ISOLAMENTO:** **NUNCA** conecte contas reais (Gmail pessoal, Outlook/Azure corporativo, WhatsApp de produção) nem reutilize senhas ou frase E2EE de produção dentro do perfil staging (`--staging` ou `npm run staging:desktop`).
> **NOTA DE CSP POR AMBIENTE:** o arquivo `pwa/_headers` atual é **staging-only** (`connect-src 'self' https://gzihhrnebuzvsbicqnyf.supabase.co;`) e **NÃO** pode ser promovido para produção como está; a entrada do PWA em produção exigirá estratégia separada de `_headers` por ambiente.

---

## 1. Subir o Desktop de Staging Isolado no PC (30 segundos)

Você tem duas opções 100% isoladas da sua instalação de produção (não misturam `userData`, sessão, cofre nem `device_key`, e bloqueiam qualquer conexão ao projeto `uvhcjjyphvcnprxxvwih`):

- **Opção recomendada (Runner local de staging):** no terminal da pasta do projeto, execute:
  ```powershell
  npm run staging:desktop
  ```
  O terminal vai pedir **localmente** (entrada oculta sem asteriscos para não vazar comprimento, **sem trim silencioso** e nunca gravada em disco/log):
  1. E-mail do seu usuário de teste do staging (`gzihhrnebuzvsbicqnyf`);
  2. Senha do seu usuário de teste do staging;
  3. **Frase E2EE de teste** (mínimo **12 caracteres**, exclusiva de staging — a mesma que você vai digitar no celular).

  Ao autenticar, o runner (com allowlist fechada **somente** para `pwa.instruction`, `pwa.request_revision` e as 3 tools sintéticas seguras, **sem** `LocalDeviceAgent` nem handlers reais de arquivo/busca/status/Outlook):
  - Registra o desktop isolado (`device_key = staging_pc_...`) com `e2ee_check_enc` write-once e heartbeat a cada 30s;
  - Cria **3 aprovações sintéticas seguras** (`device.open_outlook_draft`, `gcal.create_event`, `tasks.delegate` — todas com domínios `*.example.invalid` e handlers sintéticos executáveis sem efeito externo real) para testar **Aprovar**, **Recusar** e **Pedir correção**;
  - Faz polling a cada 4s e executa apenas as 5 tools da allowlist de staging, ignorando qualquer ferramenta real fora dela.

- **Opção alternativa (Electron completo em perfil isolado):**
  ```powershell
  npm run start:staging
  ```
  Usa pasta separada `muse-avatar-floating-staging` e bloqueia qualquer URL fora de `gzihhrnebuzvsbicqnyf.supabase.co`. Voltar ao app normal (`npm start`) mantém 100% dos seus dados de produção intactos.

---

## 2. Roteiro Curto no Celular (`https://muse-assistente.pages.dev`)

1. **Access + Abrir/Instalar:** abra `https://muse-assistente.pages.dev` (autentique no Cloudflare Access com seu e-mail autorizado). Confirme que o botão **Modo Demo** não aparece.
2. **Update do Service Worker (`v3 -> v4`):** se já tinha o PWA aberto antes, reabra e confirme o banner de atualização → toque em **Atualizar agora** (`SKIP_WAITING`).
3. **Login Staging:** se ainda não estiver logado, entre com a URL `https://gzihhrnebuzvsbicqnyf.supabase.co`, chave pública do staging e seu usuário de teste.
4. **Unlock E2EE (Chave errada → Chave certa):**
   - Toque em **Atualizar** (para carregar o `e2ee_check_enc` do desktop de staging).
   - Teste primeiro uma **frase errada** → deve continuar **🔒 E2EE trancado** e manter envio/Aprovar bloqueados.
   - Digite a **frase E2EE certa** que você definiu no terminal → deve mudar para **🔓 E2EE verificado**.
5. **Seletor de Desktop + Enviar Instrução:**
   - Na aba **Comando**, envie uma instrução (ex.: `"Validar execução remota no desktop staging"`).
   - Confirme no terminal do PC a linha `📩 Instrução remota recebida e executada pelo desktop staging`.
6. **Aprovações Sintéticas (Aprovar / Recusar / Pedir correção):**
   - Na aba **Aprovações**, confira as 3 solicitações sintéticas com resumo decifrado + parâmetros SHA-256 completos:
     - **Teste 1 (`device.open_outlook_draft`):** toque em **Aprovar** → confirme no terminal `✅ Handler sintético executado (sem efeito externo real)`.
     - **Teste 2 (`gcal.create_event`, risco alto):** toque em **Recusar**.
     - **Teste 3 (`tasks.delegate`):** escreva uma nota curta e toque em **Pedir correção** → confirme no terminal `📝 Pedido de correção recebido do PWA`.
7. **Offline e Reabrir:**
   - Ative o Modo Avião, feche e reabra o PWA → shell abre normalmente, refresh falha fechado (sem deixar cards clicáveis). Desative o Modo Avião e toque em **Atualizar**.

---

## 3. Evidência Automatizada (Pré-Teste Mobile Real)

| Item | Evidência |
|---|---|
| **Domínio Staging HTTPS** | `https://muse-assistente.pages.dev` (Cloudflare Pages + Access ativo em principal e previews `302`) |
| **Pin `pwa/env-config.js`** | `muse-assistente.pages.dev` → `gzihhrnebuzvsbicqnyf` (`PROD_HOSTS = []`; previews e desconhecidos fail-closed) |
| **CSP `pwa/_headers`** | `connect-src 'self' https://gzihhrnebuzvsbicqnyf.supabase.co;` (staging-only, sem host de produção) + cache explícito em `/icon-192.png`, `/icon-512.png`, `/icon.svg`, `/sw.js`, `/env-config.js`, `/index.html` |
| **Service Worker** | Bump `muse-pwa-shell-v3` → `muse-pwa-shell-v4` com atualização segura via `SKIP_WAITING` |
| **Perfil Staging Isolado** | `lib/staging-profile.js` + `main.js --staging` + `scripts/staging-desktop-runner.js` (`assertStagingSupabaseUrl` bloqueia `uvhcjjyphvcnprxxvwih`) |
| **Supabase Staging Auth** | Confirmado por Lucas: signup público desligado e 1 usuário de teste ativo; login no PWA funcionando |
| **Teste Mobile Real (Lucas)** | **Pronto para execução por Lucas** após iniciar `npm run staging:desktop` localmente |
