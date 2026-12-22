# Tarefa 5 — Roteiro de Teste Mobile em Staging HTTPS Privado (`muse-assistente.pages.dev`)

> **Sem segredos:** nenhum token, senha, chave E2EE ou dado pessoal consta neste documento.
> **Produção (`uvhcjjyphvcnprxxvwih`) intocada.**

---

## 1. Pré-requisito Único no Painel Supabase Staging (`muse-staging-test` / `gzihhrnebuzvsbicqnyf`)

Na conferência automatizada de `https://gzihhrnebuzvsbicqnyf.supabase.co/auth/v1/settings` e `auth.users`:
- `disable_signup` estava **`false`** (cadastro público ligado).
- `auth.users` tinha **`0` usuários**.

Antes de testar no celular, faça no painel do projeto **`muse-staging-test`** (nunca no de produção):
1. **Authentication → Sign In / Providers → User Signups:** desative **Allow new users to sign up** (`OFF`).
2. **Authentication → Users → Add user:** crie **apenas 1 usuário de teste** seu (com e-mail/senha próprios de staging, nunca reutilizando senha de produção) com *Auto Confirm User* marcado.

---

## 2. Roteiro Curto de Teste no Celular (10 minutos)

1. **Cloudflare Access:** abra `https://muse-assistente.pages.dev` no navegador do celular → confirme que pede autenticação Cloudflare Access e libera apenas seu e-mail autorizado.
2. **Instalar / Abrir PWA:** no menu do navegador, toque em **Adicionar à tela inicial / Instalar app** e abra o app instalado (confirme que o botão **Modo Demo** NÃO aparece).
3. **Login no Staging:** preencha a URL do staging (`https://gzihhrnebuzvsbicqnyf.supabase.co`), a chave pública (`sb_publishable_...` do staging), seu e-mail/senha de teste do staging e entre.
   - *Teste negativo rápido:* tentar apontar para a URL de produção (`uvhcjjyphvcnprxxvwih`) deve ser bloqueado pelo pin de `env-config.js`.
4. **Unlock E2EE:**
   - Com o app desktop conectado ao staging (já tendo publicado `e2ee_check_enc`), tente desbloquear primeiro com uma frase errada → deve continuar **trancado**.
   - Digite a frase E2EE correta do staging → deve mudar para **🔓 E2EE verificado**.
5. **Seletor de Desktop:**
   - Com 1 desktop online no staging, o seletor fica oculto e envia direto.
   - (Opcional) Com 2 desktops online, verifique que o seletor aparece e bloqueia envio até escolher explicitamente um alvo.
6. **Enviar Instrução + Execução no Desktop:**
   - Na aba **Comando**, envie uma instrução de teste (ex.: `"Confirmar recebimento no desktop staging"`).
   - No desktop conectado ao staging, confirme que a instrução chega, executa e cria/registra resultado sem duplicar.
7. **Aprovações (Aprovar / Recusar / Pedir Correção):**
   - Na aba **Aprovações**, confira que o resumo decifrado e os parâmetros SHA-256 aparecem por completo (sem truncamento silencioso).
   - Teste **Recusar** em um item, **Pedir correção** (com nota) em outro e **Aprovar** (com checkbox reforçado se alto risco) em um terceiro.
8. **Offline e Reabrir:**
   - Ative o Modo Avião no celular, feche e reabra o PWA → shell carrega normalmente e avisa erro ao atualizar sem deixar cards antigos clicáveis. Desative o Modo Avião e toque em **Atualizar**.
9. **Atualização do Service Worker (SW):**
   - Ao subir um novo commit em `feat/mobile-pwa-central` com bump de `sw.js`, reabra o PWA → confirme o banner de atualização e toque em **Atualizar agora** (`SKIP_WAITING`).

---

## 3. Evidência Automatizada (Pré-Teste Mobile)

| Item | Status / Evidência |
|---|---|
| **Domínio Staging HTTPS** | `https://muse-assistente.pages.dev` (Cloudflare Pages, projeto `muse-assistente`, branch `feat/mobile-pwa-central`, output `pwa`) |
| **Pin `pwa/env-config.js`** | `muse-assistente.pages.dev` → `gzihhrnebuzvsbicqnyf` (`PROD_HOSTS = []`; previews `*.muse-assistente.pages.dev` e desconhecidos fail-closed) |
| **Headers `pwa/_headers`** | CSP restrito (`frame-ancestors 'none'`, `worker-src 'self'`, `object-src 'none'`), `nosniff`, `no-referrer`, `Cache-Control: no-store` em `/sw.js`, `/env-config.js`, `/index.html` |
| **Cloudflare Access (Principal)** | `GET https://muse-assistente.pages.dev/` → `HTTP 302` → `muse-assistente-pages.cloudflareaccess.com/cdn-cgi/access/login/...` |
| **Cloudflare Access (Preview)** | `GET https://feat-mobile-pwa-central.muse-assistente.pages.dev/` → `HTTP 302` → `muse-assistente-pages.cloudflareaccess.com/cdn-cgi/access/login/...` |
| **Segredos no PWA** | Zero `service_role`, `sb_secret_*`, tokens GitHub ou OAuth em `pwa/` (verificado por teste automatizado) |
| **Supabase Staging Auth** | **Ação manual pendente no painel:** `disable_signup=false` e `auth.users=0` em `2026-12-22T15:25Z` (desligar signup público e criar 1 usuário de teste de Lucas antes do teste no celular) |
| **Teste Mobile Real (Lucas)** | **Pendente de execução/confirmação manual pelo Lucas no celular** |
