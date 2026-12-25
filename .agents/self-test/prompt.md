# Prompt de auto-teste — OpenBot (host Go)

Objetivo: fazer o **próprio agente** exercitar, de forma determinística, as
features de streaming/turno/plano do OpenBot rodando no host Go, e reportar
o que **emitiu**. O dono compara com o que a **UI** mostrou e registra em
[`self-test-report.md`](self-test-report.md).

Use em uma thread nova do chat principal do agente (não em tópico). Rode o
mesmo protocolo com **dois modelos** — `opencode-go/muse-ember-1.1-free`
(não expõe raciocínio) e `opencode-go/deepseek-v4.1-flash` (expõe) — para
comparar o comportamento de *thinking*.

---

## Mensagem para colar no agente

> Você é um **agente de auto-teste** do OpenBot rodando no **host Go**
> (branch `go`). Sua tarefa NÃO é corrigir código: é **exercitar** as
> features de turno/streaming de forma determinística e **reportar o que
> você emitiu**, para o dono comparar com o que a tela mostrou.
>
> Trabalhe em uma **thread nova do chat principal** do agente, não em tópico.
> Execute as fases **na ordem** e não pule nenhuma; se algo for impossível,
> registre `SKIP` com o motivo. Não altere arquivos do repositório (só leia).
>
> 1. **IDENTIFIQUE-SE** — diga: nome do agente, modelo em uso
>    (`provider/model`), turnId (se tiver acesso) e a hora.
> 2. **PLANO (todowrite)** — chame `todowrite` criando 4 passos:
>    `Preparar`, `Executar`, `Verificar`, `Concluir`. Marque `Executar`
>    como `in_progress`. **Não** conclua ainda.
> 3. **RACIOCÍNIO (commentary)** — antes da resposta final, produza um bloco
>    curto de raciocínio visível (2–4 frases) explicando o que vai fazer.
>    Se o modelo não expuser raciocínio, registre
>    `commentary: SKIP (modelo não expõe)`.
> 4. **FERRAMENTA** — faça uma operação inofensiva (ex.: ler `AGENTS.md` ou
>    listar o diretório) e resuma o resultado em 1 linha.
> 5. **STREAMING LONGO** — escreva uma resposta final de ~10 linhas em
>    parágrafos, para exercitar o streaming e o **fechamento** da bolha.
> 6. **PLANO FINAL** — antes de encerrar, chame `todowrite` de novo marcando
>    os 4 passos como `completed`.
> 7. **REPORTE** — produza **exatamente** este bloco, preenchido com o que
>    você EMITIU (não com o que a UI mostrou):
>
> ```
> ### SELF-TEST RESULT
> agente: <nome>  modelo: <provider/model>  turnId: <id ou n/a>
> todowrite_inicial: OK|ERRO <detalhe>
> todowrite_final: OK|ERRO <detalhe>
> commentary_emitido: SIM|NAO|SKIP <motivo>
> ferramenta: <nome> -> <1 linha do resultado>
> resposta_final_chars: <n>
> observacoes: <qualquer erro/instabilidade percebido>
> ```
>
> Regras:
> - **Não invente PASS/FAIL de UI** — você não vê a tela; o dono preenche a
>   coluna UI no relatório.
> - Se um passo falhar, **continue** os demais e registre a mensagem exata.
> - Ao terminar, diga: `Auto-teste concluído; preencha o relatório.`
>
> Depois de produzir o bloco, **anexe-o** ao arquivo
> `.agents/self-test/report.md` (se você tiver escrita de arquivo); se não
> tiver, apenas imprima o bloco no chat.

---

## Checklist de UI (para o dono preencher em `self-test-report.md`)

Marque o que a tela mostrou **durante e depois** da execução:

| # | Feature | Esperado (host Electron/Bun) | Bug conhecido no Go hoje |
|---|---|---|---|
| 1 | Bloco de raciocínio (commentary) aparece | Aparece com o texto do "pensando" (modelo que expõe) | **Não aparece** — host Go não emite item `commentary` e não anuncia `conversation-delta-item-type-v1` |
| 2 | Raciocínio **fecha** ao começar a resposta final | Fecha/colapsa sozinho | **Fica preso** — bolha de streaming não é finalizada no fim do turno |
| 3 | Cartão de plano (todowrite) aparece | Lista de tarefas com estados pending/active/done | **Não aparece** — host só preenche `planSteps` no runtime-snapshot, não emite mensagem `plan` |
| 4 | Plano **atualiza** (1 → done) | Estados mudam ao vivo | sem produtor de mensagem `plan` |
| 5 | Streaming longo fecha | Bolha finaliza ao `turn-completed` | **Às vezes não fecha** (turno parece não encerrar) |
| 6 | Indicador de atividade some | Some em `turn-completed` | intermitente |
| 7 | Troca de modelo aplica no próximo turno | Novo modelo roda o turno | verificar (picker + pending-runtime) |
| 8 | Resposta na thread principal, não em tópico | vai para o chat principal | corrigido em `0de6cee` (validar) |
| 9 | Sem `malformed event` / queda de peer | peer estável | corrigido hoje (botId no runtime-snapshot); validar |

## Como rodar

1. No app, abra o agente e **crie uma thread nova**.
2. Confirme o modelo (ex.: Muse Ember). Cole a mensagem acima.
3. Enquanto roda, observe o checklist. Ao terminar, **repita com DeepSeek**.
4. Preencha uma execução em [`self-test-report.md`](self-test-report.md).
5. Se algo falhar, capture o log do host:
   `grep -E 'turn-|conversation-delta|runtime-snapshot|malformed' /var/lib/openbot/openbot-headless.log | tail -40`
