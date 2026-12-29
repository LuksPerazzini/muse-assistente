# Casa dos Canais — Mapeamento `etapa → status` e Arquitetura (Fatia Casa-1)

> **Status:** Fatia Casa-1 (somente leitura sobre o snapshot da Fatia 1C no staging; produção intocada).  
> **Regra de honestidade visual:** Sem evento real recente ou `em_curso=true`, nenhum agente finge trabalho. `blocked` só é exibido se houver sinal real (nunca inventado).

---

## 1. Compartilhamento de Polling no Processo `main`

- `LivePipelineReadAdapter` ([live-adapter.js](file:///c:/Users/lucasp/Projetos/muse-avatar-floating/lib/pipeline/live-adapter.js)) mantém um `Set` de assinantes e **um único `setInterval` de 30s**.
- Quando **Painel-esteira** (`--pipeline-live`) e **Casa dos Canais** (`--casa-live`) estão abertos juntos, ambos recebem o mesmo snapshot por IPC (`pipeline:update` e `casa:update`) com **apenas 1 requisição HTTP a cada 30s**.
- Quando a última janela fecha, o último `unsubscribe()` zera o `Set` e interrompe o polling imediatamente.
- O renderer da Casa (`casa.html`) mantém `CSP connect-src 'none'`, `sandbox: true`, `contextIsolation: true` e nunca vê token ou URL.

---

## 2. Mapeamento `etapa → status` (derivado em `lib/casa/model.js`)

| Etapa no snapshot (`pipeline_items.etapa`) | Condição | Status derivado | Visual na Casa |
|---|---|---|---|
| `ideia`, `roteiro`, `audio`, `montagem`, `revisao` | `em_curso === true` | `working` | Agente no cômodo do canal, monitor aceso, animação de digitação, balão de tarefa |
| `ideia`, `roteiro`, `audio`, `montagem`, `revisao` | `em_curso === false` | `idle` | Agente descansa na copa/lounge (não finge trabalho); inspetor mostra item aguardando |
| `aprovacao_lucas` | qualquer | `awaiting-approval` | Agente no cômodo com **mão levantada (`✋`)**, balão âmbar `!` e cartão em **"Precisa de você"** |
| `agendado` | sem item em curso/aprovação | `idle` | Sem fingir produção; contagem de reserva aparece no Cofre e no inspetor do cômodo |
| `publicado` | publicado há `<= 2h` e sem item ativo | `done` | Balão verde de concluído recente; após `2h` volta para `idle` |
| *(sem item ativo / fora da esteira)* | — | `idle` | Descansando na Copa, Lounge ou espaço próprio |
| *(expediente fechado)* | toggle local | `off-duty` | Salas apagadas, monitores desligados, equipe fora de expediente |
| `blocked` | **somente com sinal real** | `blocked` | Não inventado nesta fatia (a tabela `pipeline_items` ainda não possui campo de erro/bloqueio) |

---

## 3. Equipe e Cômodos Mapeados

- **Hub Central:** `Muse` (Gerente de Operações — `awaiting-approval` quando há itens para o Lucas; `working` quando há itens `em_curso`; senão `idle`).
- **Estúdio TikTok (`@dentroem3d`):** `Nina` (`ideia`/`roteiro`) e `Bento` (`audio`/`montagem`/`revisao`/`aprovacao_lucas`/`publicado`).
- **Biblioteca YouTube (Horizonte + Código):** `Helena` (`ideia`/`roteiro`), `Caio` (`audio`/`montagem`) e `Greta` (`revisao`/`aprovacao_lucas`/`publicado`).
- **Quarto Instagram (`@futureaihub1`):** `Sofia` (todas as etapas do canal).
- **Escritório Esteira:** `Ivo` (sincronização quando há evento recente `<= 30 min`) e `Lívia` (`revisao` com `em_curso=true`).
- **Cofre:** `Vera` (monitora `minimumReserve`; sinaliza atenção se `< 3 dias`).
- **Jardim Capivara (`Capitu`) e Garagem Labs (`Enzo`, `Yuri`, `Téo`):** `idle` honesto nesta fatia (fora da esteira ativa).
- **Áreas comuns:** `Recepção`, `Copa` e `Lounge`.
