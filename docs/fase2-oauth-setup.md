# Fase 2 — Guia de Setup OAuth (Outlook 365 Corporativo + Google Calendar)

Este guia documenta a ativação segura dos conectores OAuth da **Fase 2** no Supabase sem expor tokens no repositório ou no app Electron.

---

## 1. Aplicar a migração SQL (após revisão)
Aplique `supabase/migrations/20261211_fase2_oauth_connections.sql`:
- `public.oauth_connections`: metadados visíveis apenas ao dono via RLS.
- `public.oauth_tokens`: tokens cifrados com AES-256-GCM; **sem política para `authenticated`/`anon`** (acesso exclusivo da Edge Function `oauth-broker` via `service_role`).
- `public.oauth_states`: estados PKCE efêmeros de 10 minutos.

---

## 2. Configurar Secrets no Supabase (`Edge Functions → Secrets`)

Gere uma chave mestra aleatória de 32+ bytes (ex.: `openssl rand -hex 32`) e configure:

| Secret | Valor |
| :--- | :--- |
| `MUSE_OAUTH_MASTER_KEY` | Chave aleatória forte (64 hex chars) para cifrar tokens no banco |
| `MICROSOFT_TENANT_ID` | ID do Tenant da sua empresa (ou `organizations` para contas corporativas Microsoft 365) |
| `MICROSOFT_CLIENT_ID` | Application (client) ID criado no Microsoft Entra ID |
| `MICROSOFT_CLIENT_SECRET` | Client Secret gerado no Entra ID (válido por 12–24 meses) |
| `GOOGLE_CLIENT_ID` | (Opcional) OAuth Client ID do Google Cloud Console |
| `GOOGLE_CLIENT_SECRET` | (Opcional) OAuth Client Secret do Google Cloud Console |

---

## 3. Registrar App no Microsoft Entra ID (Outlook 365 Corporativo)

1. Acesse [portal.azure.com](https://portal.azure.com) → **Microsoft Entra ID** → **Registros de aplicativo** → **Novo registro**.
2. Nome: `Muse Assistente Pessoal`.
3. Tipos de conta com suporte: *Somente contas neste diretório organizacional* (ou *Qualquer diretório organizacional*, usando `organizations`).
4. **Redirect URI (Web):**
   ```text
   https://uvhcjjyphvcnprxxvwih.supabase.co/functions/v1/oauth-broker/oauth/microsoft/callback
   ```
5. Em **Permissões de API** → **Microsoft Graph (Permissões delegadas)**, adicione apenas o mínimo necessário:
   - `openid`, `profile`, `email`, `offline_access`, `User.Read`
   - `Mail.ReadWrite`, `Mail.Send`
   - `Calendars.ReadWrite`
   - `Contacts.Read`
6. **Atenção (Ambiente Corporativo):** se a política do seu tenant exigir *Admin Consent* para `Mail.ReadWrite` / `Mail.Send`, o navegador exibirá o pedido de aprovação do TI da empresa. Enquanto não aprovado, o fluxo atual de `mailto:` / Outlook Web continua funcionando como fallback automático.

---

## 4. Registrar App no Google Cloud Console (Gmail Pessoal + Google Calendar)

1. Acesse Google Cloud Console → **APIs & Services** → **Credentials** → **OAuth 2.0 Client ID (Web application)**.
2. **Authorized redirect URI:**
   ```text
   https://uvhcjjyphvcnprxxvwih.supabase.co/functions/v1/oauth-broker/oauth/google/callback
   ```
3. Ative a **Google Calendar API** e a **Gmail API**, e adicione seu e-mail pessoal como usuário de teste na tela de consentimento (custo zero, sem precisar publicar para terceiros).

---

## 5. Implantar Edge Function `oauth-broker`
```bash
supabase functions deploy oauth-broker --no-verify-jwt
```
*(A validação do JWT do usuário acontece dentro da função nas rotas `start`, `revoke` e `tools`; apenas o `callback` público do navegador usa validação via `oauth_states` + PKCE).*
