# Coletor Semanal YouTube — Contrato (Fatia 1E)

> **Escopo:** Leitura somente-leitura de um resumo semanal JSON dos canais **Horizonte Secreto** (`youtube_horizonte_secreto`) e **Código Mental** (`youtube_codigo_mental`), enviando estado e reserva para o `pipeline-writer` no staging via `PipelineReporter`.  
> **Fora de escopo:** `Chronik der Stille` (desligado, recusado pelo coletor e pelo banco), API/Studio do YouTube, leitura direta do log bruto em `C:\Users\Lucas\Documents\CANAL` (passo posterior com Lucas em casa).

---

## 1. Enum de Canais (Fatia 1E)

Valores aceitos após a migration `20261229_pipeline_fase1e_youtube_channels.sql`:
- `tiktok_dentroem3d`
- `instagram_futureaihub1`
- `youtube_horizonte_codigo` (mantido por compatibilidade com snapshots/fixtures anteriores)
- `youtube_horizonte_secreto` *(novo)*
- `youtube_codigo_mental` *(novo)*

Qualquer canal fora desta lista (incluindo `youtube`, `chronik_der_stille` ou inventados) é recusado com `400`.

---

## 2. Formato do Resumo Semanal JSON

Array de objetos:

```json
[
  {
    "canal": "youtube_horizonte_secreto",
    "titulo": "Short 28/12",
    "formato": "short",
    "agendado_para": "2026-12-28T20:30:00-03:00",
    "status": "agendado"
  }
]
```

| Campo | Tipo / Valores | Regra |
|---|---|---|
| `canal` | `"youtube_horizonte_secreto"` \| `"youtube_codigo_mental"` | Obrigatório; outros canais são recusados |
| `titulo` | `string` (1..200 chars) | Quando título não for conhecido, usar formato + data (ex.: `"Short 28/12"`), nunca inventar |
| `formato` | `"short"` \| `"longo"` | Mapeado para `"YouTube Short"` / `"YouTube Longo"` |
| `agendado_para` | ISO-8601 com fuso (`-03:00`) | Obrigatório |
| `status` | `"agendado"` \| `"publicado"` | `agendado` grava item; `publicado` garante item + executa `transition` idempotente |

---

## 3. IDs Determinísticos, Dedup e Reserva

- **ID do item:** `yt-<canal-curto>-YYYYMMDD-<slug>` (`hs` para Horizonte Secreto, `cm` para Código Mental). Ex.: `yt-hs-20261228-short-28-12`.
- **`dedup_key`:** `<item_id>:publicado:<YYYYMMDD>`.
- **`fonte`:** `coletor:youtube` (sobrescrevível por `--fonte`, ex.: `staging:1e`).
- **Reserva por canal:** conta apenas itens com `status === "agendado"` (futuros quando `--reference-date` é informado) e calcula `garantido_ate` como a maior data `YYYY-MM-DD` entre eles.

---

## 4. Uso da CLI (`scripts/youtube-collect.js`)

```powershell
# Dry-run (sem enviar e sem precisar de token):
node scripts/youtube-collect.js --file lib/pipeline/youtube-week-2026-12-28.json --dry-run

# Envio autenticado para staging:
$env:MUSE_PIPELINE_WRITER_URL   = 'https://gzihhrnebuzvsbicqnyf.supabase.co/functions/v1/pipeline-writer'
$env:MUSE_PIPELINE_WRITER_TOKEN = Read-Host "Cole PIPELINE_WRITER_TOKEN (staging)" -AsSecureString | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
node scripts/youtube-collect.js --file lib/pipeline/youtube-week-2026-12-28.json --fonte staging:1e
Remove-Item Env:MUSE_PIPELINE_WRITER_URL, Env:MUSE_PIPELINE_WRITER_TOKEN -ErrorAction SilentlyContinue
```

---

## 5. Rollback da Migration no Staging

Para reverter apenas os canais novos (após remover eventuais linhas de `youtube_horizonte_secreto` / `youtube_codigo_mental`):
1. Restaurar os `CHECK`s das 3 tabelas para os 3 canais originais (`tiktok_dentroem3d`, `instagram_futureaihub1`, `youtube_horizonte_codigo`) e reaplicar `20261229_pipeline_fase1a_tables.sql`.
2. Reverter `pipeline-writer` para a versão anterior (`1c.1`).
