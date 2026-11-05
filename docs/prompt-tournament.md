Owner: `scripts/eval-prompts.ts`, `scripts/llm-suite/prompt-tournament.ts` and `scripts/llm-suite/runner.ts`.

# Prompt tournament

`pnpm eval:prompts` runs 96 standard 1v1 matches: twelve seeded maps, two seats and four
prompt profiles. The opponent is the verified hard snapshot (`6feaa73` with minimal FFA
adaptation at `22c9f9b`). Each map fixes its opponent budget: two seeds per family use
20ms/2000 nodes, two use 50ms/4000 nodes. Map families are open, corridor and city-rich.
Both seats use the same rotationally symmetric board, and prompt order rotates in a Latin square.

The learner uses task-only city-half-1. All profiles receive the same tools and masked facts,
and the same operator objective. P0 is an empty file and creates no system message; P1–P3
load their complete system text from files. Nothing is prepended by the tournament.

Supply a JSON mapping P0, P1, P2 and P3 to absolute UTF-8 text-file paths. The manifest
freezes their contents, model configuration, schedule, map hashes, opponent source manifest
and evaluation source hashes. API keys are read from the configured process variable.

```sh
node --env-file=/local/key.env --import tsx scripts/eval-prompts.ts \
  --config examples/prompt-tournament-opencode-go.json \
  --prompts /local/prompt-files.json --out scratch/prompt-tournament
```

Real matches use the configured wall-clock tick, including model response time. They run
serially, with one model request chain at a time. The example caps a game at 1200 turns,
128 model requests, a request at 120 seconds and a tool cycle at 180 seconds. Cutoff games
are unfinished; they are not losses or draws. A complete serial tournament can take hours.

Completed matches are written atomically to `results/`; `summary.json` and `status.json`
update after each game. `status.json` also receives a 30-second heartbeat. Each attempt
has compressed JSONL events including all model inputs, tool calls, both policies' decisions,
masked observations and referee settlements. Secret values are not part of these events.
The referee uses rotating initiative and does not implement official dependency resolution,
network queues or AFK adjudication; results measure this independent evaluator.

Add `--resume` with identical arguments to skip completed matches. Resume rejects changed
source, prompts, map, model or limits. A running lock prevents simultaneous writers. After
a forced process kill, verify that its recorded PID has exited before removing a stale lock.
HTTP 400/401/403/404/429 stops the tournament; the interrupted attempt remains diagnostic
and is rerun on resume. SIGINT/SIGTERM also preserves completed results. Timeout and other
model errors remain part of the match results.

`--scripted --fast --max-games 8` verifies the pipeline without API traffic; fast mode is
rejected for real models. Smoke results are separate tournaments and must not enter the ranking.
