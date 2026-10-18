# /rag-subagent METHOD benchmark — REPORT

- generated: 2026-10-18T23:45:35.812Z
- questions used: 10 in-topic (corpus !== "unrelated") from tests/ab2/questions.json:
  fedoo_rectangle_mesh, fedoo_stresseq_nlgeom, ansys_nlgeom_cmd, ansys_fkn_contact, fedoo_modelingspace, ansys_large_deflection, ansys_contact, fedoo_plasticity, fedoo_weakform_mesh, ansys_transient
- methods (RAG_PROFILES, config.ts): `okf-wiki` (Okf wiki - bundle TF-IDF pipe [78% · 1.7m · 65k]), `okf-agent` (Okf agent - router: wiki first + grep fallback [78%/99% · 1.7m/4.1m · 65k/120k]), `all-grep-full` (All greps full - no cap, completeness first [99% · 4.1m · 120k]), `grep-vector` (Grep + rag vector - hybrid DB search [88% · 2.6m · 98k])
- **⚠️⚠️ MODELS DIFFER ACROSS METHODS — timing/token comparability CAVEAT**: `recorded model strings: okf-wiki ⇒ `alan/mimo-v26-flash-mopd`/`alan/qwen-3.8-27b`; okf-agent ⇒ `alan/mimo-v26-flash-mopd`/`alan/qwen-3.8-27b`; all-grep-full ⇒ `alan/qwen-3.8-27b`; grep-vector ⇒ `alan/qwen-3.8-27b``
  The methods did NOT resolve the same model — token counts and wall times are NOT apples-to-apples; re-run the sweep under one model before ranking.

## Process catalog

- `all-grep-full` — THE REFERENCE ROW: the same all-grep corpus researcher driven by a completeness-first annex commanding whole-file reads and exhaustion of every bearing fact with verbatim decisive lines — the intended path to completeness ≈ 1 and the benchmark's ceiling anchor. Budget 600 s in the benchmark (production: the hook's 900 s timeout).
- `okf-wiki` — same parent plan + deterministic parent-side TF-IDF shortlist (top-10 concept files embedded in the prompt); 4-stage funnel (map index.md → read WHOLE shortlists → grep gaps → one-hop link expansion) with trust rules (verified preferred, stale flagged, BOTH sides of conflicts under ## Conflicts, trash never cited); payload uncapped since 2026-10-18, cite requires the decisive verbatim line.
- `okf-agent` — ROUTER (current DEFAULT): okf plan matched → runs the WIKI pipe FIRST (the same TF-IDF shortlist + 4-stage funnel as okf-wiki — user decision 2026-10-18); else quick-probes tracked resources and relays ONE answer from a grep-all-rag research child; payload uncapped.
- `grep-vector` — the corpus researcher WITH the semantic index: alongside exact grep/read it wields rag_query (hybrid BM25+vector search over C:\Users\connessn\.pi\rag — returns chunks with file, line range, bm25/vector/hybrid scores, preview; budget 8 calls/run) and rag_expand (pull a hit's surrounding context; 8 calls/run), following semantic recall → context expansion → file verification; payload cap removed globally (2026-10-18) like every method.

## Main table

| # | method          | relevance (completeness) | tokens (in+out) | full time | timeouts |
|---|-----------------|--------------------------|-----------------|-----------|----------|
| 1 | `okf-agent`     | 0.69 (10/10)             | 48k             | 1.7m      | 0        |
| 2 | `okf-wiki`      | 0.78 (10/10)             | 68k             | 1.7m      | 0        |
| 3 | `grep-vector`   | 0.88 (10/10)             | 98k             | 2.6m      | 0        |
| 4 | `all-grep-full` | 0.99 (10/10)             | 120k            | 4.1m      | 0        |

## Methodology & metrics

- METHODOLOGY (v2 run cell): the direct spawn mirrors the production spawn options 1:1 — every run cell spawns through spawnRagSubagent with the exact options of runSubprocessOkfOnly (subprocessOkf.ts L792+) / runSubprocessGrep (subprocessGrep.ts L755+): planOkfRun void edge without spawning, buildOkfFreshnessHeader + the SAME per-variant system-prompt builders (okf-wiki shortlist pre-pass), buildOkfTask/buildGrepTask bodies, capOkfPayload budget, the production stall formula min(120_000, max(45_000, floor(timeoutMs/4))), timeout 300_000 ms (600_000 ms for the `all-grep-full` reference cell, whose threads-through variant re-renders the G prompt via buildGrepSystemPrompt(trackedPaths, variant) — cap lifted + completeness annex, stall stays the same formula → 120_000 ms; production: the hook's 900 s timeout), and resolveGrepModel(ragModel)+config.ragThinkingLevel model/thinking resolution. The ONLY intentional deviation: the harness records the FULL RagSubagentRun (model/stopReason/errorMessage/exitCode/stderr/tokens) instead of the production wrapper's SmokeRunResult — the SmokeRunResult narrowing is the v1 blind spot (it stripped every diagnosable field, which is how sweep v1 shipped 37/49 "empty answer"/silent-timeout records with zero state to read).
- metric definitions (exact):
  - **completeness** = blind judged fraction: per judged question, mean over keyFacts of (1 = fact present / 0.5 = partial / 0 = absent), divided by the keyFact count; the method score = mean over judged questions. Higher = better. Un-judged questions are excluded (n judged shown per method). The main table's relevance cell shows `mean (n-with-a-score / total judged qids)` — e.g. `0.97 (9/9)` — so a stale-or-thin mean is visible at a glance.
  - **tokens** = mean(tokensIn + tokensOut) over the LAST attempt of each cell (retry spend excluded — earlier attempts are not counted; failed/void last attempts INCLUDED — those tokens were still spent). Mean-in and mean-out shown separately. Lower = better.
  - **time** = runner wall clock ms (run.wallMs — v2 rows: the full RagSubagentRun; v1 rows: SmokeRunResult.wallMs): mean over the LAST attempt of each cell (retry spend excluded); median also shown below. Lower = better.
  - **NOTE** — tokens/time means use the LAST attempt per cell (retry spend excluded): a cell's retried attempts never double-count; their spend is surfaced by the attempt histogram below. The judged matrix reports the raw last value; failed/void last attempts stay IN the mean — those tokens were still spent.
  - **ranks**: 1 = best, per metric (completeness desc, tokens asc, time asc); exact ties share the average of their positions.
  - **composite** = mean of the 3 metric ranks (equal weight); ties broken by higher completeness.

## Ranking detail (ranks, composites, medians & coverage)

| method          | completeness | rank | tokens mean (in+out)  | rank | time mean ms | rank | composite rank | payload kB mean |
|-----------------|--------------|------|-----------------------|------|--------------|------|----------------|-----------------|
| `okf-wiki`      | 0.78         | 3    | 67545 (63021+4524)    | 2    | 102198       | 2    | 2              | 9.2             |
| `okf-agent`     | 0.69         | 4    | 47856 (43982+3874)    | 1    | 101732       | 1    | 1              | 8.1             |
| `all-grep-full` | 0.99         | 1    | 119509 (109178+10331) | 4    | 244375       | 4    | 4              | 22.3            |
| `grep-vector`   | 0.88         | 2    | 97890 (91229+6661)    | 3    | 154050       | 3    | 3              | 14.7            |

Medians, coverage & splits:

| method          | time median ms | runs recorded | judged questions | mean payload bytes |
|-----------------|----------------|---------------|------------------|--------------------|
| `okf-wiki`      | 94581          | 10/10         | 10/10            | 9461               |
| `okf-agent`     | 90393          | 10/10         | 10/10            | 8276               |
| `all-grep-full` | 221564         | 10/10         | 10/10            | 22807              |
| `grep-vector`   | 144902         | 10/10         | 10/10            | 15088              |

## Per-question matrix

Cell = **completeness | tokens (in+out) | wall time** per (method, question); `—` = no recorded run / not judged.

| method          | fedoo_rectangle_mesh | fedoo_stresseq_nlgeom | ansys_nlgeom_cmd  | ansys_fkn_contact  | fedoo_modelingspace | ansys_large_deflection | ansys_contact      | fedoo_plasticity   | fedoo_weakform_mesh | ansys_transient    |
|-----------------|----------------------|-----------------------|-------------------|--------------------|---------------------|------------------------|--------------------|--------------------|---------------------|--------------------|
| `okf-wiki`      | 0.75 | 52k | 14.3s   | 1.00 | 45k | 57.4s    | 0.38 | 27k | 1.2m | 0.75 | 70k | 1.6m  | 1.00 | 78k | 1.6m   | 1.00 | 98k | 3.0m      | 0.50 | 149k | 3.0m | 1.00 | 44k | 2.6m  | 0.92 | 32k | 55.8s  | 0.50 | 80k | 2.0m  |
| `okf-agent`     | 0.88 | 84k | 23.3s   | 0.63 | 24k | 52.4s    | 0.25 | 32k | 1.4m | 0.88 | 44k | 1.4m  | 0.63 | 42k | 1.2m   | 0.92 | 79k | 3.1m      | 0.42 | 37k | 2.4m  | 1.00 | 46k | 2.2m  | 0.75 | 15k | 1.6m   | 0.58 | 78k | 2.3m  |
| `all-grep-full` | 1.00 | 121k | 2.9m   | 1.00 | 91k | 3.1m     | 1.00 | 85k | 1.9m | 1.00 | 105k | 3.2m | 1.00 | 75k | 3.0m   | 1.00 | 123k | 5.8m     | 1.00 | 149k | 5.1m | 1.00 | 167k | 5.3m | 0.92 | 96k | 4.2m   | 1.00 | 183k | 6.2m |
| `grep-vector`   | 0.75 | 61k | 42.4s   | 1.00 | 88k | 1.8m     | 0.13 | 60k | 2.4m | 1.00 | 63k | 1.4m  | 1.00 | 57k | 2.7m   | 0.92 | 151k | 3.2m     | 1.00 | 127k | 4.5m | 1.00 | 90k | 2.2m  | 1.00 | 122k | 2.4m  | 1.00 | 160k | 4.4m |

## Hypothesis verdict

- question: **is full-grep (all-grep) the MOST EXTENSIVE method?** (extensive = worse/higher on tokens AND time)
- verdict: **NO** — the most extensive method here is **all-grep-full**
- for reference — extensiveness scores: okf-wiki=2, okf-agent=1, all-grep-full=4, grep-vector=3

## Void / unrelated rows

- none — no run hit the void / "nothing to inject" edge (no in-topic question was judged unrelated by a method).

Non-ok runs (failures, 24 — excluded from "void" but their tokens/time ARE in the aggregates):

- `okf-wiki` / ansys_nlgeom_cmd: timedOut=false note="empty answer"
- `okf-wiki` / ansys_fkn_contact: timedOut=false note="empty answer"
- `okf-wiki` / ansys_contact: timedOut=false note="empty answer"
- `okf-wiki` / fedoo_plasticity: timedOut=false note="empty answer"
- `okf-wiki` / fedoo_weakform_mesh: timedOut=false note="empty answer"
- `okf-wiki` / ansys_transient: timedOut=false note="empty answer"
- `okf-wiki` / ansys_fkn_contact: timedOut=true note="timeout after 300000 ms"
- `all-grep-full` / ansys_contact: timedOut=true note="timeout after 600000 ms"
- `all-grep-full` / ansys_contact: timedOut=true note="timeout after 600000 ms"
- `all-grep-full` / ansys_transient: timedOut=false note="empty answer"
- `all-grep-full` / ansys_transient: timedOut=false note="empty answer"
- `okf-wiki` / fedoo_modelingspace: timedOut=false note="empty answer"
- `okf-wiki` / ansys_contact: timedOut=false note="empty answer"
- `okf-agent` / ansys_fkn_contact: timedOut=false note="empty answer"
- `okf-agent` / ansys_transient: timedOut=false note="Request timed out."
- `okf-agent` / ansys_transient: timedOut=false note="Request timed out."
- `grep-vector` / ansys_contact: timedOut=true note="timeout after 300000 ms"
- `grep-vector` / ansys_contact: timedOut=true note="timeout after 300000 ms"
- `grep-vector` / ansys_transient: timedOut=true note="timeout after 300000 ms"
- `all-grep-full` / fedoo_weakform_mesh: timedOut=false note="500 Internal Server Error"
- `grep-vector` / ansys_contact: timedOut=true note="timeout after 300000 ms"
- `grep-vector` / ansys_contact: timedOut=true note="timeout after 300000 ms"
- `grep-vector` / ansys_contact: timedOut=true note="timeout after 300000 ms"
- `grep-vector` / ansys_contact: timedOut=true note="timeout after 300000 ms"

## Attempt & failure statistics

- **attempts used** = every results.jsonl line for the method (v1 lines count as 1 attempt each; report reads the LAST attempt per cell for all metrics above).

- **fail buckets** classify the LATEST attempt per cell only — `timeout` = hard timeout, `empty` = agentEnd with an empty final message ("empty answer"), `stall` = silence watchdog kill, `harness-error` = harness try/catch; ok/void cells never bucket.

| method          | cells | cells w/ run | attempts used | mean/cell | max/cell | timeout | empty | stall | harness-error |
|-----------------|-------|--------------|---------------|-----------|----------|---------|-------|-------|---------------|
| `okf-wiki`      | 10    | 10           | 30            | 3.00      | 4        | 0       | 0     | 0     | 0             |
| `okf-agent`     | 10    | 10           | 24            | 2.40      | 4        | 0       | 0     | 0     | 0             |
| `all-grep-full` | 10    | 10           | 25            | 2.50      | 4        | 0       | 0     | 0     | 0             |
| `grep-vector`   | 10    | 10           | 34            | 3.40      | 9        | 0       | 0     | 0     | 0             |

## Raw files

- C:\Users\connessn\.pi\agent\extensions\pi-local-rag\tests\ab2\method-scores\results.jsonl  (run phase — append-only JSONL, 245 line(s))
- C:\Users\connessn\.pi\agent\extensions\pi-local-rag\tests\ab2\method-scores\judge.jsonl  (judge phase — 38 line(s))
- C:\Users\connessn\.pi\agent\extensions\pi-local-rag\tests\ab2\method-scores\payloads  (80 payload file(s))
- C:\Users\connessn\.pi\agent\extensions\pi-local-rag\tests\ab2\method-scores\REPORT.md  (this report)
- C:\Users\connessn\.pi\agent\extensions\pi-local-rag\tests\ab2\score-methods.mjs  (harness)
- C:\Users\connessn\.pi\agent\extensions\pi-local-rag\tests\ab2\questions.json  (suite)

_Generated by tests/ab2/score-methods.mjs — report phase._
