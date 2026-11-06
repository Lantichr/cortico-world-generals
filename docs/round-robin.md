Owner: `scripts/eval-round-robin.ts`, `scripts/llm-suite/round-robin.ts` and `scripts/llm-suite/fallback-model.ts`.

# Seven-configuration 1v1 round robin

The roster contains task-only city-half with low/none LLM S2, original city-half with low/none
LLM S2, original city-half without S2, old S1 and new S1. There are 63 games: 21 pairs,
three games per pair. Every entry plays eighteen games, nine in each seat.

The three rounds share open, corridor and city-rich symmetric 15×15 maps across all pairs.
The first two rounds reverse seats; the third uses cyclic orientation to balance total seats.
The referee is the independent FfaArena with rotating initiative, without network queues,
AFK or official dependency resolution. A cutoff is unfinished, not a draw or loss.

Original city-half is loaded from an isolated checkout at cb450ea; it preserves autonomous
fallback. Current task-only city-half uses the current executor. Old/new S1 snapshots are
verified before use, at 22c9f9b/45d5572. Pure TypeScript S1s use 50ms/4000 nodes. City-half
keeps its packaged fixed search limits. Each match creates fresh policy instances.

Both players have separate observations, intent controllers, tool continuations, request
budgets and conversation IDs. LLM players receive the complete prompt matching their
executor contract; mechanics and strategy content use the previously frozen full prompts.
Pure S1 receives no model calls or preloaded intent. Matches containing an LLM advance at
the configured wall-clock tick while both S2s may think concurrently. Pure S1 matches run
without wall-clock waiting; their policies remain turn-based.

Go uses deepseek-v4.1-flash with explicit thinking enabled/low or disabled/none. After
an actual primary HTTP 429, a shared persistent provider state switches all later LLM
requests to the official endpoint using deepseek-flash, with the same effort semantics.
The failed request retries there once within its original deadline. Resume retains the
fallback state; it does not repeatedly test the exhausted Go quota. Both API keys are
required in process variables; neither is serialized. Every HTTP attempt, latency, switch
and provider-reported usage is archived. Provider segments must be considered when
interpreting strength differences; they cannot be treated as the same endpoint.

```sh
pnpm eval:round-robin --config examples/prompt-tournament-opencode-go.json \
  --original-root /local/cb450ea --task-prompt /local/task-full.txt \
  --city-prompt /local/original-full.txt --out scratch/round-robin
```

Use CORTICO_GENERALS_EVAL_OPENCODE_GO_API_KEY and CORTICO_GENERALS_EVAL_DEEPSEEK_API_KEY.
API secrets may be loaded from local ignored files or a local credential store. Models and
credentials belong to evaluation configuration, not to the game agent or Persona.

The manifest freezes prompts, map hashes, configuration, roster and policy source hashes.
Completed matches are atomic results, with a separate compressed event file per attempt.
summary.json updates after every game; status.json has a 30-second heartbeat. --resume
skips completed matches only when the frozen specification is identical. A running.lock
prevents simultaneous writers. SIGINT/SIGTERM preserves completed games; verify a killed
PID is gone before removing a stale lock. Authentication/invalid-request errors or a
fallback-provider 429 stop the series and preserve the interrupted attempt for diagnosis.
Timeouts and nonterminal model errors are counted within their games.

--scripted --fast --max-games 8 validates all backend connections without API traffic.
Smoke games and preflight API probes are excluded from the 63 canonical results.
