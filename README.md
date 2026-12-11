# Muse Assistente

Assistente pessoal flutuante para Windows (Electron) com avatar animado, painel Liquid Glass, chat com Gemini (texto e voz), tarefas, lembretes, delegação de tarefas do setor, rascunhos de e-mail (Outlook 365 / Web), contatos, histórico de `Ctrl+C`, hub de documentos, cofre de senhas e sincronização com Supabase / WhatsApp.

## Requisitos

- Windows 10/11 (x64)
- Node.js 20+ e npm

## Como rodar em desenvolvimento

```powershell
npm install
npm start
```

Atalho global do painel: `Ctrl+Shift+M` (ou clique no avatar flutuante).

## Testes e verificação

```powershell
npm run lint
npm test
```

Os testes usam o runner nativo `node:test` com diretórios temporários e dados fictícios — nenhum dado real de usuário é lido ou alterado.

## Como gerar o instalador Windows (`.exe`)

```powershell
npm run dist
```

O instalador NSIS é gerado em `dist/`.

## Onde ficam os dados locais

Todos os dados do usuário ficam isolados no perfil do Windows em:

```text
%APPDATA%\muse-avatar-floating\assistant-data\
```

Arquivos dropados no avatar ficam em `%APPDATA%\muse-avatar-floating\inbox\`.

## Integrações

- **Google Gemini API:** chat por texto/voz, briefing diário e ações em tarefas/lembretes/rascunhos. A chave da API é configurada no app e armazenada localmente criptografada via Windows DPAPI (`safeStorage`).
- **Supabase + WhatsApp (`muse-sync`):** sincronização em tempo real de tarefas, lembretes, contatos, rascunhos, delegação de tarefas (`/delegated-tasks`) e arquivos privados (`/files`) usando E2EE v2 (`HKDF-SHA256` + `AES-256-GCM`) e credencial única combinada no header `x-muse-sync-token`.
- **Outlook 365 / Outlook Web:** abertura de rascunhos prontos via `mailto:` ou deeplink do Outlook Web.

## Avisos de segurança

- **Nunca** commite arquivos `.env`, tokens, chaves de API, certificados (`.pem`, `.key`, `.p12`, `.pfx`) ou conteúdos de `userData` / `assistant-data` / `inbox`.
- O cofre de senhas utiliza criptografia `AES-256-GCM` com chave derivada do PIN do usuário via `scrypt` (não depende de servidor).
- Nunca cole tokens ou chaves E2EE diretamente em chats; utilize o cadastro seguro no cofre do cliente WhatsApp.
