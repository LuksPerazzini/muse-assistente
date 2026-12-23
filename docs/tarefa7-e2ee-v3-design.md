# Tarefa 7 — Desenho E2EE v3 (KDF lento) + Bloqueio Explícito

> **Status:** Apenas desenho + bloqueio. **Não implementado como substituto do E2EE v2** no PR atual.
> Motivo: qualquer alteração no KDF/derivação que altere `e2ee_check_enc` ou envelopes `e2ee:v2` quebra compatibilidade com o staging já provado (`docs/staging-validation-evidence.md`, hash da migration conferido), e não há credenciais/ambiente de staging para validar localmente. Conforme instrução da Tarefa 7, item 4: se quebrar compatibilidade do staging provado, pare e entregue desenho + bloqueio explícito em vez de forçar.

---

## 1. Problema (P2-1)

O E2EE v2 atual deriva a chave de sessão com HKDF usando **salt estático** (`muse-e2ee-v2-seed`) e sem work factor configurável (`lib/pwa-central.js`, `scripts/staging-desktop-runner.js`). Frase de curta entropia (digitada no celular) é passível de **dictionary attack offline** sobre um envelope `e2ee:v2` capturado. O cliente de staging valida entropia, mas não há KDF lento no servidor nem salt por usuário/dispositivo.

---

## 2. Desenho proposto (E2EE v3)

### 2.1 Princípios
- **Não quebrar o E2EE v2 existente:** envelopes `e2ee:v2` já cifrados (staging provado) continuam decifráveis com a derivação atual. v3 é um **novo envelope** (`e2ee:v3`) opt-in, não substituto automático.
- **KDF lento:** PBKDF2-HMAC-SHA256 com work factor alto (ex.: 210.000 iterações, ajustável) ou Argon2id quando disponível no ambiente (Node/WebCrypto não expõe Argon2 nativamente em todos os navegadores; PBKDF2 é o denominador comum desktop+PWA).
- **Salt por usuário + dispositivo:** 16 bytes aleatórios gerados no pareamento (desktop↔PWA), armazenados no dispositivo e no `e2ee_check_enc` (ou nova coluna `e2ee_salt` write-once). Nunca reutilizado entre dispositivos.
- **Compatível desktop+PWA:** mesma lógica de derivação em `lib/pwa-central.js` (PWA) e no desktop (código que já consome `e2ee_check_enc`).

### 2.2 Formato do envelope `e2ee:v3`
```
e2ee:v3:<saltB64(16)>:<ivB64(12)>:<ciphertext+tagB64>
```
- `salt`: derivado do par (usuário, dispositivo) no pareamento.
- `iv`: 12 bytes aleatórios por envelope.
- Chave de conteúdo: `PBKDF2(frase, salt, iters=210000, sha256, 32 bytes)` → chave AES-256-GCM.
- O envelope carrega o salt, então não há necessidade de consulta ao servidor para decifrar offline.

### 2.3 Fluxo de migração de envelope (v2 → v3)
1. Usuário digita a frase E2EE no PWA (mesma frase do desktop).
2. PWA deriva v2 (para compatibilidade com `e2ee_check_enc` existente) e v3 (novo salt).
3. Desktop e PWA sincronizam o salt no pareamento (QR/código exibido no desktop, digitado no celular — fora do MVP atual, pós-MVP conforme `mobile-pwa-scope-freeze.md`).
4. Novos envelopes de params/summary usam `e2ee:v3`; envelopes antigos `e2ee:v2` continuam decifráveis durante período de transição.

---

## 3. Bloqueio explícito (NÃO implementado neste PR)

Porque:
- Alterar o KDF ou adicionar coluna `e2ee_salt`/`e2ee_check_enc` de v3 **quebra compatibilidade** com o staging já provado (`20261221` + testes `security-criticals.test.js` que esperam `e2ee_check_enc` write-once com HKDF fixo).
- Não há ambiente de staging acessível neste PC (sem Supabase MCP, sem credenciais).
- Não posso aplicar migration em banco algum.

**Decisão:** manter E2EE v2 inalterado neste PR. O desenho acima fica documentado para implementação futura, com validação obrigatória em staging antes de ativar v3. Nenhum envelope `e2ee:v3` será gerado ou exigido pelo cliente até que o desenho seja implementado, testado de derivação cruzada (desktop↔PWA) localmente e validado em staging com migração de envelope testada.

---

## 4. O que fica para o próximo PR (pós-staging)

1. Implementar `deriveKeyV3(frase, salt, iters)` em `lib/pwa-central.js` e equivalente no desktop.
2. Adicionar coluna `e2ee_salt` (write-once) e RPC de pareamento de salt.
3. Teste de derivação cruzada: mesma frase + mesmo salt → mesma chave em Node (desktop) e no navegador/PWA.
4. Teste de migração de envelope local: re-cifrar um envelope `e2ee:v2` conhecido como `e2ee:v3` e decifrar dos dois lados.
5. Validar em staging descartável (com credenciais do Lucas) antes de qualquer ativação.

---

## 5. Referências no PR

- `lib/pwa-central.js` (== `pwa/pwa-core.js`): funções `encryptE2eeV2` / `decryptE2eeV2` / `verifyE2eeSecretAgainstSamples` (HKDF fixo — mantido).
- `scripts/staging-desktop-runner.js:39-49`: KDF de staging com salt estático (mantido para compatibilidade).
- `docs/mobile-pwa-scope-freeze.md:26-35`: fronteira JWT ratificada; `e2ee_check_enc` é auxílio de UX write-once, não prova forte.
