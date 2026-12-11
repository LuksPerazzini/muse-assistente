# Empacotamento, Auto-Update e Roadmap de Modularização

Este documento resume a avaliação da **Fase 4** sobre organização incremental do código e distribuição final do **Muse Assistente** no Windows.

## 1. Modularização Incremental (Status e Próximos Passos)

### Já extraído na Fase 4
- `lib/constants.js`: centraliza limites de arquivo/áudio, extensões perigosas bloqueadas (`BLOCKED_OPEN_EXTS`), MIME types permitidos e estados válidos do avatar.
- `lib/e2ee-files.js`: isola a derivação HKDF (`deriveFileKeyV1`) e cifragem/decifragem autenticada `MUSEF1` (`encryptFileBuffer`, `decryptFileBuffer`), mantendo re-exportação em `supabase-sync.js` para compatibilidade total.

### Plano seguro de fatias futuras (sem alterar comportamento)
1. **`main.js` (~2.400 linhas):**
   - `lib/ipc-security.js`: `isAuthorizedIpcSender`, `isSafeLocalPath`, `hardenBrowserWindow`.
   - `lib/gemini-client.js`: `callGeminiFlash`, fila de modelos, `AbortController`, parsing de blocos `[MUSE_TASKS]` / `[MUSE_EMAIL]` / `[MUSE_REMINDERS]`.
   - `lib/system-monitor.js`: `startSystemMonitor`, backoff exponencial e parser de eventos do `monitor.ps1`.
2. **`drawer.html` (~3.050 linhas):**
   - Extrair CSS para `drawer.css` e JS por domínio (`renderer/drawer-ai.js`, `renderer/drawer-mail.js`, `renderer/drawer-tasks.js`, `renderer/drawer-vault.js`, `renderer/drawer-cloud.js`), respeitando a CSP `script-src 'self'`.
3. **`storage.js` (~1.370 linhas):**
   - Extrair `lib/atomic-fs.js` (escrita atômica, `.bak`, quarentena e envelope `DPAPI1:`) e `lib/vault.js` (scrypt, AES2/AES1 legado, lockout e código de recuperação).
4. **`supabase-sync.js` (~1.240 linhas):**
   - Extrair `lib/e2ee-records.js` (HKDF v2 / legado v1) e separar operações de coleção (`pull`/`push`) da gestão de sessão/pareamento.

---

## 2. Avaliação de Empacotamento e Auto-Update

### Situação atual
- **Lançador de desenvolvimento (`abrir-muse-flutuante.vbs`):** inicia `node_modules\electron\dist\electron.exe` diretamente. É prático no PC de desenvolvimento, mas **não deve ser distribuído** para outros usuários (exige `node_modules` intacto e expõe o código-fonte em texto plano).
- **Instalador distribuível (`npm run dist`):** gera instalador NSIS em `dist/` com `asar: true` e `asarUnpack` para `monitor.ps1` e `assets/**`.

### Recomendações antes de habilitar Auto-Update (`electron-updater`)
1. **Assinatura de código Windows (Code Signing):**
   - Sem assinatura Authenticode (certificado EV/OV ou Microsoft Azure Trusted Signing), o Windows SmartScreen exibirá alerta em cada atualização e o `electron-updater` perde a garantia de integridade do assinante.
2. **Canal de atualização e repositório privado:**
   - Como o repositório GitHub é privado, `electron-updater` via GitHub Releases exigiria token embutido (o que é **inseguro** em cliente desktop).
   - Alternativa segura: hospedar `latest.yml` + instalador assinado em um bucket dedicado (ex.: Cloudflare R2 / S3 / Supabase Storage público somente para binários assinados) ou servidor interno da empresa, com dois canais (`beta` para testes no seu PC/escritório e `latest` para demais usuários).
3. **Estratégia de Rollback:**
   - Manter sempre a versão anterior do instalador disponível; nunca sobrescrever `userData` sem backup prévio (já garantido na Fase 1/2 com `.bak` e `.pre-dpapi.bak`).
   - Em caso de regressão em produção, republicar o `latest.yml` apontando para a versão anterior assinada ou disponibilizar o instalador anterior diretamente.
4. **Regra atual:** nenhum auto-update foi ativado nem release publicada, respeitando sua decisão de validar primeiro em ambiente controlado no escritório.
