# Painel "Esteira dos canais" — Fase 0 (Somente Leitura / Contrato de Dados)

> **Status:** FASE 0 — SOMENTE LEITURA / DESENHO  
> **Data de referência da fixture:** 28/12/2026 (`America/Sao_Paulo`)  
> **Escopo:** Contrato de leitura, desenho **proposto** de persistência para a Fase 1, mapa de fontes de verdade e checklist de conferência de 3 dias.  
> **Garantia de isolamento:** Nenhum SQL deste documento foi aplicado. Nenhuma tabela foi criada no Supabase (produção ou staging). Nenhum caminho da Fase 0 escreve em rede, Supabase ou disco fora do repositório.

---

## 1. Descoberta e Encaixe no App Electron

- **Estrutura atual:** O Muse Assistente opera com `main.js` + `renderer.html` (orb flutuante `264×264`) + `drawer.html` (gaveta lateral fixa de `452×592`).
- **Onde a tela nova entra:** Como o painel exige leitura panorâmica em monitor largo (4 cartões de reserva lado a lado + Kanban de 8 colunas + agenda de 7 dias + faixa de atividade), ele foi isolado em uma **`BrowserWindow` dedicada (`pipeline.html` + `pipeline-preload.js`)**, protegida pelas mesmas travas do app (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `hardenBrowserWindow`, CSP `connect-src 'none'` e validação estrita de canal `pipeline:*` em `isAuthorizedIpcSender`).
- **Isolamento por flag:** A janela só é exposta quando o app é iniciado com `--pipeline-phase0` ou `MUSE_PIPELINE_PHASE0=1` (ou via `npm run pipeline:phase0`). O comportamento padrão de `npm start`, `drawer.html`, conectores OAuth e gate de segurança 8.3.2/8.4 permanece intacto.
- **Adaptador somente-leitura:** Segue o mesmo padrão de interface trocável de `lib/hub-provider.js`. Em `lib/pipeline/read-adapter.js`, `PipelineReadAdapter` define `getSnapshot()` (Fase 0) e, para a Fase 1, prevê assinatura de movimentação ao vivo (`subscribe(onEvent)` / polling com cursor) executada exclusivamente no **processo `main` do Electron** — nunca no renderer, preservando a CSP `connect-src 'none'` da janela `pipeline.html`. Na Fase 0, `FixturePipelineReadAdapter` lê exclusivamente `lib/pipeline/fixture-2026-12-28.json` (arquivo local versionado). Na Fase 1, basta plugar `SupabasePipelineReadAdapter` na mesma interface sem reescrever a UI.

---

## 2. Modelo de Leitura (Contratos de Tipos)

### 2.1 Etapas fixas da esteira (`PIPELINE_STAGES`)

Ordem canônica das 8 colunas:

| Ordem | Chave (`etapa`) | Rótulo na UI | Observação |
|---:|---|---|---|
| 1 | `ideia` | Ideia | Pauta levantada ou aguardando triagem |
| 2 | `roteiro` | Roteiro | Texto/estrutura sendo redigido |
| 3 | `audio` | Áudio | Narração/trilha original em produção |
| 4 | `montagem` | Montagem | Edição de vídeo/carrossel/capa |
| 5 | `revisao` | Revisão | Checagem de qualidade, regras do canal e originalidade |
| 6 | `aprovacao_lucas` | Aprovação | **Destaque visual** — ponto onde o Lucas decide |
| 7 | `agendado` | Agendado | Confirmado com data/hora futura no canal |
| 8 | `publicado` | Publicado | Já publicado no canal de destino |

### 2.2 `PipelineItem`

```ts
type PipelineStage =
  | 'ideia'
  | 'roteiro'
  | 'audio'
  | 'montagem'
  | 'revisao'
  | 'aprovacao_lucas'
  | 'agendado'
  | 'publicado';

type ChannelId =
  | 'tiktok_dentroem3d'
  | 'instagram_futureaihub1'
  | 'youtube_horizonte_codigo';

interface PipelineItem {
  id: string;                      // Ex.: "tt-25", "ig-ex-01", "yt-sem-53"
  canal: ChannelId;                // Canal de destino (nunca @lucasperazzini)
  tema: string;                    // Até 2 linhas na UI; exemplos levam prefixo "(exemplo)"
  formato: string;                 // Ex.: "Vídeo 9:16", "Reel 9:16", "Carrossel", "Vídeo longo"
  etapa: PipelineStage;            // Uma das 8 etapas fixas
  agenteResponsavel: string;       // Ex.: "Rotina TikTok", "aguardando Antigravity", "aguardando Lucas"
  prioridade: 'alta' | 'media' | 'baixa';
  arquivos: string[];              // Referências somente-leitura (caminhos/identificadores, nunca conteúdo)
  agendadoPara: string | null;     // ISO-8601 com offset America/Sao_Paulo ou null
  publicadoEm: string | null;      // ISO-8601 com offset America/Sao_Paulo ou null
  tempoNaEtapa?: string | null;    // Ex.: "2h 15m" (opcional; sem fonte exibe "—")
  emCurso?: boolean;               // true quando há trabalho ativo (exibe ponto pulsante + agente)
  fonte: string;                   // Origem do registro (ex.: "fixture:2026-12-28", "rotina:tiktok")
  atualizadoEm: string | null;     // ISO-8601 da última atualização confiável
}
```

### 2.3 `ChannelReserve` e Regra de Alerta Visual

```ts
interface ChannelReserve {
  canal: ChannelId;
  nomeExibicao: string;            // Ex.: "TikTok @dentroem3d"
  cor: string;                     // Verde-água (#2dd4bf), Rosa (#f472b6), Vermelho (#f87171)
  postsAgendados: number | null;   // null se sem fonte -> UI mostra "—"
  garantidoAte: string | null;     // YYYY-MM-DD ou null -> UI mostra "—"
  diasDeReserva: number | null;    // Calculado a partir de referenceDate -> garantidoAte (inclusivo/cobertura)
  fonte: string;                   // Origem dos dados
  atualizadoEm: string | null;     // ISO-8601; se exceder SLA, sinaliza "Fonte desatualizada"
  observacaoAgenda?: string | null;// Ex.: "10 programados na semana (dias vêm do log)"
}
```

#### Regra de cálculo e semáforo de reserva (`lib/pipeline/model.js`)
- **Cálculo de `diasDeReserva`:** diferença em dias corridos (fuso `America/Sao_Paulo`) entre a data de referência (`hoje`, ex.: `2026-12-28`) e `garantidoAte` **inclusive** quando o dia atual também está coberto:
  - Exemplo em `28/12/2026`: `garantidoAte = 2027-01-02` → cobre 28, 29, 30, 31/12, 01 e 02/01 = **6 dias** (`diffDays + 1`).
  - Se `garantidoAte < referenceDate`: `0` dias.
  - Se `garantidoAte` for `null` ou inválido: `null` (UI exibe `"—"` e nunca inventa número).
- **Reserva mínima global:** `min(diasDeReserva válidos entre canais ativos)` — exibe aviso fixo `"alerta se cair < 3 dias"`.
- **Semáforo visual (Fase 0: somente visual, nenhum alerta/notificação enviado):**
  - `diasDeReserva < 3` → **vermelho** (`critical`)
  - `3 <= diasDeReserva <= 5` → **âmbar** (`warning`)
  - `diasDeReserva > 5` → **neutro** (`ok`)
  - `diasDeReserva === null` → **neutro/indisponível** (`unknown`, mostra `"—"`)
- **Itens fora de `agendado` não contam como reserva:** cartões em `ideia`, `roteiro`, `audio`, `montagem`, `revisao` e `aprovacao_lucas` são itens de produção/movimentação e **nunca** entram na contagem de reserva. Para canais com agendamento item-a-item (TikTok e Instagram), se o número de cartões em `agendado` dentro da janela divergir de `postsAgendados`, a tela sinaliza explicitamente a divergência no cartão de reserva em vez de escondê-la. YouTube segue como pacote semanal (`observacaoAgenda`) sem datas inventadas.

### 2.4 `PipelineEvent` (Faixa de Atividade e Animação)

```ts
interface PipelineEvent {
  id: string;
  itemId: string;
  itemLabel: string;               // Ex.: "#25 chuveiro"
  canal: ChannelId;
  deEtapa: PipelineStage | null;
  paraEtapa: PipelineStage;
  ator: string;                    // Ex.: "Rotina", "Lucas", "Antigravity"
  ocorreuEm: string;               // ISO-8601
  simulado?: boolean;              // true na Fase 0 ao usar "Simular movimentação"
}
```

---

## 3. Desenho PROPOSTO de Tabelas para a Fase 1

> **⚠️ PROPOSTA — NÃO APLICAR sem ok do Lucas e revisão do Muse.**  
> Nenhum arquivo foi criado em `supabase/migrations/`. Este desenho segue estritamente o padrão de segurança já aprovado no projeto (cf. `20261215_framework_events_connectors.sql`):
> - Tabelas isoladas (não tocam em `muse-sync` nem em tabelas de OAuth/conectores).
> - RLS obrigatório em todas as tabelas com **apenas `SELECT` para `authenticated`** (`USING ((SELECT auth.uid()) = user_id)`).
> - `REVOKE ALL` para `PUBLIC, anon, authenticated`; `GRANT SELECT` apenas para `authenticated`.
> - Escritas (`INSERT`/`UPDATE`) feitas exclusivamente por RPCs `SECURITY DEFINER` com `SET search_path = ''` e `GRANT EXECUTE` exclusivo para `service_role` (usado pelas rotinas autorizadas).
> - Bloco de limpeza de policies anteriores + asserção pós-limpeza no final da migration.

### 3.1 `public.pipeline_items` (PROPOSTA — NÃO APLICAR)

> **Chave primária composta `(user_id, id)`:** IDs legíveis como `"tt-25"` colidem entre usuários, e uma FK simples em `pipeline_events` não garante que o evento pertença ao mesmo dono do item.

| Coluna | Tipo | Restrições / Padrão |
|---|---|---|
| `user_id` | `uuid` | `NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE` |
| `id` | `text` | `NOT NULL` (identificador estável por usuário, ex.: `tt-25`) |
| `PRIMARY KEY` | | `(user_id, id)` |
| `canal` | `text` | `NOT NULL CHECK (canal IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo'))` |
| `tema` | `text` | `NOT NULL` |
| `formato` | `text` | `NOT NULL` |
| `etapa` | `text` | `NOT NULL CHECK (etapa IN ('ideia','roteiro','audio','montagem','revisao','aprovacao_lucas','agendado','publicado'))` |
| `agente_responsavel` | `text` | `NOT NULL` |
| `prioridade` | `text` | `NOT NULL DEFAULT 'media' CHECK (prioridade IN ('alta','media','baixa'))` |
| `arquivos` | `jsonb` | `NOT NULL DEFAULT '[]'::jsonb` |
| `agendado_para` | `timestamptz` | `NULL` |
| `publicado_em` | `timestamptz` | `NULL` |
| `em_curso` | `boolean` | `NOT NULL DEFAULT false` |
| `fonte` | `text` | `NOT NULL` |
| `etapa_atualizada_em` | `timestamptz` | `NOT NULL DEFAULT now()` |
| `atualizado_em` | `timestamptz` | `NOT NULL DEFAULT now()` |
| `criado_em` | `timestamptz` | `NOT NULL DEFAULT now()` |

**Índices propostos:**
- `idx_pipeline_items_user_etapa (user_id, etapa, atualizado_em DESC)`
- `idx_pipeline_items_user_agendado (user_id, agendado_para) WHERE agendado_para IS NOT NULL`
- `idx_pipeline_items_user_canal (user_id, canal, etapa)`

### 3.2 `public.pipeline_events` (PROPOSTA — NÃO APLICAR)

| Coluna | Tipo | Restrições / Padrão |
|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `uuid` | `NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE` |
| `item_id` | `text` | `NOT NULL` |
| `FOREIGN KEY` | | `(user_id, item_id) REFERENCES public.pipeline_items(user_id, id) ON DELETE CASCADE` |
| `dedup_key` | `text` | `NOT NULL` |
| `canal` | `text` | `NOT NULL` |
| `de_etapa` | `text` | `NULL` |
| `para_etapa` | `text` | `NOT NULL` |
| `ator` | `text` | `NOT NULL` |
| `fonte` | `text` | `NOT NULL` |
| `detalhes` | `jsonb` | `NOT NULL DEFAULT '{}'::jsonb` (sem segredos/tokens) |
| `ocorreu_em` | `timestamptz` | `NOT NULL DEFAULT now()` |

**Restrições e índices propostos:**
- `UNIQUE (user_id, dedup_key)` para idempotência de reprocessamento de rotinas.
- `idx_pipeline_events_user_ocorreu (user_id, ocorreu_em DESC)`.

### 3.3 `public.channel_reserve` (PROPOSTA — NÃO APLICAR)

| Coluna | Tipo | Restrições / Padrão |
|---|---|---|
| `user_id` | `uuid` | `NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE` |
| `canal` | `text` | `NOT NULL CHECK (canal IN ('tiktok_dentroem3d', 'instagram_futureaihub1', 'youtube_horizonte_codigo'))` |
| `posts_agendados` | `integer` | `NULL CHECK (posts_agendados IS NULL OR posts_agendados >= 0)` |
| `garantido_ate` | `date` | `NULL` |
| `observacao_agenda` | `text` | `NULL` |
| `fonte` | `text` | `NOT NULL` |
| `atualizado_em` | `timestamptz` | `NOT NULL DEFAULT now()` |
| `PRIMARY KEY` | | `(user_id, canal)` |

### 3.4 Credencial escritora, fronteira de privilégio e o que cada rotina escreve na Fase 1

> **Regra dura de privilégio:** a chave `service_role` **NUNCA** vai para o app Electron, para o PWA nem para qualquer cliente do usuário. O app Electron executa **apenas leitura** (`SELECT` via RLS usando a sessão autenticada do usuário, dentro do adaptador no processo `main`).

- **Onde mora a credencial escritora:** exclusivamente no backend confiável — nos segredos de ambiente da **Edge Function do hub** (Supabase Secrets) ou no runner de **rotinas servidoras do Muse** (fora de qualquer bundle distribuído ao cliente).
- **Quem chama as RPCs `SECURITY DEFINER` (`service_role`):** apenas as rotinas servidoras do Muse e/ou uma Edge Function dedicada do hub que valida a origem autenticada antes de gravar status. O coletor local do log de YouTube no PC do Lucas envia apenas o resumo estruturado para essa Edge Function com o token de sessão/dispositivo do usuário — nunca com `service_role` no PC.

| Rotina / Origem | O que escreve na Fase 1 | O que NUNCA escreve / faz |
|---|---|---|
| Rotina TikTok (`@dentroem3d`) | `pipeline_upsert_item` (status da leva v3, etapa atual, `agendado_para`/`publicado_em`), `pipeline_record_event` na troca de etapa, `pipeline_upsert_reserve` (contagem + `garantido_ate`). | Não guarda credencial TikTok no hub; não altera publicação real. |
| Rotina Instagram (`@futureaihub1`) | `pipeline_upsert_item` (reels e carrosséis na proporção 2:1), `pipeline_record_event`, `pipeline_upsert_reserve`. | Nunca aponta para `@lucasperazzini`; não publica nem agenda via hub. |
| Coletor somente-leitura do log YouTube (`C:\Users\Lucas\Documents\CANAL`) | Lê o log local do programa no PC do Lucas e envia apenas o resumo estruturado (`posts_agendados`, `garantido_ate`, dias/horas reais quando existirem no log) para a Edge Function do hub, que invoca `pipeline_upsert_reserve` / `pipeline_upsert_item`. | Nunca recebe `service_role`; não modifica arquivos do programa de YouTube; não inclui `Chronik der Stille`. |

### 3.5 Contrato do adaptador e atualização ao vivo na Fase 1 (custo zero)

`getSnapshot()` sozinho não entrega movimentação contínua na tela. O contrato do `PipelineReadAdapter` para a Fase 1 inclui assinatura de eventos/polling com cursor:

```ts
interface PipelineReadAdapter {
  getSnapshot(options?: { referenceNow?: string }): Promise<PipelineSnapshot>;
  // Fase 1 (não implementado com rede na Fase 0):
  subscribe?(onEvent: (event: PipelineEvent) => void, options?: { pollIntervalMs?: number }): () => void;
}
```

- **Onde roda:** exclusivamente no **processo `main` do Electron** (nunca no renderer). A janela `pipeline.html` mantém `connect-src 'none'` na CSP e recebe eventos apenas por IPC validado (`pipeline:event`) enquanto estiver aberta.
- **Decisão registrada pelo Muse (Fase 1):** usar **polling de 30s** do snapshot/eventos (`ocorreu_em > lastCursor`) pelo processo `main` somente enquanto a janela da esteira estiver aberta, disparando `applyPipelineTransition()` na UI sem recarregar a página. **Supabase Realtime** fica reservado apenas para uma etapa posterior, caso o polling de 30s se mostre insuficiente. Zero dependência nova, zero servidor extra, custo zero.

---

## 4. Fontes de Verdade por Canal e Política de Integridade

| Canal | Destino | Cadência / Regra | Fonte de verdade na Fase 1 | Fora de escopo / Proibições |
|---|---|---|---|---|
| **TikTok — Como Funciona por Dentro** | `@dentroem3d` | 1 vídeo/dia às 19h (`America/Sao_Paulo`). Leva v3 `#21–#30` (24/12/2026 a 02/01/2027). Selo de IA apenas na plataforma TikTok, nunca queimado no vídeo/capa. Sem repetir conteúdo. | Registro da rotina de produção/agendamento TikTok. | Sem reuso de áudio/vídeo de terceiros. |
| **Instagram** | `@futureaihub1` | 1 post/dia às 19h (`America/Sao_Paulo`). Teste aprovado 27/12/2026 a 02/01/2027 com proporção **2 reels : 1 carrossel**. | Registro da rotina de produção/agendamento Instagram. | `@lucasperazzini` **NUNCA** é destino. |
| **YouTube — Horizonte Secreto + Código Mental** | Canais Horizonte Secreto + Código Mental | Semana 28/12/2026 a 03/01/2027 com 10/10 programados pelo programa próprio no PC do Lucas (`C:\Users\Lucas\Documents\CANAL`). | Log/resumo exportado pelo programa no PC do Lucas. | `Chronik der Stille` desligado (não apagar nada, fora da esteira). **Nunca inventar dias/horários** quando o log não os fornecer. |
| **Outros projetos** | "Mas É Verdade" e "A Herança da Capivara" | — | — | **Fora da Fase 0** — nada publicado, agendado ou exibido como ativo. |

### 4.1 Tratamento de fonte desatualizada e campos ausentes
- **SLA de frescor padrão (configurável):** **`30 horas`** (alterado de `12h` na Fase 0.1 porque as rotinas diárias rodam por volta das `19h`; às `9h` da manhã seguinte a fonte já tem `~14h`, e um SLA de `12h` geraria alarme falso todo dia). Na Fase 0, a fixture permite testar visualmente o estado desatualizado.
- **Quando `referenceNow - sourceUpdatedAt > maxAgeMs`:** a tela exibe faixa âmbar explícita:  
  `Fonte desatualizada desde <DD/MM/AAAA HH:mm>` — nunca mascara dado velho como atual.
- **Quando um campo não tem fonte (`null` / `undefined` / `""`):** a tela exibe **`—`**, nunca `0` fictício nem data inventada.
- **Onde o processo é manual (Antigravity / Codex / Lucas):** o cartão exibe explicitamente `"aguardando Antigravity"`, `"aguardando Codex"` ou `"aguardando Lucas"`.
- **Agenda de 7 dias — detecção de duplicidade:** se dois canais diferentes tiverem o mesmo tema normalizado no mesmo dia, a agenda exibe um selo de alerta (`⚠ Tema repetido no mesmo dia`) sem ocultar os itens.

---

## 5. Checklist de Conferência de 3 Dias (Critério de Saída da Fase 0)

Antes de autorizar a Fase 1 (migrations e escrita somente-status das rotinas), o Lucas e o Muse conferem por **3 dias consecutivos** se o estado exibido no painel bate 100% com a realidade de cada canal.

| Dia | Data | Canal | Reserva na tela (posts / garantido até) | Reserva real no canal | Agenda na tela (dia/hora) | Agenda real no canal | Bateu? (S/N) | Divergência encontrada | Causa raiz / Ação corretiva |
|---|---|---|---|---|---|---|---|---|---|
| Dia 1 | `___/___/202_` | TikTok `@dentroem3d` | | | | | | | |
| Dia 1 | `___/___/202_` | Instagram `@futureaihub1` | | | | | | | |
| Dia 1 | `___/___/202_` | YouTube Horizonte + Código | | | | | | | |
| Dia 2 | `___/___/202_` | TikTok `@dentroem3d` | | | | | | | |
| Dia 2 | `___/___/202_` | Instagram `@futureaihub1` | | | | | | | |
| Dia 2 | `___/___/202_` | YouTube Horizonte + Código | | | | | | | |
| Dia 3 | `___/___/202_` | TikTok `@dentroem3d` | | | | | | | |
| Dia 3 | `___/___/202_` | Instagram `@futureaihub1` | | | | | | | |
| Dia 3 | `___/___/202_` | YouTube Horizonte + Código | | | | | | | |

**Critério de saída da Fase 0:**
1. 3 dias consecutivos com `Bateu = S` em todos os canais ativos (ou divergência 100% explicada e corrigida no contrato).
2. Revisão formal do Muse sobre o contrato de tabelas/RLS da Seção 3.
3. Aprovação explícita do Lucas para abrir a Fase 1.
