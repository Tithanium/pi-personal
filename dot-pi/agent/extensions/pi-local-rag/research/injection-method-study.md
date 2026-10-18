# Feasibility study — `/rag subagent` entries as INJECTION METHODS (subagent-or-process)

> **Status: STUDY ONLY — no extension code was changed.** The only artifact added
> is this file. Every claim below is grounded with `file:line` from the CURRENT
> working tree of `C:\Users\connessn\.pi\agent\extensions\pi-local-rag`
> (commit state = working tree of 2026-10-17; repo IS a git work tree —
> `git rev-parse --is-inside-work-tree` → `true`).
>
> **Verdict: FEASIBLE.** The codebase already contains the precedent for all
> three method kinds — (i) plain subagent spawn (`subprocessD.ts`), (ii)
> deterministic program (`subprocessOkf.ts`'s *plan* half: `planOkfRun` runs
> with zero LLM and short-circuits before any spawn), (iii) composite
> (`runSubprocessOkfOnly` = deterministic pre-pass → subagent → deterministic
> payload post-cap). The study's real cost is not the dispatch code — it is the
> **source-scan test pins** in `tests/smoke/run-okf-subprocess.mjs` (§3).
>
> Baseline (verified by running them in this session):
> - `node tests/smoke/run-okf-subprocess.mjs` → **ALL PASS**, exit 0
> - `node tests/smoke/run-rag-commands.mjs` → **ALL PASS**, exit 0

**Terms.** *entry* = one row of the `/rag subagent` picker; *profile* = the
persisted `ragProfile` string; *method* = what an entry dispatches to (subagent
spawn \| deterministic program \| composite); *sibling entry* = the three
existing entries (okf-only, all-grep, grep5).

---

## 1) CURRENT DISPATCH MECHANICS

### 1.1 The picker: three surfaces, ONE list

The list the user sees comes from `RAG_PROFILES` in `config.ts` and is rendered
in three places, all of which currently show the *profiles* as if they were
*subagents*:

| Surface | Location | Data source |
|---|---|---|
| TAB completion (`/rag subagent <tab>`) | `index.ts:555-561` (`prefix.startsWith("subagent ")` → `.map((p) => ({ value: \`subagent ${p.name}\`, label: p.name, description: p.label }))`, `index.ts:559`) | `RAG_PROFILES` (`config.ts:60-64`) |
| Bare-invocation dialog | `index.ts:871-881` — `ctx.ui.select` over `ordered.map((p) => p.label)` (`index.ts:879`), current-first ordering built at `index.ts:872-876` | `RAG_PROFILES` |
| Help rows + header + command description | `index.ts:1259` (`["/rag subagent [name]", "Get/set the profile (okf-only, all-grep, grep5) — …"]`), module header `index.ts:30`, description `index.ts:531`, `RAG_SUBCOMMANDS[0]` row `index.ts:513` | literals (NOT derived — see §5 Q5) |

Profiles themselves: `config.ts:59-64`

```ts
export interface RagProfile { name: string; label: string }
export const RAG_PROFILES: RagProfile[] = [
  { name: "okf-only",  label: "Okf only" },
  { name: "all-grep",  label: "All ressources grep" },
  { name: "grep5",     label: "Only 5 greps" },
];
export const DEFAULT_RAG_PROFILE = "all-grep";   // config.ts:65
```

`RagProfile` has **no dispatch information at all** (`kind`, `impl`, `run` are
absent) — dispatch is a hardcoded comparison (see 1.3). This is the crux of the
study: *the picker entry name is currently only a string that a chain of
comparisons maps to a child.*

### 1.2 Persistence round trip (picker → config)

Handler: `index.ts:864-916` (`if (cmd === "subagent")`, `index.ts:864`).

1. `loadConfig()` + `normalizeRagProfile(cfg.ragProfile)` (`index.ts:865-866`);
   invalid stored value → one warn (`index.ts:869`).
2. **Bare** (`index.ts:871`): current-first `ctx.ui.select` (`index.ts:877-880`)
   → label→name reverse lookup (`index.ts:882`) → pure reducer
   `resolveProfileChoice` (`config.ts:97-116`) → error/show/set outcome.
3. **Post-dialog fresh re-read**: `const fresh = loadConfig()` then writes ONLY
   `fresh.ragProfile` (`index.ts:892-893`) — the pre-dialog snapshot must not be
   written back (lost-update rule, comment `index.ts:889-891`).
4. **With arg** (`index.ts:903`): `resolveProfileChoice(parts[1], …)` →
   `cfg.ragProfile = outcome.profile` (`index.ts:906`) → `saveConfig(cfg)`
   (`index.ts:908`) inside try/catch → `notifyNotPersisted("subagent", err)`
   (`index.ts:910`).
5. `saveConfig` = plain JSON rewrite of `~/.pi/rag/config.json` with BOM
   preservation (`config.ts:278-284`); `loadConfig` (`config.ts:251-276`) applies
   a **stale-key whitelist**: every key NOT present in `defaultConfig()` is
   silently DROPPED on read (`config.ts:271-273`) — relevant for schema evolution
   (§2A, §4 step 2).

Validation chain: `resolveProfileChoice` (input acceptance, case-insensitive,
error lists every valid name — `config.ts:97-116`) and `normalizeRagProfile`
(read-time normalization of the stored value; unknown → `all-grep` +
`fellBack:true` — `config.ts:125-135`). Its truthfulness branch is at
`config.ts:110-113`:

```ts
line: match.name === "okf-only"
  ? `… dispatch switches to the Okf-only child)`
  : `… dispatch unchanged — ragSubprocess continues)`,
```

(i.e. the picker ALREADY tells a per-entry difference in what dispatch will do —
today hardcoded to one name.)

### 1.3 Config → dispatch tokens (the mapping layer)

- `RagConfig.ragProfile: string` (`config.ts:51`), default `DEFAULT_RAG_PROFILE`
  (`config.ts:76`); `ragSubprocess: "D" | "S"` (`config.ts:30`) with the contract
  comment at `config.ts:22-29` ("every arm shares the SAME injection contract —
  `<rag-context>`, display:false, run.ok success gate, empty → nothing, hard
  overall timeout"; and, at `config.ts:50`, *grep5's divergence is prompt-side
  only, NOT wired as a separate pipeline*).
- **THE mapping function**, `config.ts:146-148`:

  ```ts
  export function effectiveSubprocess(profile: string, ragSubprocess: string): string {
    return profile === "okf-only" ? "Okf" : ragSubprocess;
  }
  ```

- `normalizeRagSubprocess` (`config.ts:162-175`): stored legacy `A/B/C/EF` (or
  garbage/hand-edited types) → `"D"` + one fallback note; `"d"/"s"` pass
  through canonical-cased. `LEGACY_RAG_SUBPROCESS = {"a","b","c","ef"}`
  (`config.ts:161`).
- **ONE shared reader** `effectiveFrom(config)` (`config.ts:184-196`):
  `normalizeRagProfile` + `normalizeRagSubprocess` + `effectiveSubprocess`,
  returning `{ profile, fellBack, effective, sub, subFellBack, subStored? }`.
  It is consumed by BOTH the hook (`index.ts:227`) and `/rag status`
  (`buildSubprocessStatusTag` → `config.ts:214-223`) — this single-source rule
  is itself test-pinned (§3).
- Status tag composer `buildSubprocessStatusTag` (`config.ts:214-223`):

  ```
  subprocess=<effective>[ (ragSubprocess=X overridden by profile)][ (hook inactive)]
  ```

### 1.4 The hook: `before_agent_start` dispatch

Registered MAIN-SESSION-ONLY behind `if (!isSubagentProcess)` (`index.ts:177`;
handler comment `index.ts:184`; `pi.on("before_agent_start", …)` at
`index.ts:195`). Data flow inside one prompt:

1. `loadConfig()` — `index.ts:197`.
2. `prompt` only when `event.messageType === "user"` — `index.ts:201` (else return).
3. `ragEnabled === false` → footer `"RAG — auto-injection off"` + bare return
   — `index.ts:210-216`.
4. **`const dispatch = effectiveFrom(config)`** — `index.ts:227` — computed BEFORE
   the blocking gate (test-pinned: `find.1 …`, §3). `fellBack`/`subFellBack`
   each emit exactly one stderr note (`index.ts:228-239`).
5. Dormant edges BEFORE the gate:
   - `effective === "Okf" && blocking !== true` → footer
     `buildRagStatusText({kind:"inactive", reason:"okf-only profile inactive …"})`
     + `return` — `index.ts:243-246`;
   - non-Okf + `blocking !== true` → generic inactive footer, **no return**
     (falls through to stale-index detection) — `index.ts:256-258`.
6. The dispatch block: `if (config.ragSubagentHookBlocking === true &&
   !process.env.PI_RAG_SUBAGENT)` — `index.ts:269`.
7. Tokens: `const effective = dispatch.effective; const sub = effective;`
   (`index.ts:281-282`), `const runLabel = effective === "Okf" ? "Okf" : sub;`
   (`index.ts:283`), `let run!: {ok, timedOut, content, wallMs, tokensIn,
   tokensOut, note?}` (`index.ts:291`, definite-assignment assertion —
   the comment above it (`index.ts:285-290`) states that every reachable dispatch is Okf/D/S).
8. **The three branches** (the ONLY executable dispatch today):
   - `if (effective === "Okf")` — `index.ts:295` → `runSubprocessOkfOnly`
     (`index.ts:304`);
   - `else if (sub === "D")` — `index.ts:322` → `runSubprocessD`
     (`index.ts:333`);
   - `else if (sub === "S")` — `index.ts:351` → `runSmokeSubagent` with
     `Math.min(timeout, 30_000)` (`index.ts:355`).
9. **Injection gate**: `injectionText = run.ok ? buildRagInjectionText(run.content,
   run.wallMs) : undefined` (`index.ts:373`); non-empty →
   `{customType:"rag", display:false}` message (`index.ts:379`) + footer
   `kind:"injected"` (`index.ts:380`); empty/failed → footer `kind:"nothing"`
   (`index.ts:387`) or `kind:"failed"` in the catch (`index.ts:392`).
10. `if (subagentInj) return subagentInj;` (`index.ts:394`) then the
    **kill-switch fence** (test-pinned literal):
    `if (sub === "S" || sub === "D" || effective === "Okf") return;`
    (`index.ts:400`) — no dispatch arm falls through to the stale-index
    detection block (`index.ts:407+`).

### 1.5 The child runners (what a "method" looks like today)

| Kind | Entry | Runner | Contract |
|---|---|---|---|
| subagent | D | `runSubprocessD` — `subprocessD.ts:755-786` (`SubprocessDOptions` at `:725`) | builds `RagQueryAgent {systemPrompt, tools: D_TOOLS, model, thinkingLevel}` (`:764-771`) → `runVisibleSubagent({label:"rag-d", meta:"model · thinking L", taskBody:buildDTask, isVoidPayload: D_UNRELATED})` (`:773-785`) |
| subagent | S | `runSmokeSubagent` — `subprocessSmoke.ts:573-590` | thin wrapper: `label:"rag-smoke"`, `agent: loadAgentFile("rag-smoke.md")`, `taskBody: buildSmokeTask(prompt)` |
| composite | okf-only | `runSubprocessOkfOnly` — `subprocessOkf.ts:517-571` | **pre**: `planOkfRun(trackedPaths, prompt)` (`:371-389`, kinds `no-bundles \| unrelated \| run`) — degraded kinds return `{ok:false, content:null, note}` in ~1 ms with NO spawn (`:519-531`); **spawn**: only `kind==="run"` reaches `runVisibleSubagent` (`:545-557`); **post**: `capOkfPayload(run.content)` (`:564`) — deterministic payload truncation |

The pure (no-LLM) building blocks already exported and tested in isolation:
`discoverOkfBundles` (`subprocessOkf.ts:112`), `countQuestionHits` (`:192`),
`scoreBundleIndexDocs` (mini-BM25, no idf/no saturation — `:231`),
`selectOkfBundlesFromScores` (`:303`), `rankOkfBundles` (`:321`), `planOkfRun`
(`:371`), `buildOkfFreshnessHeader` (`:412`), `capOkfPayload` (`:90`).

Spawning substrate: `runVisibleSubagent` (`subprocessSmoke.ts:162`,
`VisibleSubagentOpts` at `:123`) = live widget panel + **escape gate**
("user-validated gate — DO NOT PERTURB THE LOGIC", `subprocessSmoke.ts:20`),
`isVoidPayload` (`:146`, applied `:485`), `signal` (`:152`), `appendFrame`
(`:159`) → `SubagentFrameData`. Under it: `spawnRagSubagent`
(`spawnRagSubagent.ts:389`) with argv `--mode json -p --no-session
--no-context-files --no-skills --no-mcp --no-prompt-templates` (`:411-415`),
`--no-tools | --tools <list>` (`:422-426`), `--model` (`:427`), `--thinking`
(`:428`), `--append-system-prompt <file>` (`:433`), task body (`:437`),
`env PI_RAG_SUBAGENT=1` (`:446`). Payload extraction = **last-message-wins**:
`pickPayloadText` (`:348`), reducer `applyAssistantMessageEnd` (`:372`).
`loadAgentFile(agentName)` (`:157-186`): frontmatter `tools`/`model` → argv,
body → system prompt. `RagQueryAgent` shape (`:142-149`).

**Important for a "program" method:** `runVisibleSubagent` is the ONLY display
substrate (panel + escape + frame). It requires a `RagQueryAgent` and a child
process. A deterministic program has none of those — see §5 Q2.

### 1.6 Truth surfaces (footer + `/rag status`)

- Footer: `setStatusSafe` wrapper (`index.ts:200`) →
  `buildRagStatusText({kind: injected|nothing|failed|inactive})`
  (`ragFooter.ts:60`), single 72-char line budget (`ragFooter.ts:24`)
  — status key `"rag"` (`ragFooter.ts:11`), progress key `"rag-build"` (`:21`).
  Footer kinds available TODAY: `injected {label, ms, tokensIn, tokensOut}`,
  `nothing {label, ms, why}`, `failed {label, message}`, `inactive {reason}`
  (`ragFooter.ts:26-30`). **There is no `kind` for "method"** — a method's runs
  must map onto these four (label carries the truth).
- `/rag status`: `index.ts:1295+` — `normalizeRagProfile` (`:1297`),
  `profileMeta = RAG_PROFILES.find(...)` (`:1298`), warn (`:1300`),
  `subTag = buildSubprocessStatusTag(config)` (`:1312`), rendered in the
  "RAG injection:" row (`:1335-1337`) plus
  `buildProfileStatusRow(th, profile, config.ragProfile, profileMeta?.label)`
  (`:1338`; builder `config.ts:239-248`).
- `<rag-context>` builder `buildRagInjectionText` (`spawnRagSubagent.ts:128-140`)
  derives the "N sources" count from `## `/`### ` headings (`Math.max(1, …)`) —
  a deterministic template must emit those headings or the header claims 1
  source (§5 Q6).

### 1.7 End-to-end flow (picker → config → hook → child), one line each

```
index.ts:864-916 handler ── resolveProfileChoice(config.ts:97) ── saveConfig(config.ts:278)   [persist ragProfile]
index.ts:197 loadConfig(config.ts:251) ── index.ts:227 effectiveFrom(config.ts:184)
        └── effectiveSubprocess(config.ts:146):  okf-only→"Okf" | else→ragSubprocess("D"|"S")
index.ts:269 blocking gate ── index.ts:295/322/351 branch
        ├── "Okf"  → subprocessOkf.ts:517 plan(pre) → subprocessSmoke.ts:162 spawn → capOkfPayload(post)
        ├── "D"    → subprocessD.ts:755            → subprocessSmoke.ts:162 spawn
        └── "S"    → subprocessSmoke.ts:573        → subprocessSmoke.ts:162 spawn
index.ts:373 run.ok → buildRagInjectionText(spawnRagSubagent.ts:128) → index.ts:379 inject (display:false)
           else      → footer index.ts:387 ("nothing") / :392 ("failed")   [no injection]
index.ts:400 fence: sub∈{S,D} ∪ effective==Okf → return (else stale-index detection index.ts:407+)
```

---

## 2) DESIGN OPTIONS A / B / C

All three assume the SAME uncontested premise: an entry may carry
`kind: "subagent" | "program" | "composite"`; the picker keeps surfacing ONE
list (§1.1) and ONE stored `ragProfile` string (§1.2); the hook keeps its single
`effectiveFrom` reader (§1.3). They differ in **where dispatch lives**.

### Option A — extend `RagProfile` with a `kind` field (schema-first, in-place)

**Shape.** `RagProfile { name, label, kind, impl? }` with `kind` selecting a
branch inside the existing hook `if/else if` chain (`index.ts:295-370`);
`impl` carries the child token (`"Okf" | "D" | "S"`) or the program id.

**Touch points (file:line).**
- `config.ts:59-64` — add `kind` (+ `impl`) to `RagProfile`; `RAG_PROFILES` entries gain fields (additive — `p.name`/`p.label` consumers at `config.ts:99,103`, `index.ts:559,872,882,1298` unaffected).
- `config.ts:146-148` — `effectiveSubprocess` must now return a *method token* for kind≠subagent entries (e.g. `"method:pre-grep"`) while returning EXACTLY `"Okf"`/`ragSubprocess` for the three legacy names (§3 pins).
- `config.ts:97-116` — truth line at `:110-113` becomes kind-driven.
- `config.ts:214-223` — `buildSubprocessStatusTag` needs a method-token wording (tests only pin legacy outputs, §3).
- `index.ts:283` — `runLabel` derivation; `index.ts:295/322/351` — add a 4th arm `else if (…kind==="program"…)`.
- `index.ts:400` — fence: the literal line must survive; the method arm needs its own ownership return (§4 step 6).
- Pickers/help: `index.ts:30`, `:513`, `:559`, `:879`, `:1259` (labels descriptions).

**Back-compat risks.**
- The 4-entry list **breaks** `check("RAG_PROFILES still names exactly okf-only / all-grep / grep5", …)` (`run-okf:309-313`) — its payload is `JSON.stringify(RAG_PROFILES.map(p => p.name)) === '["okf-only","all-grep","grep5"]'`. Adding a 4th entry is a *deliberate* test rewrite, but it is the user's own back-compat rail and must be conscious.
- Nothing else in §3 breaks: `effectiveSubprocess("okf-only"|"all-grep"|"grep5", …)` outputs must stay byte-identical.
- Stored `ragProfile` values need **no migration** for pure ADDITIONS (`normalizeRagProfile` unknown → default + warn, `config.ts:125-135`).

**Effort: SMALL.** One interface, one mapping branch, one dispatch arm, 4
message/status literals. ~0.5–1 day incl. tests (estimate).
**Limit:** the dispatch table lives in config-shaped data + code branches; a
composite method's pre/post stages would still be hardcoded inside
`runSubprocessOkfOnly`-style functions — acceptable but not extensible.

### Option B — separate METHOD registry keyed by list entry name (dispatch-table-first)

**Shape.** New module `injectionMethods.ts`:

```ts
export type MethodKind = "subagent" | "program" | "composite";
export interface InjectionMethod {
  name: string; label: string; kind: MethodKind;
  runs: (opts: MethodRunOpts) => Promise<MethodRunResult>; // SmokeRunResult-shaped
}
export const RAG_METHODS: Record<string, InjectionMethod>;
```

`RAG_PROFILES` becomes a **derived view** of the registry (names/labels for the
picker), so every `RAG_PROFILES.map/find` call site stays untouched
(`config.ts:99,103` → `resolveProfileChoice`; `index.ts:557,872,882,1298`).
The hook keeps the legacy three LITERAL branches and gains **one additive arm**
for registry methods whose `kind !== "subagent"`-legacy-impl (§4 step 6 shows
how to add it without breaking the source-scan pins).

**Touch points (file:line).**
- NEW `injectionMethods.ts` — registry + `run` implementations (`kind:"program"`
  = deterministic pre-grep/BM25-select + template assembly; `kind:"composite"` =
  `pre()` → `runVisibleSubagent` → `post()`).
- `config.ts:59-66` — `RAG_PROFILES` becomes derived; `config.ts:146-148` —
  `effectiveSubprocess` consults the registry: legacy names → same outputs as
  today, method names → `"method:<name>"`.
- `index.ts` — imports (line 62), ONE new dispatch arm after `index.ts:351`,
  one fence extension after `index.ts:400`, `runLabel` at `:283`.
- Pickers/help: unchanged IF the registry feeds `RAG_PROFILES` (completion
  `index.ts:555-561` and dialog `index.ts:871-881` are derived); the two LITERAL
  help surfaces (`index.ts:30`, `:513`, `:1259`) should be re-derived from
  `RAG_PROFILES.map(…)` (not strictly required, see §5 Q5).

**Back-compat risks.** Same name-list pin as A (`run-okf:309`). Additionally,
any refactor that *collapses* the three branches into
`registry[name].run(…)` breaks FOUR source-scan pins (§3):
`"index.ts wires runSubprocessOkfOnly behind the okf-only profile branch"`
(`run-okf:376` needs the literal `runSubprocessOkfOnly(` + `effective === "Okf"` +
`effectiveFrom(config)`), `"index.ts kill-switch covers the OKF profile"` (`:381`,
exact fence string), `"find.5a: profile precedence dead-code guard — Okf branch
BEFORE the D branch"` (`:413`, `indexOf('if (effective === "Okf")') <
indexOf('else if (sub === "D")')`), and `find.1` (`:391`, literal
`const dispatch = effectiveFrom(config)` before the gate). **The additive
variant recommended in §4 preserves all four by construction** (legacy branches
stay literal and first; the registry arm comes after `sub === "S"`).

**Effort: MEDIUM.** Registry module + mapping + one arm + tests ≈ 1–2 days
(estimate). Highest extensibility per unit of risk: a new method = one registry
entry + one test file, no `RAG_PROFILES`/branch edits afterwards.

### Option C — composite pipeline runner (stages as data)

**Shape.** Generic runner: a method = `[pre?, spawn?, post?]` stage list; stages
are `{ kind: "deterministic" | "llm", run(ctx) }`. `runPipeline(method,
prompt)` executes sequentially; the hook only calls `runPipeline`.
Deterministic stages get `{prompt, trackedPaths, config, budget}` and return
`{text?, degraded?, note?}`; the LLM stage is `runVisibleSubagent`; post stages
transform/cap the payload.

**Touch points.** NEW `pipeline.ts` (stage types, executor, timeout/budget
guards) + registry (as B) + the same `config.ts` mapping + the same hook arm.
All of B's touch points, plus: the executor must reproduce the *injection
contract* at `config.ts:22-29` itself (run.ok gate, empty→nothing, hard timeout)
— today that contract is enforced ONLY at `index.ts:373-394` in ONE place, so a
generic runner either (a) returns `SmokeRunResult` and reuses index.ts's gate
(recommended, zero duplication), or (b) re-implements it (drift risk).

**Back-compat risks.** Everything B carries, PLUS: if the executor becomes the
sole dispatch path, the four source-scan pins (§3) break unless legacy methods
are *expressed as* pipelines whose stage functions still call
`runSubprocessOkfOnly`/`runSubprocessD` from `index.ts` — which the
`indexOf`-ordering pins technically allow but makes the design dishonest (the
pins want real branches, not seams). Also `run-okf:457`
(`"wiring: runSubprocessOkfOnly ENFORCES the cap on the runner content (not
just asserted)"` — scans `subprocessOkf.ts` for the cap call) means the Okf
post-stage must stay inside `runSubprocessOkfOnly`, i.e. legacy methods cannot
migrate to generic post-stages without editing that test.

**Effort: LARGEST.** ~3–5 days (estimate): stage types, executor, budgets,
error containment, plus migrating/annotating legacy methods. Justified ONLY if
pipeline count ≥ 4–5 and stages are reused across methods. **For 1–2 new
methods it is over-engineering relative to B.**

### Comparison summary

| | A: `kind` on RagProfile | B: METHOD registry | C: pipeline runner |
|---|---|---|---|
| dispatch location | hardcoded hook branches (as today) | registry + 1 additive hook arm | generic stage executor |
| new method cost after setup | touch `config.ts` + `index.ts` | 1 registry entry + 1 test | 1 stage list entry |
| source-scan pin exposure | low (additive) | low **only in additive form**; high if branches collapsed | high |
| new config keys needed | none (keep `ragProfile: string`) | none | none |
| effort | S (0.5–1 d, est.) | M (1–2 d, est.) | L (3–5 d, est.) |
| precedent in tree | `config.ts:110-113` per-entry truth line | — | `subprocessOkf.ts:517-571` (pre→spawn→post) |

---

## 3) CONSTRAINTS HEADLINE — what the existing tests PIN (exact names)

Both files are **attachment-free and hermetic** (fresh temp `PI_RAG_DIR`, no
child spawn, no network): `run-okf-subprocess.mjs:60-63`, header of
`run-rag-commands.mjs:1-45`. Baseline today: **ALL PASS / exit 0** (both).

### 3.1 `tests/smoke/run-okf-subprocess.mjs` — the dispatch pins

**Hard constraints for ANY option (behavioral, not just source scans):**

| # | exact assertion name (line) | what it pins |
|---|---|---|
| 1 | `"RAG_PROFILES still names exactly okf-only / all-grep / grep5"` (`:309`) | `JSON.stringify(RAG_PROFILES.map(p => p.name))` MUST be `["okf-only","all-grep","grep5"]` — **a 4th picker entry fails this test**; it must be consciously extended |
| 2 | `"dispatch: okf-only → Okf even when ragSubprocess says D"` (`:273`) | `effectiveSubprocess("okf-only","D") === "Okf"` |
| 3 | `"dispatch: okf-only WINS over any ragSubprocess value (profile precedence)"` (`:275`) | `"okf-only"` beats `"A"`,`"EF"`,`"S"` |
| 4 | `"dispatch: all-grep → ragSubprocess (D unchanged)"` (`:279`) | `effectiveSubprocess("all-grep","D") === "D"` |
| 5 | `"dispatch: grep5 → ragSubprocess (D unchanged — divergence NOT wired)"` (`:281`) | grep5 must keep resolving to `"D"` — **grep5 may NOT silently become its own method token** without editing this assertion |
| 6 | `"shared reader: okf-only wins for BOTH hook and status (single source)"` (`:289`) | `effectiveFrom` parity |
| 7 | `"shared reader: hand-edited ragSubprocess null → \"D\" on both sites (no null/D divergence)"` (`:292`) | null-safety of the shared reader |
| 8 | `"fresh config: default profile all-grep without warning (no OKF surprise)"` (`:298`) + `"fresh config: loadConfig fills ragProfile default → effective subprocess = ragSubprocess"` (`:305`) | default semantics |

**Source-scan pins on `index.ts` (break if dispatch is refactored rather than extended):**

| # | exact assertion name (line) | required literal |
|---|---|---|
| 9 | `"index.ts wires runSubprocessOkfOnly behind the okf-only profile branch"` (`:376`) | `runSubprocessOkfOnly(` AND `effective === "Okf"` AND `effectiveFrom(config)` present in `index.ts` |
| 10 | `"index.ts kill-switch covers the OKF profile (no fallthrough to legacy path)"` (`:381`) | exact `if (sub === "S" \|\| sub === "D" \|\| effective === "Okf") return;` (currently `index.ts:400`) |
| 11 | `"index.ts status row composes the SHARED status tag (truthful /rag status)"` (`:384`) | `const subTag = buildSubprocessStatusTag(config)` + `${subTag}` |
| 12 | `"find.1: effective dispatch computed BEFORE the blocking gate"` (`:391`) | `indexOf("const dispatch = effectiveFrom(config)") < indexOf("if (config.ragSubagentHookBlocking === true")` |
| 13 | `"find.1: okf-only + blocking off → ONE footer setStatus (kind inactive) + return BEFORE the gate (never legacy)"` (`:403`) | `setStatusSafe(buildRagStatusText({ kind: "inactive"` … `return;` … before the gate; and `[rag] okf-only profile inactive` absent |
| 14 | `"find.1: okf dormant REASON pinned verbatim — reason must not be blanked"` (`:408`) | reason string `okf-only profile inactive (ragSubagentHookBlocking=false)…` present |
| 15 | `"find.5a: profile precedence dead-code guard — Okf branch BEFORE the D branch"` (`:413`) | `indexOf('if (effective === "Okf")') < indexOf('else if (sub === "D")')` |
| 16 | `"config.ts: effectiveSubprocess pure mapping exported"` (`:421`) | `export function effectiveSubprocess(` in `config.ts` |
| 17 | `"config.ts: shared effectiveFrom + status tag carry the (hook inactive) marker"` (`:423`) | `export function effectiveFrom(` + `export function buildSubprocessStatusTag(` + `" (hook inactive)"` |
| 18 | `"config.ts: stale 'dispatch unchanged for now' success line GONE"` (`:419`) | that literal must NOT reappear in the success line of `resolveProfileChoice` |

**Pins a NEW method can reuse unchanged** (proof the substrate exists):
`"runSubprocessOkfOnly: no bundles → ok:false, null content, explanatory note"` (`:242`),
`"runSubprocessOkfOnly: nothing relevant → ok:false UNRELATED edge (no spawn)"` (`:249`),
`"cap: payload OVER the cap truncated + marker + note + ≤ 10 KB"` (`:439`),
`"wiring: runSubprocessOkfOnly ENFORCES the cap on the runner content (not just asserted)"` (`:457`,
scans **subprocessOkf.ts** — free to add new files), plus all D1/D2/D3 pure-helper
checks (`:115-249`) which a deterministic pre-pass can depend on.

### 3.2 `tests/smoke/run-rag-commands.mjs` — picker/status/schema pins

| # | exact assertion name (line) | what it pins |
|---|---|---|
| 19 | `"profile: valid name accepted case-insensitively → canonical name"` (`:204`), `"profile: invalid name → error listing ALL valid names"` (`:209`), `"profile: no-arg → show current + valid names"` (`:213`) | reducer semantics; NOTE: expected name lists are **DERIVED from `RAG_PROFILES`**, so adding entries does not break these three (whole list auto-included in error/show lines) |
| 20 | `"profile: invalid STORED value → auto-fallback all-grep + warn flag"` (`:218`), `"profile: valid stored value (any case) kept, no warn"` (`:222`), `"profile: absent/empty key → default WITHOUT warning (fresh config)"` (`:227`), `"profile: NUMBER/BOOLEAN-typed stored value coerced (no TypeError) → default + fallback"` (`:236`) | `normalizeRagProfile` contract (`config.ts:125-135`) — a new method name must be ADDED to the valid set or stored `"my-method"` would silently fall back (turning the key "invalid but warned") |
| 21 | `"status tag: okf-only wins + override note when the hook WOULD run it"` (`:385`) | exact `subprocess=Okf (ragSubprocess=D overridden by profile)` |
| 22 | `"status tag: blocking off → (hook inactive), Okf NEVER printed as active (finding 1)"` (`:389`) | exact `… (hook inactive)` composition |
| 23 | `"status tag: hand-edited ragSubprocess null → subprocess=D, no bogus override (hook parity)"` (`:394`) | exact `subprocess=D` |
| 24 | `"status tag: blocking off marks ANY subprocess (here D) hook-inactive"` (`:398`) | exact `subprocess=D (hook inactive)` |
| 25 | `"shared reader: hook and status use the ONE effectiveFrom() composition"` (`:400`) + `"index.ts composes the tested subprocess tag into the status row"` (`:404`) | the single-source rule (extends automatically to method tokens — these only assert the three legacy inputs) |
| 26 | `"order wiring: /rag subagent is FIRST in completion array + help rows + leads the description"` (`:628`) | `RAG_SUBCOMMANDS[0]` value `"subagent"` (`index.ts:513`) before `{ value: "index"`; help row `["/rag subagent [name]"` (`index.ts:1259`) before `["/rag index`; description contains `pi-local-rag: /rag subagent\|effort\|model` (`index.ts:531`). **Renames the command ⇒ test edit** |
| 27 | `"w4 wiring: /rag subagent STILL pops ctx.ui.select on bare invocation (behavior unchanged)"` (`:661`) | inside the `subagent` handler block: `if (!parts[1])` occurs BEFORE `await ctx.ui.select(` |
| 28 | `"stale config: loads (BOM) and yields EXACTLY the shrunken default key set"` (`:467`) | `Object.keys(loaded) === Object.keys(defaultConfig())` — any NEW config key must be added to `defaultConfig()` or it is dropped by the whitelist (`config.ts:271-273`) |
| 29 | `"schema: dead keys ABSENT from defaultConfig(), every survivor present"` (`:482`) | **`defKeys.length === survivors.length` (exactly 14 keys)** — adding a new persisted key FAILS this until `survivors` is extended in the test. Keep selection in the EXISTING `ragProfile: string` ⇒ zero schema change |
| 30 | `"footer wiring: index.ts has ≥ 5 setStatusSafe(buildRagStatusText( outcome sites (fix6 wrap)"` (`:956`) | floor only — a new method's footer sites raise the count harmlessly |
| 31 | `"nit2: notifyNotPersisted defined ONCE + used at every save-failure site (≥6)"`, `:784`) + `"nit2: NOT-persisted template occurs ≤ 1×"` (`:777`) | if a method gains its own `/rag …` persist path, reuse `notifyNotPersisted`; do NOT introduce a second template |
| 32 | `"footer wiring: ZERO legacy `\r\x1b[2K[rag] subagent` prompt-zone writes in index.ts"` (`:960`) + `"footer wiring: legacy write string GONE from index.ts: … [rag] subagent ${runLabel} …"` (`:964-967`) | outcomes must go through `setStatusSafe(buildRagStatusText(…))`, never prompt-zone writes — applies to method outcomes too |

**Free (pin-compatible) deltas:** new labels/descriptions in `RAG_PROFILES`
(`:559`, `:879` rows are derived); new rows appended AFTER the first entry of
`RAG_SUBCOMMANDS`; new footer/status wording for `effective` values that are not
`Okf`/`D`/`S` (tests 21–24 only feed the legacy three); new modules
(new files are never scanned — only `index.ts`, `config.ts`, `subprocessOkf.ts`,
`subprocessD.ts`, `ragFooter.ts` are read as source).

---

## 4) RECOMMENDED OPTION: **B (additive form) — METHOD registry keyed by
picker entry name, legacy branches kept literal**

**Why B-additive.** (a) The hook's `if/else if` chain at `index.ts:295-370` is
already a dispatch table — B names it and makes it extendable instead of
re-deriving config comparisons per entry (A's weakness: every new method
touches three files). (b) In ADDITIVE form B is the ONLY option where the four
source-scan pins (§3 #9–#15) and the exact fence (#10) survive byte-for-byte,
because the legacy branches and `index.ts:400` stay untouched and the new arm
comes AFTER `sub === "S"`. (c) C buys generality we do not yet need — one
composite exists (`subprocessOkf.ts:517`) and lives happily outside any
executor; a second composite can be written as a plain `run*` function until a
third one appears (revisit at ≥3 composites, or when stages start being shared).
(d) Zero config schema change ⇒ constraints #28/#29 never fire.

### Step-by-step implementation plan (STUDY — not executed)

**Step 0 — guard rails.**
1. Commit the current tree (`git status` clean first) so §3 pins can be diff-lopped.
2. Re-run the two baselines and record: `node tests/smoke/run-okf-subprocess.mjs`,
   `node tests/smoke/run-rag-commands.mjs` (both ALL PASS today).

**Step 1 — `config.ts`: evolve `RagProfile` (additive only).**
1. `config.ts:59`: `export interface RagProfile { name: string; label: string; kind: "subagent" | "program" | "composite"; impl?: string }`.
   `impl` = legacy child token (`"Okf" | "D" | "S"`) for `kind:"subagent"`, or the
   registry method id for the new kinds. Do **NOT** add any `RagConfig` key (§3 #29).
2. Fill the three existing entries with `kind:"subagent"` + `impl` mirroring
   today's mapping (`okf-only → "Okf"`, others → `undefined` = "ragSubprocess decides").
   Fields are additive: all consumers use `.name`/`.label` only (`config.ts:99,103`,
   `index.ts:557,872,882,1298`) — **optional in TS to avoid touching tests that
   construct entries object-ly** (UNKNOWN whether any test constructs a full
   `RagProfile`; grep shows tests only read `.name`).
3. `config.ts:97-116` `resolveProfileChoice`: replace the hardcoded
   `match.name === "okf-only"` (`config.ts:110`) with a kind-driven truth line
   (`kind:"subagent"+impl → "dispatch switches to the X child"` /
   `"dispatch unchanged — ragSubprocess continues"` /
   `kind:"program" → "dispatch runs the deterministic method X (no subagent)"` /
   `kind:"composite" → "…pre-pass → subagent → post-processing"`). Constraint:
   the new line must NOT contain the literal `dispatch unchanged for now`
   (§3 #18) — the current wording `dispatch unchanged — ragSubprocess continues` is safe and may be kept for `all-grep`/`grep5`.
4. `config.ts:146-148` `effectiveSubprocess`: keep `profile === "okf-only" ? "Okf" : ragSubprocess`
   semantics for the three legacy names BYTE-IDENTICAL (§3 #2-#5), and return a
   **method token** `"method:<name>"` for registry entries with
   `kind !== "subagent"`:
   ```ts
   export function effectiveSubprocess(profile: string, ragSubprocess: string): string {
     const p = RAG_PROFILES.find(x => x.name === profile);
     if (p?.impl) return p.impl;                                  // "Okf"-style legacy impl
     if (p && p.kind !== "subagent") return `method:${p.name}`;    // new kinds
     return profile === "okf-only" ? "Okf" : ragSubprocess;        // UNCHANGED fallback
   }
   ```
   (keep the function exported — §3 #16; keep `profile === "okf-only" ? "Okf"` text
   present so `run-okf:376`'s sibling expectations and #2-#5 hold for unknown/legacy inputs).
5. `config.ts:125-135` `normalizeRagProfile`: unchanged — new names enter the
   valid set automatically via `RAG_PROFILES` membership (`config.ts:132`),
   which is exactly constraint §3 #20.
6. `config.ts:214-223` `buildSubprocessStatusTag`: extend ONLY the wording for
   method tokens, e.g. `subprocess=method:pre-grep (injection method: program)`;
   the three legacy outputs (#21-#24) must stay byte-identical — verify by
   asserting the four pinned strings first.

**Step 2 — NEW `injectionMethods.ts` (the registry).**
```ts
export interface MethodRunOpts { prompt; ctx; trackedPaths; timeoutMs; thinkingLevel?; ragModel?; appendFrame?; }
export interface MethodRunResult { ok; escaped; content; wallMs; tokensIn; tokensOut; note? } // ≡ SmokeRunResult (subprocessSmoke.ts:107)
export interface InjectionMethod { name; label; kind; run(opts): Promise<MethodRunResult>; }
export const RAG_METHODS: Record<string, InjectionMethod>;
export const methodNames: string[];   // used by config.ts to derive RAG_PROFILES (avoids config→index.ts imports)
```
- `kind:"program"` implementation rules: NO `runVisibleSubagent`, NO spawn, NO
  frame (see §5 Q2); use the exported pure helpers (`planOkfRun`
  `subprocessOkf.ts:371`, `scoreBundleIndexDocs` `:231`, …) or an FTS-only
  select (§5 Q3); assemble Markdown with `## `/`### ` headings so
  `buildRagInjectionText` (`spawnRagSubagent.ts:128`) counts sources truthfully;
  return `{ok:false, note}` on empty (degraded edge) — same shape as
  `subprocessOkf.ts:519-531`.
- `kind:"composite"` implementation rules: mirror `runSubprocessOkfOnly`:
  `pre()` (deterministic, may return degraded) → `runVisibleSubagent`
  (`subprocessSmoke.ts:162`, one `label`/`meta`/`taskBody`/`isVoidPayload`) →
  `post()` (capping/templating, precedent `capOkfPayload` `subprocessOkf.ts:90`).
  Reuse `runVisibleSubagent` — do NOT re-implement the escape gate
  (`subprocessSmoke.ts:20`, DO-NOT-PERTURB).

**Step 3 — `config.ts:60-65`: derive `RAG_PROFILES`.**
`export const RAG_PROFILES: RagProfile[] = [<three legacy>, …methodEntriesFrom(RAG_METHODS)]`
(method entries appended AFTER the legacy three → `RAG_SUBCOMMANDS` ordering
test #26 and the current-first dialog logic at `index.ts:872-876` stay valid).
Registry ← config import direction: `injectionMethods.ts` must NOT import
`config.ts` types that import back — pass config via `MethodRunOpts` (as D/Okf
already do from `index.ts:333/304`).

**Step 4 — `index.ts` picker/help surfaces (labels only).**
1. `index.ts:555-561` and `index.ts:871-881` — **no change** (derived from `RAG_PROFILES`).
   Optionally suffix descriptions with a kind tag
   (`description: \`${p.label} · ${p.kind}\``) — not pinned.
2. `index.ts:513` (`RAG_SUBCOMMANDS[0].description`) and `index.ts:1259`
   (help row `(okf-only, all-grep, grep5)`) and `index.ts:30` (module header):
   re-derive the parenthetical from
   `RAG_PROFILES.map(p => p.name).join(", ")` so a 4th entry cannot be forgotten.
   Constraint check: `:1259` must still START with `["/rag subagent [name]"` (#26)
   and `:513` must remain row 0 with value `"subagent"` (#26) — pure value edits are safe.

**Step 5 — `index.ts` dispatch: ONE additive arm.**
Insert a 4th arm AFTER `index.ts:351-370` (`else if (sub === "S") { … }`) and
BEFORE the injection gate at `index.ts:373`:
```ts
else if (effective.startsWith("method:")) {
  const m = RAG_METHODS[effective.slice("method:".length)];
  if (m) { methodRan = true; run = await m.run({ prompt, ctx, trackedPaths: config.trackedPaths, timeoutMs: config.ragSubagentHookTimeoutMs, … }); }
}
```
with `let methodRan = false;` declared next to `let run!` (`index.ts:291`).
Because the new arm is `else if` AFTER the three literals:
- #15 `find.5a` ordering (`Okf` indexOf < `D` indexOf) untouched;
- #9/#10/#12 literals untouched;
- the definite-assignment comment at `index.ts:285-290` must be updated to say
  every reachable arm assigns `run` (method arm guarded by `if (m)`, else falls
  through to the footer "nothing" path via `run.ok` — safer: give the `if (!m)`
  case `run = { ok:false, …, note:"unknown injection method" }`).

**Step 6 — the fence + truth surfaces.**
1. Fence: keep the pinned literal at `index.ts:400` VERBATIM
  (#10) and immediately after it add
   `if (methodRan) return;`.
   → a program/composite run ALSO owns the hook (no fallthrough to stale-index
   detection), preserving the comment's claim at `index.ts:395-399`.
2. Dormant edge: a method entry with `ragSubagentHookBlocking !== true` today
   hits the generic inactive footer at `index.ts:256-258` (reason
   `"auto-injection gate off …"`) — that is truthful; optionally add a
   method-specific reason string — but DO NOT touch the existing reason
   literals: `run-rag:989` pins `gateOffReason` verbatim and `run-rag:993` (fix1) pins
   `okfReasonAt < gateOffAt < gateOnAt` on those strings, while `run-okf:408` pins
   the okf dormant reason. Default recommendation: keep EVERY reason
   literal untouched.
   
3. Footer: `runLabel` at `index.ts:283` → for method tokens use the method name
   (`runLabel = effective.startsWith("method:") ? effective.slice(7) : (…)`) so
   `kind:"injected"` (`index.ts:380`), `kind:"nothing"` (`:387`) and
   `kind:"failed"` (`:392`) print `RAG pre-grep 12ms 0↑/0↓` etc. Program runs
   report `tokensIn/Out = 0` (truthful: no LLM) — acceptable under the 72-char
   clamp (`ragFooter.ts:24`).
4. `/rag status`: no code change beyond Step 1.6 — `buildSubprocessStatusTag`
   and `buildProfileStatusRow` already consume `effectiveFrom` (#25) and the
   derived label (`index.ts:1298,1338`).

**Step 7 — config schema evolution & migration of stored `ragProfile`.**
- **Schema: unchanged.** Selection stays in `ragProfile: string`
  (`config.ts:51`); no new keys ⇒ `loadConfig` whitelist (`config.ts:271-273`)
  and both schema tests (#28/#29) are untouched.
- **Migration: none required for ADDITIONS.** Stored values are validated by
  membership (`config.ts:132`): old values (`okf-only|all-grep|grep5`) remain
  valid forever; unknown/typo values already fall back to `all-grep` + one warn
  (`config.ts:133-134`, surfaced at `index.ts:869`, `index.ts:1300`).
- **If a method ever REPLACES a legacy name** (e.g. `grep5` becomes a real
  method): (a) keep the NAME, change only `kind/impl` → stored values keep
  working with zero migration; (b) if a name must be renamed, add a
  `LEGACY_PROFILE_ALIAS: Record<string,string>` consulted inside
  `normalizeRagProfile` (`config.ts:125-135`) with `fellBack:false` + one info line,
  and update §3 #1 (`run-okf:309`) in the same commit.
- **Rollback story:** since dispatch is additive, deleting `injectionMethods.ts`
  + the two `index.ts` lines (arm + `methodRan` fence) restores byte-similar
  behavior for the three legacy entries.

**Step 8 — tests (write fail-first, matching the house style).**
NEW `tests/smoke/run-injection-methods.mjs` (attachment-free, hermetic):
- registry shape: every `RAG_METHODS` key appears in `RAG_PROFILES` names and vice versa;
- `effectiveSubprocess("<method>","D") === "method:<method>"` and the FOUR
  legacy status-tag strings (#21-#24) still byte-equal;
- program method: degraded edge returns `{ok:false, content:null, note}` in
  < N ms with NO frame appended (assert `appendFrame` never called);
- composite method: `pre` degraded ⇒ `runVisibleSubagent` never called (spy on
  the exported runner via dependency injection or source scan, mirroring `:457`);
- source scans: `index.ts` still contains the five pinned literals (#9-#12, #15)
  and gained `if (methodRan) return;` AFTER the fence.
Extend (do not rewrite) the two existing suites:
- `run-okf-subprocess.mjs:309` → expect
  `["okf-only","all-grep","grep5", …methodNames]`;
- `run-rag-commands.mjs` #21-#24 unchanged; add the method-tag variants.
Re-run BOTH suites + `node --experimental-strip-types` style imports are already
used by the suites (they import `.ts` directly) — no build required for tests;
`npm run build` (`package.json`: `tsc -p tsconfig.json --noCheck`) still must pass
for packaging.

**Step 9 — verification order (when implementing).**
`node tests/smoke/run-rag-commands.mjs` → `node tests/smoke/run-okf-subprocess.mjs`
→ `node tests/smoke/run-injection-methods.mjs` (new) → `npm run build` →
manual TUI pass: `/rag subagent` bare dialogs lists 4+ rows with current first,
`/rag status` prints the method token + `(hook inactive)` when gated off, one
prompt run shows either footer-inject or footer-none (never a fake subagent
panel for a program method).

**Effort estimate:** 1–2 days total (registry + mapping + arm + fences + tests),
of which ~40% is writing the new smoke suite in the house fail-first style.

---

## 5) OPEN QUESTIONS

1. **Q1 — Gate semantics for `kind:"program"`.** Should a deterministic method
   run when `ragSubagentHookBlocking === false`? Recommendation: NO — keep every
   method behind `index.ts:269`, because `buildSubprocessStatusTag` already
   prints ` (hook inactive)` (`config.ts:221`) and the dormant-edge truth tests
   (#13/#14 (`run-okf:403/:408`; `run-rag:993`) assume dispatch is gate-owned. A gate-free program
   would make the status tag lie (§ machine rule "status must not print what the
   hook would not run"). Confirm with the user.
2. **Q2 — Display substrate for program runs.** `runVisibleSubagent`
   (`subprocessSmoke.ts:162`) is subagent-only (panel + escape + frame), and the
   frame renderer expects `SubagentFrameData.single` as a classical-subagent
   result (`subagentFrame.ts`, `subagentRender.ts`). Options: (a) footer-only
   (recommended: truthful, zero fake UI); (b) synthesize a frame with
   `label:"rag-<method>"` — looks like a subagent that never existed (display
   dishonesty risk); (c) add a new non-subagent frame type (touches
   `subagentFrame.ts` + `run-widget-panel.mjs`/`run-live-display.mjs` contracts —
   NOT analyzed here: those two files were out of scope). UNKNOWN until (c) is
   costed. Also: **no escape/cancel for a program run** (it holds the hook event
   loop for its wall time) — needs a self-imposed ms budget.
3. **Q3 — Deterministic retrieval substrate.** `hybridSearch`
   (`search.ts:95`) = FTS5 arm (`search.ts:112-119`, `bm25(chunks_fts)`) PLUS a
   vector arm that calls `embed(query)` (`search.ts:121`, async ONNX model load).
   A "pre-grep/BM25 select + template" method needs an **FTS-only extract** of
   the arm at `search.ts:112-119`; whether splitting `hybridSearch` is safe
   (candidate caps `=== max(limit*20,200)`, `_db` reuse, closing semantics
   `search.ts:97-99`) is **UNKNOWN** — it was not exercised in isolation by any
   smoke test reviewed here (`run-*` files do not call `hybridSearch`).
   Alternative already-proven deterministic substrate: the OKF helper family
   (`subprocessOkf.ts:112-389`) — but it only scores bundle `index.md` files, not
   the chunk corpus.
4. **Q4 — Does any entry other than okf-only deserve method status now?**
   `config.ts:50` says grep5's divergence is "prompt-side only, NOT wired";
   `run-okf:281` pins `effectiveSubprocess("grep5","D") === "D"`. Making grep5 a
   real method means changing that pinned output (to `"method:grep5"` or keeping
   `"D"` with a prompt patch — the latter keeps #2-#5 green but then `grep5` is
   not really dispatchable). Decide BEFORE implementing (test edit cost vs
   honesty of the mapping).
5. **Q5 — Literal help surfaces.** `index.ts:30` (module header) and
   `index.ts:513`/`index.ts:1259` hardcode `(okf-only, all-grep, grep5)`.
   Only `:513`/`:1259` are pinned — and only for the row PREFIX/ordering (#26),
   so re-deriving the parenthetical list is free. Do we also rename the
   `/rag subagent` command to `/rag injection`? **Forbidden without editing
   #26** (and `index.ts:531` description literal) — recommend keeping the
   command name and changing only labels/descriptions ("subagent PROFILE" →
   "injection METHOD"), which is unpinned.
6. **Q6 — Source counting for assembled payloads.**
   `buildRagInjectionText` (`spawnRagSubagent.ts:132-134`) counts
   `^#{2,3} ` headings as "sources"; a deterministic template that renders lists
   without `## `/`### ` headings reports `1 source` always. Template rule must
   be specified (every selected chunk/fact under its own `###` heading) or the
   footer/header becomes a soft lie.
7. **Q7 — Timeout ownership for `kind:"program"`.** The hook's hard cap
   (`config.ragSubagentHookTimeoutMs`, `index.ts:308/337/358`) is enforced inside
   the child runners; a program run has no watchdog. Decide its budget
   (suggestion: separate small constant, e.g. 3 s, with `{ok:false, note:
   "method budget exceeded"}` degraded edge) and whether it participates in the
   still-unanalyzed interrupt path (`tests/interrupt-child.mjs`,
   `tests/interrupt-test.mjs` — NOT read for this study: UNKNOWN).
8. **Q8 — Frame/token truthfulness.** Program runs: `tokensIn/Out = 0` —
   is `RAG <method> 12ms 0↑/0↓` acceptable footer output, or should
   `RagStatusInput.kind:"injected"` gain an optional `det: true` flag
   (`ragFooter.ts:26-30`, pure; footer tests only pin malformed-input
   fallbacks — adding an optional field is test-safe, but every consumer of
   `buildRagStatusText` in `index.ts` must be re-audited).
9. **Q9 — Out-of-scope suites.** `run-payload-filter.mjs`,
   `run-live-display.mjs`, `run-widget-panel.mjs`, `run-d-live.mjs`,
   `run-smoke-child.mjs` were NOT analyzed line-by-line here. They mostly pin
   spawn/payload/display contracts that a program method never touches
   (`pickPayloadText` `spawnRagSubagent.ts:348` last-message-wins still governs
   any LLM stage). Re-run ALL smoke files after implementation; if any fails,
   its wording is UNKNOWN until read.