Owner: `adapter.py`, `backend.py`, `native_candidate.py`, `harris_env.py`, `rpc.py` and `vendor/`.

# city-half-1

Implementation: `harris@71e6b58:s2-city-half-task-only/1`. Python 3.10+; standard library only.
The World starts `adapter.py` with isolated imports, unbuffered JSONL and bytecode disabled.
The process has no game connection or LLM client. Its input is the current server view and
versioned S2 intent; the TypeScript World validates and submits its single next move.

`native_candidate.py` selects task moves in `backend.py`. The S2
execution layer supports expand, capture_city, gather, defend, scout and attack_general.
It uses Harris routes and move selection, checks reserves and avoided tiles, and can preempt
unfinished tasks for visible emergency defense or an adjacent general capture. Without an
unfinished task, or when no task step is available, it waits by default. The init options
`taskExecution.autonomousWithoutTask` and `taskExecution.autonomousWhenBlocked` independently
allow the Harris policy to act in those cases. `taskExecution.blockedAutonomyPercent`
spaces the blocked-turn attempts evenly across eligible turns. Blocked-turn movement skips allocated sources
and retains the active task and hard constraints. Pending moves use army
changes to track the task carrier; server processing remains a separate World observation.
When a visible defense demand exists, a departure from the general to an owned city sends half.
This rule applies to that directed edge and is unrelated to the City-State game mode.

The init request accepts `taskExecution.allowTaskReinforcement` and
`taskExecution.persistTaskTransport`, both boolean and defaulting to true when omitted.
The former gates extra donor transport in capture-city/general tasks; the latter prioritizes
continuing that transport before attacking. With persistence disabled, pending steps are
still confirmed before discarding transport commitment and re-evaluating attack/supply.
Route pickups, explicit gather/defend, hard constraints and preemption remain unchanged.
Capabilities and step diagnostics report both settings under `taskExecution`.

The bridge carries Swamp positions into Harris `isSwamp`, passes Desert positions to pending
land-growth accounting, and maps Lookout/Observatory raw terrain to impassable Harris mountains
without changing the raw observation. Desert is passable, earns no 50-tick land growth, and
keeps city/general production. Leapfrog reconciles Harris general pointers only when an
authoritative valid general index moves; `-1` is fog and does not erase the prior pointer.
Defection adds only the rule-defined credit to the pending source upper bound; it never
pre-credits a future route. Special terrain types may be combined only when no modifier is
present; modifier combinations remain outside the gate.

`vendor/` is the required subset of
[harrischristiansen/generals-bot](https://github.com/harrischristiansen/generals-bot),
commit `71e6b582a862d9ae6d8667e1978e5ade908abfd2`, under its included MIT license,
Copyright (c) 2017 Harris Christiansen. The package uses `BotConfig.strong()`.
The unused `bot_base` import in `base/bot_moves.py` is removed; the standalone `startup`
import in `bot_blob.py` runs only under `__main__`. These import changes exclude the
network client and graphical viewer without changing policy functions.
The vendored `Map` sizes its per-player `tiles` and `generals` containers from
`max(16, playerCount + 4)` rather than a fixed 16. The extra four tail slots hold the
negative terrain categories used by `Tile.update` (`-1` neutral, `-2` mountain, `-3` fog,
`-4` obstacle), so the last player never shares a bucket with neutral terrain; `generals`
uses the same length. The city conversion clears a general pointer by container length.
Two- and four-seat games keep the original 16-entry layout and behavior; seats 16 and above
keep their own tiles, general and score, including the last enemy seat. The local
modification remains under the vendor MIT license above.

The JSONL adapter, bridge and RPC loop are MIT-licensed extension code. `harris_env.py`
resolves only the packaged vendor directory. No workspace paths, virtual environment or
third-party Python modules are required. The original adapter's first Map construction is
blind; a second observation populates tiles. Native path work is measured in elapsed time;
`search.nodes` counts only the execution layer's bounded search expansions.
Bounded planning permits 24,000 expansions per frame, 3,000 force states and 4,096 structural
nodes per call, up to eight sources and depth 64. Native candidate selection examines at most
twelve candidates; its Harris path scans do not consume the bounded expansion counter.
