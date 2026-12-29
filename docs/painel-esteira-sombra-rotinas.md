# Sombra Real das Rotinas na Esteira — Contrato (Fatia 1D)

> **Escopo:** Modo sombra por **3 dias** no **staging (`muse-staging-test` / `gzihhrnebuzvsbicqnyf`)** para as rotinas reais do TikTok (`@dentroem3d`, 1/dia 19h) e Instagram (`@futureaihub1`, 1/dia 19h).  
> **Garantia não-bloqueante:** O registro na esteira **nunca** bloqueia, atrasa ou altera a publicação real. Se a chamada ao `pipeline-writer` falhar (timeout 5s, erro de rede ou 4xx), `PipelineReporter` retorna `{ ok: false, erro }` sem lançar exceção, a rotina segue normalmente e apenas anota a falha no próprio relatório.

---

## 1. Convenção de IDs Determinísticos e Idempotência (`dedup_key`)

Helpers oficiais em [reporter.js](file:///c:/Users/lucasp/Projetos/muse-avatar-floating/lib/pipeline/reporter.js):

| Canal | Formato de `id` | Exemplo | Helper |
|---|---|---|---|
| TikTok (`tiktok_dentroem3d`) | `tt-YYYYMMDD-<numero>` | `tt-20261229-26` | `buildTikTokItemId('2026-12-29', 26)` |
| Instagram (`instagram_futureaihub1`) | `ig-YYYYMMDD-<slug-curto>` | `ig-20261229-agente-local` | `buildInstagramItemId('2026-12-29', 'agente local')` |

- **`dedup_key` de transição:** `<item_id>:<para_etapa>:<YYYYMMDD>` (ex.: `tt-20261229-26:publicado:20261229`). Repetir a mesma transição no mesmo dia retorna `deduplicated: true` e **não duplica** o evento em `pipeline_events`.
- **`fonte` e `ator`:**
  - TikTok: `fonte = "rotina:tiktok"`, `ator = "Rotina TikTok"`
  - Instagram: `fonte = "rotina:instagram"`, `ator = "Rotina Instagram"`

---

## 2. Etapas que a Rotina Registra (sem inventar etapa não observada)

1. **Ao agendar a peça:** `POST /pipeline/items` com `etapa: "agendado"`, `agendado_para` em ISO-8601 (`America/Sao_Paulo`), `em_curso: false`.
2. **Ao confirmar no ar:** `POST /pipeline/transition` com `para_etapa: "publicado"`, `dedup_key: "<item_id>:publicado:<YYYYMMDD>"`, `publicado_em` em ISO-8601.
3. **A cada rodada:** `POST /pipeline/reserve` com `posts_agendados` e `garantido_ate` (`YYYY-MM-DD`) observados pela rotina.
- **Proibição:** a rotina **nunca** inventa etapas intermediárias (`ideia`, `roteiro`, `audio`, `montagem`, `revisao`) que ela não executou/observou.

---

## 3. Política de Timeout, Retry e Segurança (`lib/pipeline/reporter.js`)

- **Credenciais somente por ambiente:** `MUSE_PIPELINE_WRITER_URL` (`https://.../functions/v1/pipeline-writer`) e `MUSE_PIPELINE_WRITER_TOKEN`. Nenhum token em código, commit, log ou saída CLI.
- **Timeout curto:** `5000 ms` por tentativa (`AbortController`).
- **Retry estrito:** no máximo **1 retry** em erro de rede/timeout; **0 retries** em qualquer resposta `4xx` (`400`, `401`, `403`, `404`).
- **Zero exceção propagada:** todas as chamadas devolvem `{ ok, status?, result?, erro?, attempts, durationMs }`.

---

## 4. Uso da CLI (`scripts/pipeline-report.js`)

```powershell
# Dry-run (imprime o payload sem enviar nada e sem exigir token):
node scripts/pipeline-report.js item --dry-run --id tt-20261229-26 --canal tiktok_dentroem3d --tema "(exemplo) #26 Micro-ondas" --formato "Video 9:16" --etapa agendado --agente "Rotina TikTok" --fonte "rotina:tiktok" --agendado-para "2026-12-29T19:00:00-03:00"

# Transição para publicado (dedup_key automática <item_id>:publicado:<YYYYMMDD>):
node scripts/pipeline-report.js transition --dry-run --item-id tt-20261229-26 --para-etapa publicado --date 2026-12-29 --ator "Rotina TikTok" --fonte "rotina:tiktok" --publicado-em "2026-12-29T19:01:00-03:00"

# Atualização de reserva:
node scripts/pipeline-report.js reserve --dry-run --canal tiktok_dentroem3d --posts 6 --garantido-ate 2027-01-03 --fonte "rotina:tiktok"
```
