# Contrato de Snapshot Somente-Leitura (`GET /pipeline/snapshot`) — Fatia 1C

> **Consumidores previstos:** Painel "Esteira dos canais" (Fatia 1C, processo `main` do Electron) e futura **Casa dos Canais** (sem implementação da Casa nesta fatia).  
> **Segurança:** Rota autenticada exclusivamente por `x-pipeline-read-token` comparado em tempo constante contra `PIPELINE_READ_TOKEN` (fail-closed se ausente ou `< 16` chars). O token de leitura **nunca** escreve e o token de escrita (`PIPELINE_WRITER_TOKEN`) **nunca** lê. Nenhuma credencial, `service_role` ou `user_id` sai na resposta.

---

## 1. Endpoint e Autenticação

- **Método e caminho:** `GET /functions/v1/pipeline-writer/pipeline/snapshot`
- **Header obrigatório:** `x-pipeline-read-token: <PIPELINE_READ_TOKEN>`
- **Respostas de erro:**
  - `401 {"ok":false,"error":"Unauthorized."}` — header ausente, vazio ou token divergente (inclusive se enviar token de escrita).
  - `405` — método diferente de `GET`.
  - `503 {"ok":false,"error":"Leitura não configurada no ambiente."}` — `PIPELINE_READ_TOKEN` ausente/`< 16` chars ou `PIPELINE_OWNER_USER_ID` inválido.
  - `500` — erro interno de consulta (sem stack nem segredo).

---

## 2. Formato da Resposta (`200 OK`)

```json
{
  "ok": true,
  "generated_at": "2026-12-29T15:30:00.000Z",
  "source": "staging",
  "items": [
    {
      "id": "tt-25",
      "canal": "tiktok_dentroem3d",
      "tema": "#25 Chuveiro elétrico por dentro",
      "formato": "Vídeo 9:16 (selo IA TikTok)",
      "etapa": "revisao",
      "agente_responsavel": "Rotina TikTok",
      "prioridade": "alta",
      "arquivos": [],
      "agendado_para": "2026-12-28T19:00:00-03:00",
      "publicado_em": null,
      "em_curso": true,
      "fonte": "rotina:tiktok",
      "etapa_atualizada_em": "2026-12-29T12:00:00.000Z",
      "atualizado_em": "2026-12-29T12:00:00.000Z",
      "criado_em": "2026-12-28T10:00:00.000Z"
    }
  ],
  "reserve": [
    {
      "canal": "tiktok_dentroem3d",
      "posts_agendados": 6,
      "garantido_ate": "2027-01-02",
      "observacao_agenda": null,
      "fonte": "rotina:tiktok",
      "atualizado_em": "2026-12-29T12:00:00.000Z"
    }
  ],
  "events": [
    {
      "id": "uuid",
      "item_id": "tt-25",
      "dedup_key": "tt-25:montagem:revisao",
      "canal": "tiktok_dentroem3d",
      "de_etapa": "montagem",
      "para_etapa": "revisao",
      "ator": "Rotina TikTok",
      "fonte": "rotina:tiktok",
      "detalhes": {},
      "ocorreu_em": "2026-12-29T12:00:00.000Z"
    }
  ]
}
```

### Regras de ordenação, limites e garantias
| Campo | Tipo | Ordenação / Limite |
|---|---|---|
| `ok` | `boolean` | Sempre `true` em `200 OK` |
| `generated_at` | `string` (ISO-8601 UTC) | Timestamp de geração do snapshot no servidor |
| `source` | `string` | Ambiente da fonte (ex.: `"staging"`) |
| `items` | `PipelineItemRow[]` | Filtrado por `PIPELINE_OWNER_USER_ID`, ordenado por `atualizado_em DESC` |
| `reserve` | `ChannelReserveRow[]` | Filtrado por `PIPELINE_OWNER_USER_ID`, ordenado por `canal ASC` |
| `events` | `PipelineEventRow[]` | Filtrado por `PIPELINE_OWNER_USER_ID`, ordenado por `ocorreu_em DESC`, **limite máximo de 50 eventos** |

---

## 3. Consumo no Electron (Processo `main`)

- Executado exclusivamente por `LivePipelineReadAdapter` ([live-adapter.js](file:///c:/Users/lucasp/Projetos/muse-avatar-floating/lib/pipeline/live-adapter.js)) no processo `main`, atrás da flag `--pipeline-live` / `MUSE_PIPELINE_LIVE=1`.
- Lê `MUSE_PIPELINE_SNAPSHOT_URL` e `MUSE_PIPELINE_READ_TOKEN` apenas de variáveis de ambiente locais (nunca repassa token ou URL ao renderer).
- **Polling de 30s** enquanto a janela está aberta; ao fechar a janela, `unsubscribe()` encerra o intervalo imediatamente.
- Em erro de rede, `401`, `503` ou timeout, devolve estado `degraded: true` mantendo o último snapshot válido com sua idade original (`generated_at`), aplicando também o SLA de `30h` de fonte desatualizada.
