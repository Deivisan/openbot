# Relatório de auto-teste — OpenBot host Go

Arquivo de auditoria. **Uma seção por execução.** O agente preenche o bloco
`SELF-TEST RESULT` (o que ele emitiu); o dono preenche o **Checklist de UI**
(o que a tela mostrou). Prompt em [`self-test-prompt.md`](self-test-prompt.md).

> Regra: não promover um item a PASS sem ter visto a tela. "Emitido" ≠
> "renderizado".

## Ambiente de referência

- Host: `openbot-go-hostd 0.0.1-go-headless` (branch `go`), via
  `openbot-headless restart`.
- Aparelho: POCO X7 Pro (`DeiviCel`), Termux/Arch proot, split screen com
  OpenBot em primeiro plano.
- Log do host: `/var/lib/openbot/openbot-headless.log`.
- Modelos: `opencode-go/muse-ember-1.1-free` (sem raciocínio exposto) e
  `opencode-go/deepseek-v4.1-flash` (com raciocínio).

---

## Execuções

> Copie o bloco `SELF-TEST RESULT` do agente e o checklist de UI abaixo.

### Execução — _(preencher)_
- data/hora:
- agente:
- modelo:
- turnId:
- host commit/árvore:

**SELF-TEST RESULT (colar):**
```
(colar bloco do agente)
```

**Checklist de UI:**

| # | Feature | Esperado | Observado | Veredito |
|---|---|---|---|---|
| 1 | Bloco de raciocínio aparece | aparece (modelo que expõe) | | PASS/FAIL/SKIP |
| 2 | Raciocínio fecha na resposta final | fecha | | PASS/FAIL |
| 3 | Cartão de plano (todowrite) aparece | aparece | | PASS/FAIL |
| 4 | Plano atualiza ao vivo | atualiza | | PASS/FAIL |
| 5 | Streaming longo fecha | fecha | | PASS/FAIL |
| 6 | Indicador de atividade some | some | | PASS/FAIL |
| 7 | Troca de modelo aplica no próximo turno | aplica | | PASS/FAIL |
| 8 | Resposta na thread principal | chat principal | | PASS/FAIL |
| 9 | Sem `malformed event`/queda de peer | estável | | PASS/FAIL |

**Bugs/observações desta execução:**

- _(linha por bug: sintoma, passo, evidência — seq do evento / linha do log)_

---

## Bugs conhecidos (seed — orquestrador, 2026-12-09)

Documentados durante o debug do host Go. Servem de baseline para as execuções.

### K1 — Peer cai logo após o auth (runtime-snapshot malformado) — **CORRIGIDO**
- Sintoma: app mostra "desconectado"; log `malformed event`, peer cai em ~1 s
  em loop.
- Causa: snapshot de conexão (unicast, `runtime-snapshot-request`) saía com
  `latestMessages[].agentId`, e o validador v1 do app exige `botId` →
  `invalid` → queda.
- Correção: `teamapi.AgentEventsFinalProjectSnapshotForPeer` normaliza o
  payload por JSON antes de injetar `botId` (vale para unicast e broadcast).
  Deploy validado: 1 snapshot emitido, `remote_peers=1`, 0 `malformed`.
- Evidência: log `event-out seq=2 type=runtime-snapshot` passou a ter 8×
  `botId` (antes 0).

### K2 — Pensamento (commentary) não aparece e não fecha
- Sintoma: antes (host Electron/Bun + DeepSeek) aparecia o texto "pensando";
  no Go não aparece. Quando aparece algo, a seção não fecha após a resposta.
- Causa provável (a confirmar por execução): o host Go **não anuncia**
  `conversation-delta-item-type-v1` (ausente no dump) e o `thoughtSink`
  chama `Observe` **sem `itemType`** — o delta não é classificado como
  `commentary`. Sem item `commentary`, o app não monta o bloco de raciocínio.
  O fechamento depende de a mensagem de streaming ser finalizada por um
  evento `conversation`/refresh no `turn-completed`.
- Ref.: `go/internal/turns/turns.go` (thought sink) ·
  `go/internal/acp/client.go` (`agent_thought_chunk`) ·
  `packages/contracts/src/team-protocol/conversation-delta-item-type-v1.ts`.

### K3 — Lista de tarefas (todowrite/plan) não aparece
- Sintoma: no Electron/Bun o `todowrite` virava cartão de tarefas no chat; no
  Go não aparece.
- Causa: o Go só deriva `planSteps` para o runtime-snapshot
  (`agent-plan-steps-v1`), mas **não emite a mensagem de conversa
  `itemType:"plan"`** (`CONVERSATION_PLAN_ITEM_TYPE`, id `${turnId}:plan`)
  que o app renderiza em `chat-plan.tsx`.
- Ref.: `go/internal/turns/agent_events_final_producer.go`
  (`AgentEventsFinalPlanFromToolUpdate` só alimenta o tracker) ·
  `apps/mobile/src/features/chat/model/chat-messages.ts` (`projectPlan`).

### K4 — Turno "não encerra" / indicador não fecha
- Sintoma: "parei no turno do NetHunter; ele não tinha encerrado".
- Evidência: o host **emitiu** `turn-completed` (seq 155, `status:completed`,
  `stopReason:end_turn`) — ou seja, o turno encerrou no servidor; a UI
  continuou em "pensando". O último `runtime-snapshot` (seq 154) veio **com
  `activeTurns` preenchido** e não houve snapshot de limpeza depois.
- Hipóteses: (a) bolha de streaming não finalizada → revisar emissão de
  `conversation` no fim do turno; (b) ordem do `SetActiveTurn(nil)` x
  `NoteAgentEventsFinalTurnFinished` no `finishTurn`; (c) app depende do
  refresh pós-`turn-completed`.
- Ref.: `go/internal/turns/turns.go` (`finishTurn`) ·
  `apps/mobile/src/features/workspace/model/agent-activity.ts`
  (`conversation-delta`/`turn-completed`).

### K5 — `TestAnalyticsFinalRecordUsageDeltasAndDedupe` flaky por fuso (não-runtime)
- Sintoma: falha determinística depois das 21:00 -03.
- Causa: o teste estampa `now` (UTC = dia seguinte) e filtra um range fixo
  que termina em 09/12 UTC → `turns=0`. Bug do **teste**, não do escritor.
- Ref.: `go/internal/teamapi/agent_events_final_analytics_writer_test.go:154-169`.

## Execução — 2026-12-09T21:34-03:00 (Comandante Droid / deepseek-v4.1-flash)

- data/hora: 2026-12-09T21:34:09-03:00
- agente: Comandante Droid (Orquestrador principal)
- modelo: opencode-go/deepseek-v4.1-flash
- turnId: n/a (não exposto ao agente)
- host commit/árvore: 5221b9a222 (worktree /home/deivi/Projetos/openbot-0850)

**SELF-TEST RESULT:**
```
### SELF-TEST RESULT
agente: Comandante Droid (Orquestrador principal)  modelo: opencode-go/deepseek-v4.1-flash  turnId: n/a
todowrite_inicial: OK 4 passos criados; Executar in_progress
todowrite_final: OK 4/4 completed
commentary_emitido: SIM (bloco de 4 frases antes da resposta final)
ferramenta: shell (ls + git rev-parse) -> 49 entradas na raiz, HEAD 5221b9a222
resposta_final_chars: 1160
observacoes: turnId/turno real não expostos ao agente; sessão ses_da2adcc12ffeso9jFfBKuSz75I. Nenhum erro de ferramenta.
```

**Checklist de UI (preencher):** ver tabela do template acima.

**Bugs/observações desta execução:**

- _(linha por bug: sintoma, passo, evidência)_
