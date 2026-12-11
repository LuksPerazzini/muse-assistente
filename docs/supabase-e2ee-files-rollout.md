# Roteiro de Atualização Supabase — E2EE em Arquivos (`MUSEF1`)

> **Importante:** Este roteiro documenta a alteração necessária fora do repositório (na Edge Function `muse-sync` no Supabase de produção). Nenhuma alteração foi aplicada automaticamente em produção.

## Formato dos arquivos cifrados (`MUSEF1`)

A partir da Fase 2, o app desktop cifra novos arquivos localmente antes de subir para o bucket privado `user-files`:

- **Derivação de chave:** `HKDF-SHA256(ikm = e2eeSecret, salt = "muse-file-salt-v1", info = "muse-file-aes256gcm", length = 32 bytes)`
- **Layout binário:** `[6 bytes "MUSEF1"] || [12 bytes IV] || [16 bytes GCM authTag] || [ciphertext]`
- **Compatibilidade legada:** arquivos já existentes no bucket que **não** começam com `MUSEF1` continuam sendo lidos como texto/binário plano normalmente.

## O que atualizar na Edge Function `muse-sync` (v11)

1. Adicionar derivação Web Crypto `deriveFileKeyV1(e2eeKey)` usando `HKDF` (`SHA-256`, `salt: "muse-file-salt-v1"`, `info: "muse-file-aes256gcm"`).
2. Adicionar rota `GET /files/:id/download`:
   - Baixa o objeto de `supabase.storage.from("user-files").download(row.storage_path)`.
   - Se os 6 primeiros bytes forem `"MUSEF1"`, decifra com `AES-GCM` (lembrando que Web Crypto espera `[ciphertext || tag]` concatenados) e devolve o binário original com `Content-Type: row.mime_type` e `Content-Disposition: attachment; filename="<nome_decifrado>"`.
   - Se não começar com `"MUSEF1"` (arquivo legado), devolve o binário original diretamente.
3. Manter `GET /files/:id/link` para arquivos legados e indicar `encrypted: true` + `download_route: "/files/:id/download"` quando `storage_path` terminar em `.enc`.

## Ordem segura de aplicação

1. Fazer backup/snapshot da versão atual da Edge Function `muse-sync` (v10).
2. Implantar a v11 com suporte a `MUSEF1` + fallback legado.
3. Testar `GET /files`, `GET /files/:id/download` (com um arquivo novo `.enc` e um arquivo antigo).
4. Só então gerar e distribuir o novo `.exe` do app desktop.
