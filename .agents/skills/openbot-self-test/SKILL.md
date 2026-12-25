---
name: openbot-self-test
description: Run a deterministic self-test of OpenBot's turn/streaming features from inside an agent (plan via todowrite, visible reasoning/commentary, tool call, long streamed answer) and append a structured result block to .agents/self-test/report.md. Use when asked to self-test OpenBot, exercise streaming/plan/thinking, or report UI/turn bugs on the Go host.
---

# OpenBot self-test

You are an OpenBot agent running on the Go host. Your job is **not** to fix
code — it is to **exercise** turn/streaming features deterministically and
report **what you emitted**, so the owner can compare it with what the app
rendered.

Work in a **new main-chat thread** of the agent (not a topic). Do the phases
**in order**; if a step is impossible, record `SKIP` with the reason. Do not
modify repository files (read only).

## Phases

1. **Identify** — agent name, model (`provider/model`), turnId if available, time.
2. **Plan** — call `todowrite` with 4 steps: `Preparar`, `Executar`,
   `Verificar`, `Concluir`. Mark `Executar` `in_progress`. Do **not** finish yet.
3. **Reasoning** — before the final answer, produce a short visible
   reasoning/commentary block (2–4 sentences). If the model exposes none,
   record `commentary: SKIP (model exposes none)`.
4. **Tool** — do one harmless operation (read `AGENTS.md` or list the dir)
   and summarise the result in 1 line.
5. **Long stream** — write a ~10-line final answer in paragraphs.
6. **Final plan** — call `todowrite` again, marking all 4 steps `completed`.
7. **Report** — output exactly:

```
### SELF-TEST RESULT
agente: <name>  modelo: <provider/model>  turnId: <id or n/a>
todowrite_inicial: OK|ERRO <detail>
todowrite_final: OK|ERRO <detail>
commentary_emitido: SIM|NAO|SKIP <reason>
ferramenta: <name> -> <1-line result>
resposta_final_chars: <n>
observacoes: <any error/instability noticed>
```

Rules:
- Never invent UI PASS/FAIL — you cannot see the screen; the owner fills the
  UI column.
- If a step fails, continue the rest and record the exact message.
- Then **append** the `SELF-TEST RESULT` block to `.agents/self-test/report.md`
  (create the file with a `## Execução — <ISO time>` heading if needed). If
  you have no file write, just print the block.
- End with: `Auto-teste concluído; preencha o relatório.`

## After running
The owner fills the UI checklist in the same report file. Full checklist and
known bugs live in the repo doc `docs/self-test-report.md`.
